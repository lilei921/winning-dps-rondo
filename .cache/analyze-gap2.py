import re
from datetime import datetime

LOG = r"C:\Users\lilei\.multica\daemon.log"

def parse_time(line):
    m = re.match(r"(\d\d):(\d\d):(\d\d)\.(\d+)", line)
    if not m:
        return None
    h, mi, s, ms = m.groups()
    return datetime(2026, 11, 23, int(h), int(mi), int(s), int(ms.ljust(6, "0")[:6]))

with open(LOG, encoding="utf-8", errors="replace") as f:
    lines = f.readlines()

patterns = ["42692", "01a20697-8eee", "352455e42d54", "01a20697-8f6a"]
print("=== ALL LINES WITH RUN IDENTIFIERS ===")
for i, line in enumerate(lines):
    if any(p in line for p in patterns):
        t = parse_time(line)
        if t and t.hour >= 12:
            print(i + 1, line.rstrip()[:280])

print("\n=== 12:50-13:05 task/fail/complete lines (non-heartbeat) ===")
for i, line in enumerate(lines):
    t = parse_time(line)
    if not t or not (datetime(2026, 11, 23, 12, 50) <= t <= datetime(2026, 11, 23, 13, 5)):
        continue
    s = line.rstrip()
    if "heartbeat: skipping" in s or "semantic activity" in s or "version detected" in s:
        continue
    if any(k in s.lower() for k in ("task", "fail", "complete", "timeout", "watchdog", "exit", "kill", "cancel")):
        print(i + 1, s[:280])
