"""usage: fakemodel.py LOG DATADIR FILES ROUNDS WORDS RATE

Local fake OpenAI-compatible model for memory measurements. A request whose messages hold a user
message with TURN-GO and that carries tools is a main turn: it answers ROUNDS times with one `read`
tool call (a different synthetic file each time), then streams WORDS words at RATE words/s. The words differ in every paragraph: paragraphs that
look alike trip omo's collapse-repetition stream rule, which cuts the answer.
Every other request (titles, recall, the 2-tool side agent) gets one short answer.
Logs sizes and one short hash per message (run paths, UUIDs and timestamps replaced first), so two runs
of the same script can be compared request by request without keeping any content.
"""
import re
import json, os, random, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from stable import hasher

log = open(sys.argv[1], "a", buffering=1)
DATADIR, FILES, ROUNDS, WORDS_N, RATE = sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), float(sys.argv[6])
VOCAB = ["".join(random.Random(n * 31 + 7).choices("abcdefghijklmnopqrstuvwxyz", k=3 + n % 8)) for n in range(40000)]
MAIN_TOOLS_MIN = 5
stable, short_hash = hasher(DATADIR.rsplit("/home/", 1)[0])
lock, calls, dumped = threading.Lock(), [0], [False]
# Two checkouts of the same code differ by folder name only. The answer words and the reported usage come
# from the request size, so the size is taken as if both had the shorter name. Run names in one comparison
# must have the same length for the same reason.
EQUAL_FOLDERS = [(b"/wt/senpi-base", b"/wt/senpi"), (b"/runtime-nm/", b"/runtime/")]


def comparable_size(raw):
    for longer, shorter in EQUAL_FOLDERS:
        raw = raw.replace(longer, shorter)
    return len(raw)


def text_of(m):
    c = m.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return " ".join(p.get("text", "") for p in c if isinstance(p, dict))
    return ""


def read_tool(tools):
    for t in tools:
        f = t.get("function") or {}
        if f.get("name") == "read":
            props = (f.get("parameters") or {}).get("properties") or {}
            for key in ("path", "file_path"):
                if key in props:
                    return key
            req = (f.get("parameters") or {}).get("required") or []
            return req[0] if req else None
    return None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        body = json.loads(raw)
        msgs, tools = body.get("messages") or [], body.get("tools") or []
        marked = [i for i, m in enumerate(msgs) if m.get("role") == "user" and "TURN-GO" in text_of(m)]
        main = len(tools) >= MAIN_TOOLS_MIN and bool(marked)
        done = sum(1 for m in msgs[marked[-1] + 1:] if m.get("role") == "tool") if main else 0
        key = read_tool(tools) if main else None
        asked = re.search(r"TURN-GO turn \d+ rounds (\d+)", text_of(msgs[marked[-1]])) if main else None
        rounds = int(asked.group(1)) if asked else ROUNDS
        kind = "aux" if not main else ("tool" if key and done < rounds else "final")
        if not main and len(tools) >= MAIN_TOOLS_MIN and any(m.get("role") == "user" and "BENCH-CHILD-HOLD" in text_of(m) for m in msgs):
            kind = "hold"
        head = "" if main else text_of(msgs[0])[:60] if msgs else ""
        row: dict[str, Any] = {"t": time.time(), "ev": "start", "kind": kind, "bytes": len(raw), "msgs": len(msgs), "tools": len(tools), "rounds_done": done, "head": head}
        if main:
            rest = {k: v for k, v in body.items() if k not in ("messages", "tools")}
            row.update({"mh": [short_hash(m) for m in msgs], "th": short_hash(tools), "ph": short_hash(rest)})
            with lock:
                first, dumped[0] = not dumped[0], True
            if first:
                with open(os.path.join(os.path.dirname(sys.argv[1]), "req-first.json"), "w") as f:
                    f.write(stable(body))
        log.write(json.dumps(row) + "\n")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        size = comparable_size(raw)
        usage = {"prompt_tokens": size // 4, "completion_tokens": 50, "total_tokens": size // 4 + 50}

        def send(delta, finish=None, use=None):
            d = {"id": "c", "object": "chat.completion.chunk", "created": 0, "model": body.get("model"), "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            if use:
                d["usage"] = use
            self.wfile.write(f"data: {json.dumps(d)}\n\n".encode())
            self.wfile.flush()

        try:
            send({"role": "assistant", "content": ""})
            if kind == "tool":
                with lock:
                    n = calls[0]
                    calls[0] += 1
                name, call = "read", {key: f"{DATADIR}/file-{n % FILES:03d}.txt"}
                if n == 0:
                    name, call = "task", {"category": "quick", "run_in_background": True, "task_summary": "quiet child", "prompt": "BENCH-CHILD-HOLD reply with one word."}
                send({"tool_calls": [{"index": 0, "id": f"call_{n}", "type": "function", "function": {"name": name, "arguments": json.dumps(call)}}]})
                send({}, "tool_calls", usage)
            else:
                if kind == "hold":
                    for _ in range(120):
                        time.sleep(30)
                        send({"content": ""})
                if kind == "final":
                    t0, rng = time.time(), random.Random(size)
                    for i in range(WORDS_N):
                        send({"content": rng.choice(VOCAB) + ("\n\n" if i % 60 == 59 else " ")})
                        time.sleep(max(0, t0 + (i + 1) / RATE - time.time()))
                send({"content": "DONE-MARK"})
                send({}, "stop", usage)
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError):
            pass
        log.write(json.dumps({"t": time.time(), "ev": "end", "kind": kind}) + "\n")


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(server.server_port, flush=True)
threading.Thread(target=lambda: (sys.stdin.read(), server.shutdown()), daemon=True).start()
server.serve_forever()
