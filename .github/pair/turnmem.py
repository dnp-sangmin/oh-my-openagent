"""usage: turnmem.py OUTDIR '{"runtime":DIR,"memory":DIR|null,"turns":20,"rounds":3,"filekb":40,"omo":{},"args":[]}'

A copy of the shipped omo TUI in a real pty, with a temporary HOME and a local fake model
(fakemodel.py). Takes `turns` identical turns (each: `rounds` read tool calls on synthetic files,
then a streamed answer) and records phys_footprint before, at the peak of, and after every turn.
At the end it idles, asks the engine for its memory report (SIGUSR2) and reads the footprint again.
Stability steps: "cancel_at" (Escape during the answer), "resize_at" (window size change during the
answer), "reopen_at" (quit after that turn and start again with --continue), "context_window" (a small
value makes compaction run). The row keeps stop reasons, error marks on screen and a digest of the
saved session so two runs can be compared.
"seed_session" + "seed_mb": start from a copy of a session this tool saved earlier ("keep_session"),
with synthetic read results added to its first turn until the branch holds about that many MB.
"seed_kb" is the size of each added result (default: "filekb"); a small value gives a branch of many entries.
"probe_turns" + "probe_rounds": the last turns ask for that many read calls instead of "rounds", so two runs
that grew their sessions differently end with identical turns.
"cmd": start this command instead of the runtime's omo binary, for example the engine from a source
checkout with the copied plugin: ["bun", ".../src/cli.ts", "-e", "{runtime}/plugin"].
The row keeps the host's memory pressure levels seen during the run ("pressure_seen") and the load at its start
and end. A run stops itself only above 2 GB of footprint or at pressure level 4.
With "memory" the session runs on a synthetic memory made by mkmemory.py, never a real one.
Only processes this script started, or whose command line holds its own HOME, are stopped.
"""
import copy, fcntl, glob, hashlib, json, os, pty, random, re, select, shutil, signal, struct, subprocess, sys, termios, threading, time, uuid
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from stable import hasher
ALLOWED = os.environ["PAIR_ROOT"].rstrip("/") + "/"
MB = 1024 * 1024
FOOTPRINT_LIMIT = 2048 * MB
out = os.path.abspath(sys.argv[1])
assert out.startswith(ALLOWED + "runs/"), "output must stay in the runs folder"
opt: dict[str, Any] = {"runtime": None, "memory": None, "turns": 20, "gap": 6, "idle": 20, "rounds": 3, "words": 400, "rate": 400, "filekb": 40, "bigturns": None, "smallkb": 1, "settle_every": 0, "settle_s": 20, "maintenance": {}, "omo": {}, "settings": {}, "env": {}, "args": [], "report": True, "vmmap": True, "end_idle": None, "cancel_at": [], "resize_at": [], "reopen_at": [], "context_window": 4000000, "keep_session": False, "seed_session": None, "seed_mb": 0, "seed_kb": None, "probe_turns": 0, "probe_rounds": 1, "cmd": None}
opt.update(json.loads(sys.argv[2]))
assert opt["runtime"].startswith(ALLOWED), "run only the copied runtime"
assert opt["memory"] is None or opt["memory"].startswith(ALLOWED), "use only a synthetic memory"
TICKS = os.sysconf("SC_CLK_TCK")


def usage(pid):
    """Linux: "fp" is the anonymous resident memory, not the macOS footprint."""
    try:
        status = dict(line.split(":", 1) for line in open(f"/proc/{pid}/status"))
        stat = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
    except FileNotFoundError:
        raise ProcessLookupError(pid)
    size = lambda key: int(status.get(key, "0").split()[0]) * 1024
    return {"fp": size("RssAnon"), "rss": size("VmRSS"), "max": size("VmHWM"), "cpu": (int(stat[11]) + int(stat[12])) / TICKS}


def pressure_level():
    return 0


PRESSURE_CRITICAL = 4
pressure_seen: set[int] = {pressure_level()}


def footprint_or_zero(pid):
    try:
        return usage(pid)["fp"]
    except ProcessLookupError:
        return 0


def mb(n):
    return round(n / MB, 1)


def table():
    rows = subprocess.run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True, text=True, errors="replace").stdout.splitlines()
    return [(int(f[0]), int(f[1]), f[2] if len(f) > 2 else "") for f in (r.split(None, 2) for r in rows)]


def tree(root):
    kids, found = {}, [root]
    for pid, ppid, _ in table():
        kids.setdefault(ppid, []).append(pid)
    for p in found:
        found += kids.get(p, [])
    return found


class Sampler(threading.Thread):
    def __init__(self, pid, path, mode="w"):
        super().__init__(daemon=True)
        self.pid, self.peak, self.stop, self.f, self.t0 = pid, 0, threading.Event(), open(path, mode, buffering=1), time.time()
        self.over_limit = False

    def run(self):
        n = 0
        while not self.stop.is_set():
            try:
                u = usage(self.pid)
            except ProcessLookupError:
                return
            self.peak = max(self.peak, u["fp"])
            if n % 40 == 0:
                pressure_seen.add(pressure_level())
            if u["fp"] > FOOTPRINT_LIMIT or max(pressure_seen) >= PRESSURE_CRITICAL:
                self.over_limit = True
                os.kill(self.pid, signal.SIGKILL)
                return
            if n % 5 == 0:
                self.f.write(f"{time.time() - self.t0:.2f}\t{mb(u['fp'])}\t{mb(u['rss'])}\n")
            n += 1
            time.sleep(0.05)

    def take_peak(self):
        p, self.peak = self.peak, 0
        return p


shutil.rmtree(out, ignore_errors=True)
_, short_hash = hasher(out)
home, tmp = out + "/home", out + "/tmp"
agent, cwd = home + "/.omo/agent", home + "/work"
data = cwd + "/data"
for d in (agent, data, tmp):
    os.makedirs(d, mode=0o700)
probe = opt["probe_turns"]
rng, files = random.Random(7), max(1, (opt["turns"] - probe) * max(1, opt["rounds"]) + probe * opt["probe_rounds"])


def probe_suffix(n):
    return f" rounds {opt['probe_rounds']}" if probe and n >= opt["turns"] - probe else ""


vocab = [f"w{rng.randrange(10**6):06d}" for _ in range(4000)]
bigfiles = files if opt["bigturns"] is None else opt["bigturns"] * max(1, opt["rounds"])


def filler(label, kb):
    lines, size, i = [], 0, 0
    while size < kb * 1024:
        line = f"line {i} of {label}: " + " ".join(rng.choice(vocab) for _ in range(10)) + "\n"
        lines.append(line)
        size, i = size + len(line), i + 1
    return "".join(lines)


for n in range(files):
    with open(f"{data}/file-{n:03d}.txt", "w") as f:
        f.write(filler(f"file {n}", opt["filekb"] if n < bigfiles else opt["smallkb"]))


def write_seeded_session(path):
    seed_text = open(opt["seed_session"]).read()
    seed_root = json.loads(seed_text.splitlines()[0])["cwd"].rsplit("/home/", 1)[0]
    rows = [json.loads(line) for line in seed_text.replace(seed_root, out).splitlines() if line]
    role = lambda row: (row.get("message") or {}).get("role") if isinstance(row.get("message"), dict) else None
    call = next(r for r in rows if role(r) == "assistant" and r["message"]["stopReason"] == "toolUse")
    result = next(r for r in rows if role(r) == "toolResult")
    answer_at = next(i for i, r in enumerate(rows) if role(r) == "assistant" and r["message"]["stopReason"] == "stop")
    added, size, parent = [], 0, rows[answer_at]["parentId"]
    while size < opt["seed_mb"] * MB:
        n, key = len(added) // 2, f"blk:{uuid.uuid4()}:0"
        a, r = copy.deepcopy(call), copy.deepcopy(result)
        a.update({"id": f"a{n:07x}", "parentId": parent})
        a["message"]["content"][0].update({"id": f"seeded_{n}", "runtimeItemKey": key})
        r.update({"id": f"b{n:07x}", "parentId": a["id"], "runtimeItemKey": key})
        r["message"]["toolCallId"] = f"seeded_{n}"
        r["message"]["content"][0]["text"] = filler(f"seeded result {n}", opt["seed_kb"] or opt["filekb"])
        added += [a, r]
        parent, size = r["id"], size + len(r["message"]["content"][0]["text"])
    rows[answer_at]["parentId"] = parent
    os.makedirs(os.path.dirname(path), mode=0o700)
    with open(path, "w") as f:
        for row in rows[:answer_at] + added + rows[answer_at:]:
            f.write(json.dumps(row) + "\n")
    return len(added) // 2


seeded_session = agent + "/sessions/seeded/seeded.jsonl"
seeded_results = write_seeded_session(seeded_session) if opt["seed_session"] else 0
model = subprocess.Popen([sys.executable, "-I", HERE + "/fakemodel.py", out + "/model.log", data, str(files), str(opt["rounds"]), str(opt["words"]), str(opt["rate"])], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(out + "/model.err", "w"), text=True)
assert model.stdout and model.stdin


def model_state():
    code = model.poll()
    return "fake model alive" if code is None else f"fake model exited with {code}"

port = model.stdout.readline().strip()
json.dump({"providers": {"mock": {"baseUrl": f"http://127.0.0.1:{port}/v1", "apiKey": "mock", "api": "openai-completions", "models": [{"id": "mock-model", "contextWindow": opt["context_window"], "maxTokens": 4096, "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}]}}}, open(agent + "/models.json", "w"))
json.dump(opt["settings"], open(agent + "/settings.json", "w"))


def write_config(omo):
    with open(home + "/.omo/omo.jsonc", "w") as config:
        json.dump({"telemetry": {"enabled": False}, **omo}, config)


write_config({"memory": {"reflection": {"enabled": False}}} if opt["memory"] else opt["omo"])
env = {"HOME": home, "PATH": os.environ["PATH"], "TMPDIR": tmp, "SENPI_CODING_AGENT_DIR": agent, "OMO_CODING_AGENT_DIR": agent, "TERM": "xterm-256color", "COLORTERM": "truecolor", "LANG": "en_US.UTF-8", "PI_OFFLINE": "1", "PI_TELEMETRY": "0", "DO_NOT_TRACK": "1", "SENPI_OMO_LOCAL_UPDATE": "0", "SENPI_MEMORY_REPORT": "1", "PI_MEMORY_REPORT": "1", "OMO_MEMORY_REPORT": "1", **opt["env"]}
version = os.path.basename(opt["runtime"].rstrip("/"))
runtime = f"{home}/.omo/binary-runtime/{version}"
os.makedirs(os.path.dirname(runtime), mode=0o700)
subprocess.run(["cp", "-a", opt["runtime"], runtime], check=True)
in_runtime = lambda parts: [part.replace("{runtime}", runtime) for part in parts]
launcher = in_runtime(opt["cmd"]) if opt["cmd"] else [runtime + "/omo"]
launcher[0] = shutil.which(launcher[0]) or launcher[0]
args = [*launcher, "--offline", "--approve", "--provider", "mock", "--model", "mock-model", "--permission-preset", "full-access", *in_runtime(opt["args"])]
owned: dict[int, str] = {}


def identity(pid):
    return subprocess.run(["ps", "-o", "lstart=,command=", "-p", str(pid)], capture_output=True, text=True, errors="replace").stdout.strip()


ESCAPES = re.compile(rb"\x1b(\[[0-9;?<>=]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|[_P][^\x1b]*\x1b\\|.)")
# A reopened session shows its running child again, and that row repaints every 90 ms for as long as the child runs.
CHILD_ROW = re.compile(rb"[^\r\n]*quiet child[^\r\n]*[\r\n]*")


class Session:
    def __init__(self, extra=()):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(cwd)
            os.execve(args[0], [*args, *extra], env)
        self.resize(50, 160)
        self.seen, self.done = bytearray(), threading.Event()
        threading.Thread(target=self.drain, daemon=True).start()

    def drain(self):
        while not self.done.is_set():
            if not select.select([self.fd], [], [], 0.2)[0]:
                continue
            try:
                chunk = os.read(self.fd, 65536)
            except OSError:
                return
            if not chunk:
                return
            self.seen.extend(chunk)
            if b"\x1b[c" in chunk:
                os.write(self.fd, b"\x1b[?62;c")
            if b"\x1b[6n" in chunk:
                os.write(self.fd, b"\x1b[1;1R")

    def resize(self, rows, cols):
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def quiet(self, limit=120):
        end, last = time.time() + limit, -1
        while time.time() < end:
            n = len(CHILD_ROW.sub(b"", ESCAPES.sub(b"", bytes(self.seen))))
            if n > 500 and n - last < 400 and last >= 0:
                return
            last = n
            time.sleep(2.5)
        raise TimeoutError("startup never went quiet")

    def close(self):
        owned.update({p: identity(p) for p in tree(self.pid)})
        for _ in range(2):
            try:
                os.write(self.fd, b"\x03")
            except OSError:
                break
            time.sleep(0.3)
        end, gone = time.time() + 15, False
        while time.time() < end and not gone:
            gone = os.waitpid(self.pid, os.WNOHANG)[0] == self.pid
            time.sleep(0.1)
        if not gone:
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        self.done.set()
        return gone


def plugin_sha(root):
    return hashlib.sha256(open(root + "/plugin/extensions/omo-task.js", "rb").read()).hexdigest()[:12]


def model_rows():
    try:
        return [json.loads(line) for line in open(out + "/model.log")]
    except FileNotFoundError:
        return []


def finals_done():
    return len([r for r in model_rows() if r["ev"] == "end" and r["kind"] == "final"])


def final_starts():
    return len([r for r in model_rows() if r["ev"] == "start" and r["kind"] == "final"])


def session_digest():
    rows = []
    for path in sorted(glob.glob(agent + "/sessions/**/*.jsonl", recursive=True)):
        for line in open(path, errors="replace"):
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            message = entry.get("message") if isinstance(entry, dict) else None
            if isinstance(message, dict):
                rows.append([entry.get("type"), message.get("role"), message.get("stopReason"), short_hash(message.get("content"))])
            elif isinstance(entry, dict):
                rows.append([entry.get("type"), None, None, None])
    return rows


ERROR_MARKS = re.compile(r"Something went wrong|TypeError|ReferenceError|RangeError|Unhandled|extension error|ECONNRESET|panic", re.I)


def report_files():
    found = glob.glob(agent + "/sessions/**/memory/*.json", recursive=True) + glob.glob(tmp + "/senpi-memory-report-*/*.json")
    return {p for p in found if "heapsnapshot" not in p}


def take_report(pid, tag):
    have = report_files()
    os.kill(pid, signal.SIGUSR2)
    end, new = time.time() + 120, set()
    while time.time() < end and not new:
        time.sleep(0.5)
        new = report_files() - have
    for i, p in enumerate(sorted(new)):
        shutil.copy(p, f"{out}/memory-report-{tag}-{i}.json")
    for p in glob.glob(agent + "/sessions/**/memory/*.heapsnapshot", recursive=True) + glob.glob(tmp + "/senpi-memory-report-*/*.heapsnapshot"):
        shutil.move(p, f"{out}/heap-{tag}.heapsnapshot")
    return len(new)


def stop_reasons():
    counts: dict[str, int] = {}
    for path in glob.glob(agent + "/sessions/**/*.jsonl", recursive=True):
        for line in open(path, errors="replace"):
            try:
                message = json.loads(line).get("message") or {}
            except (json.JSONDecodeError, AttributeError):
                continue
            if isinstance(message, dict) and message.get("role") == "assistant":
                reason = str(message.get("stopReason"))
                counts[reason] = counts.get(reason, 0) + 1
    return counts


def ancestors():
    up, p, found = {pid: ppid for pid, ppid, _ in table()}, os.getpid(), set()
    while p > 1:
        found.add(p)
        p = up.get(p, 0)
    return found


row: dict[str, Any] = {"opt": {k: v for k, v in opt.items() if k != "env"}, "env_keys": sorted(opt["env"]), "load_start": [round(x, 1) for x in os.getloadavg()], "pressure_start": pressure_level()}
s, sampler = None, None
try:
    if opt["memory"]:
        s = Session()
        s.quiet()
        time.sleep(3)
        row["boot1_clean_exit"] = s.close()
        root = home + "/.omo/memory/agents"
        found = sorted(os.listdir(root)) if os.path.isdir(root) else []
        assert len(found) == 1, f"expected one memory identity, got {found}"
        dst = f"{root}/{found[0]}"
        assert not os.path.exists(dst + "/repo"), "omo already created a memory repository"
        subprocess.run(["cp", "-a", opt["memory"] + "/repo", dst + "/repo"], check=True)
        subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "reset", "-q", "--hard", "refs/heads/main"], cwd=dst + "/repo", check=True)
        os.makedirs(dst + "/runtime", exist_ok=True)
        json.dump(opt["maintenance"], open(dst + "/runtime/maintenance.json", "w"))
        done_dir = opt["memory"] + "/runtime/reflection/completions"
        if os.path.isdir(done_dir):
            os.makedirs(dst + "/runtime/reflection", exist_ok=True)
            shutil.rmtree(dst + "/runtime/reflection/completions", ignore_errors=True)
            subprocess.run(["cp", "-a", done_dir, dst + "/runtime/reflection/completions"], check=True)
        row["memory_files"] = int(subprocess.run("git ls-files | wc -l", shell=True, cwd=dst + "/repo", capture_output=True, text=True).stdout)
        write_config(opt["omo"])
    base = finals_done()
    row["seeded_results"] = seeded_results
    s = Session(["--session", seeded_session] if opt["seed_session"] else [])
    s.quiet()
    time.sleep(10)
    sampler = Sampler(s.pid, out + "/fp.tsv")
    sampler.start()
    time.sleep(opt["idle"])
    u = usage(s.pid)
    row["boot"] = {"fp": mb(u["fp"]), "rss": mb(u["rss"]), "max": mb(u["max"]), "cpu": round(u["cpu"], 2)}
    if opt["report"]:
        take_report(s.pid, "boot")
        time.sleep(3)
    row["per_turn"], row["settled"] = [], []
    for n in range(opt["turns"]):
        before = usage(s.pid)
        sampler.take_peak()
        answers = final_starts()
        os.write(s.fd, f"TURN-GO turn {n}{probe_suffix(n)}".encode())
        time.sleep(0.5)
        os.write(s.fd, b"\r")
        end = time.time() + 180
        if n in opt["cancel_at"] or n in opt["resize_at"]:
            while final_starts() <= answers:
                if time.time() > end:
                    raise TimeoutError(f"turn {n} never reached its answer; {model_state()}")
                time.sleep(0.05)
            time.sleep(0.8)
            if n in opt["resize_at"]:
                s.resize(40, 120)
                time.sleep(0.3)
                s.resize(50, 160)
            if n in opt["cancel_at"]:
                os.write(s.fd, b"\x1b")
        while finals_done() <= base + n:
            if time.time() > end:
                raise TimeoutError(f"turn {n} never ended; {model_state()}")
            time.sleep(0.1)
        time.sleep(opt["gap"])
        after = usage(s.pid)
        row["per_turn"].append({"before": mb(before["fp"]), "peak": mb(sampler.take_peak()), "after": mb(after["fp"]), "rss": mb(after["rss"]), "cpu": round(after["cpu"] - before["cpu"], 2)})
        if n in opt["reopen_at"]:
            sampler.stop.set()
            row.setdefault("reopen_clean_exit", []).append(s.close())
            s = Session(["--continue"])
            s.quiet()
            time.sleep(5)
            sampler = Sampler(s.pid, out + "/fp.tsv", "a")
            sampler.start()
        if opt["settle_every"] and (n + 1) % opt["settle_every"] == 0:
            time.sleep(opt["settle_s"])
            row["settled"].append({"turn": n + 1, "fp": mb(usage(s.pid)["fp"])})
    idle_from, idle_cpu = time.time(), usage(s.pid)["cpu"]
    time.sleep(opt["idle"] if opt["end_idle"] is None else opt["end_idle"])
    u = usage(s.pid)
    row["idle_with_child_core"] = round((u["cpu"] - idle_cpu) / (time.time() - idle_from), 5)
    row["cpu_total_s"] = round(u["cpu"], 2)
    row["end_idle"] = {"fp": mb(u["fp"]), "rss": mb(u["rss"]), "max": mb(u["max"])}
    kids = tree(s.pid)[1:]
    row["children"] = {"count": len(kids), "fp": mb(sum(footprint_or_zero(p) for p in kids))}
    if opt["vmmap"]:
        with open(out + "/vmmap.txt", "w") as f:
            subprocess.run(["vmmap", "-summary", str(s.pid)], stdout=f, stderr=subprocess.STDOUT, timeout=120)
    if opt["report"]:
        row["reports"] = take_report(s.pid, "end")
    row["stop_reasons"] = stop_reasons()
    json.dump(session_digest(), open(out + "/session-digest.json", "w"))
    if opt["keep_session"]:
        for path in glob.glob(agent + "/sessions/**/*.jsonl", recursive=True):
            shutil.copy(path, out + "/session.jsonl")
    sessions = glob.glob(agent + "/sessions/**/*.jsonl", recursive=True)
    row["session_file_mb"] = mb(max((os.path.getsize(p) for p in sessions), default=0))
    row["plugin_sha"] = plugin_sha(runtime)
    row["plugin_unchanged"] = row["plugin_sha"] == plugin_sha(opt["runtime"])
    rows = model_rows()
    starts = [r for r in rows if r["ev"] == "start"]
    row["model"] = {"main_requests": len([r for r in starts if r["kind"] != "aux"]), "aux_requests": len([r for r in starts if r["kind"] == "aux"]), "tools_max": max((r["tools"] for r in starts), default=0), "last_request_mb": mb(max((r["bytes"] for r in starts if r["kind"] != "aux"), default=0)), "aux_heads": sorted({r["head"][:40] for r in starts if r["kind"] == "aux"})}
    row["load_end"] = [round(x, 1) for x in os.getloadavg()]
except Exception as e:
    row["error"] = f"{type(e).__name__}: {e}"
finally:
    if sampler is not None:
        sampler.stop.set()
        row["stopped_by_memory_guard"] = sampler.over_limit
        row["pressure_seen"] = sorted(pressure_seen)
    if s is not None and not s.done.is_set():
        row["clean_exit"] = s.close()
    mine = ancestors()
    for p, _, c in table():
        if p not in mine and (home + "/" in c or (owned.get(p) and owned[p] == identity(p))):
            try:
                os.kill(p, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
    model.stdin.close()
    model.wait(10)
    time.sleep(0.5)
    row["left_over"] = [c[:90] for p, _, c in table() if p not in mine and home + "/" in c]
    if s is not None:
        text = ESCAPES.sub(b"", bytes(s.seen)).decode("utf-8", "replace")
        open(out + "/tty.txt", "w").write(text)
        row["tty_error_marks"] = sorted(set(m.group(0) for m in ERROR_MARKS.finditer(text)))
    shutil.rmtree(home, ignore_errors=True)
    shutil.rmtree(tmp, ignore_errors=True)
    json.dump(row, open(out + "/row.json", "w"), indent=1)
    print(json.dumps(row), flush=True)
