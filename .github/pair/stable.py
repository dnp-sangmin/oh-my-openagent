"""Short content hashes that stay equal across runs of the same script.

Run folders, UUIDs, timestamps and the memory identity differ from run to run, so they are replaced
before hashing. So are the folder names of the two checkouts under comparison (engine: wt/senpi-base and
wt/senpi; plugin: runtime-nm and runtime). Used by fakemodel.py (request messages) and turnmem.py
(saved session entries).
"""
import hashlib, json, re


def hasher(run_root):
    volatile = [
        (re.compile(re.escape(run_root)), "<RUN>"),
        (re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"), "<UUID>"),
        (re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z"), "<TS>"),
        (re.compile(r"work-[0-9a-f]{8}"), "<AGENT>"),
        (re.compile(r"st_[0-9a-f]{8}"), "<TASK>"),
        (re.compile(r"/wt/senpi-base"), "/wt/senpi"),
        (re.compile(r"/runtime-nm/"), "/runtime/"),
    ]

    def stable(value):
        text = json.dumps(value, sort_keys=True, ensure_ascii=False)
        for pattern, mark in volatile:
            text = pattern.sub(mark, text)
        return text

    def short_hash(value):
        return hashlib.sha1(stable(value).encode()).hexdigest()[:10]

    return stable, short_hash
