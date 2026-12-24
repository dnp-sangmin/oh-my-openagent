"""usage: judge.py RUN_X RUN_Y NAME. Rules fixed before the first run.

A 60-turn pair passes when both runs end every turn, no error text is on screen, both exit cleanly, the background
child's row was on screen, and the model requests and the saved session are equal entry by entry. CPU, pauses and
memory are printed, not judged here: they are judged over all pairs, before/after against same-build.
The stability pairs cancel an answer at a moment that is not exact, so only ends, errors and clean exits are judged.
"""
import json, os, sys

x, y, name = sys.argv[1:]
problems = []


def load(run):
    row = json.load(open(f"{run}/row.json"))
    model = [json.loads(line) for line in open(f"{run}/model.log")]
    main = [r for r in model if r["ev"] == "start" and r["kind"] in ("tool", "final")]
    lag = json.load(open(f"{run}/lag.json")) if os.path.exists(f"{run}/lag.json") else []
    text = open(f"{run}/tty.txt").read()
    turns = row["opt"]["turns"]
    if row.get("error"):
        problems.append(f"{run[-1]}: {row['error']}")
    if len(row.get("per_turn", [])) != turns:
        problems.append(f"{run[-1]}: {len(row.get('per_turn', []))} of {turns} turns")
    if row.get("tty_error_marks"):
        problems.append(f"{run[-1]}: on screen {row['tty_error_marks']}")
    if not row.get("clean_exit") or not all(row.get("reopen_clean_exit", [])):
        problems.append(f"{run[-1]}: no clean exit")
    if "quiet child" not in text:
        problems.append(f"{run[-1]}: the child's row was never on screen")
    bad = {k: v for k, v in row.get("stop_reasons", {}).items() if k not in ("stop", "toolUse")}
    if bad and not (name.startswith("s") and set(bad) == {"aborted"}):
        problems.append(f"{run[-1]}: stop reasons {bad}")
    cpu = [t["cpu"] for t in row.get("per_turn", [])]
    print(json.dumps({"pair": name, "run": run[-1], "sha": row.get("plugin_sha"), "turns": len(cpu), "stop_reasons": row.get("stop_reasons"),
        "child_rows_on_screen": text.count("quiet child"), "cpu_turns_s": round(sum(cpu), 2), "cpu_total_s": row.get("cpu_total_s"),
        "idle_with_child_core": row.get("idle_with_child_core"), "lag_rows": len(lag), "lag_max_ms": max((r["maxLagMs"] for r in lag), default=None),
        "lag_over100": sum(r["over100"] for r in lag), "fp_last_mb": row["per_turn"][-1]["after"] if cpu else None}))
    return [(r["mh"], r["th"], r["ph"]) for r in main], json.load(open(f"{run}/session-digest.json")) if os.path.exists(f"{run}/session-digest.json") else []


(rx, sx), (ry, sy) = load(x), load(y)
print(json.dumps({"pair": name, "requests": [len(rx), len(ry)], "requests_equal": rx == ry, "session_entries": [len(sx), len(sy)], "session_equal": sx == sy}))
if not name.startswith("s"):
    if rx != ry:
        at = next((i for i, (a, b) in enumerate(zip(rx, ry)) if a != b), min(len(rx), len(ry)))
        problems.append(f"requests differ from number {at}")
    if sx != sy:
        problems.append(f"saved sessions differ at {[i for i, (a, b) in enumerate(zip(sx, sy)) if a != b][:8]}")
print("PAIR", name, "FAIL " + "; ".join(problems) if problems else "PASS")
sys.exit(bool(problems))
