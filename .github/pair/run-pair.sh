#!/bin/bash
# usage: run-pair.sh <kind><n>. aa: the release twice. ab: the release and the release with this branch's omo-task.js.
# sa and sb: the same two pairs with a cancel, a resize, a reopen and a small context window that makes compaction run.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"; NAME="$1"
export PAIR_ROOT="$RUNNER_TEMP/pair"; mkdir -p "$PAIR_ROOT/runs" "$PAIR_ROOT/home" "$PAIR_ROOT/one" "$PAIR_ROOT/two"
V=5.1.191; URL="https://github.com/code-yeongyu/oh-my-openagent/releases/download/v$V"
curl -fsSL --retry 3 -o "$PAIR_ROOT/omo-darwin-arm64" "$URL/omo-darwin-arm64"; curl -fsSL --retry 3 -o "$PAIR_ROOT/SHA256SUMS" "$URL/SHA256SUMS"
(cd "$PAIR_ROOT" && grep ' \*\{0,1\}omo-darwin-arm64$' SHA256SUMS | shasum -a 256 -c -)
chmod +x "$PAIR_ROOT/omo-darwin-arm64"
env -i HOME="$PAIR_ROOT/home" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" DO_NOT_TRACK=1 PI_OFFLINE=1 "$PAIR_ROOT/omo-darwin-arm64" --version
SRC="$PAIR_ROOT/home/.omo/binary-runtime/$V"; test -x "$SRC/omo"
cp -cR "$SRC" "$PAIR_ROOT/one/$V"; cp -cR "$SRC" "$PAIR_ROOT/two/$V"
case "$NAME" in ab*|sb*) cp "$REPO/packages/omo-senpi/plugin/extensions/omo-task.js" "$PAIR_ROOT/two/$V/plugin/extensions/omo-task.js";; esac
shasum -a 256 "$PAIR_ROOT"/{one,two}/$V/plugin/extensions/omo-task.js
opt() { python3 -I - "$1" "$2" "$NAME" "$HERE" "$PAIR_ROOT" <<'PY'
import json, sys
side, run, name, here, root = sys.argv[1:]
o = {"runtime": f"{root}/{side}/5.1.191", "turns": 60, "gap": 2, "idle": 10, "rounds": 1, "words": 120, "rate": 400, "filekb": 10, "report": False, "vmmap": False, "end_idle": 120,
     "args": ["-e", f"{here}/lagprobe-ext.js"], "env": {"LAG_OUT": f"{root}/runs/{run}/lag.json"}, "omo": {"categories": {"quick": {"models": ["mock/mock-model"]}}}}
if name.startswith("s"):
    o.update({"turns": 24, "cancel_at": [8], "resize_at": [5, 15], "reopen_at": [12], "context_window": 60000, "end_idle": 20})
print(json.dumps(o))
PY
}
python3 "$HERE/turnmem.py" "$PAIR_ROOT/runs/x" "$(opt one x)" > "$PAIR_ROOT/x.out" 2>&1 & A=$!
python3 "$HERE/turnmem.py" "$PAIR_ROOT/runs/y" "$(opt two y)" > "$PAIR_ROOT/y.out" 2>&1 & B=$!
wait $A || true; wait $B || true
tail -c 3000 "$PAIR_ROOT/x.out"; echo; tail -c 3000 "$PAIR_ROOT/y.out"; echo
python3 -I "$HERE/judge.py" "$PAIR_ROOT/runs/x" "$PAIR_ROOT/runs/y" "$NAME"
