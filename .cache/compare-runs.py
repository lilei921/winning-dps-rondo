import re
from datetime import datetime

LOG = r"C:\Users\lilei\.multica\daemon.log"
RUNS = {
    "2026-11-21 success": "01a1fd1f-ad39-7a6f-a1c9-15151fddac2b",
    "2026-11-23 failed": "01a20697-8f6d-7c66-a79e-352455e42d54",
    "2026-11-20 success": "01a1f815-443d-7849-afe7-c69c2da36fce",
}

def parse_time(line):
    m = re.match(r"(\d\d):(\d\d):(\d\d)\.(\d+)", line)
    if not m:
        return None
    h, mi, s, ms = m.groups()
    return datetime(2026, 11, 23, int(h), int(mi), int(s), int(ms.ljust(6, "0")[:6]))

with open(LOG, encoding="utf-8", errors="replace") as f:
    lines = [l.rstrip("\n") for l in f]

for label, task in RUNS.items():
    hits = [(i + 1, l) for i, l in enumerate(lines) if task in l]
    if not hits:
        print(label, "NO HITS")
        continue
    stamps = [(no, parse_time(l)) for no, l in hits if parse_time(l)]
    # find min/max by clock assuming same day window; print all first/last 3
    print(f"\n=== {label} task={task} ===")
    print("lines:", len(hits), "tools:", sum(1 for _, l in hits if " INF tool #" in l))
    print("first:", hits[0][0], hits[0][1][:140])
    print("last: ", hits[-1][0], hits[-1][1][:140])
    phases = [(no, l) for no, l in hits if "task phase recorded" in l]
    for no, l in phases:
        print("  phase", l.split("task_phase=")[-1].split()[0] if "task_phase=" in l else "", l[:20])
