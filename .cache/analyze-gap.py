import re
from datetime import datetime

LOG = r"C:\Users\lilei\.multica\daemon.log"
START = datetime(2026, 11, 23, 12, 17, 49)
END = datetime(2026, 11, 23, 13, 2, 0)

def parse_time(line):
    m = re.match(r"(\d\d):(\d\d):(\d\d)\.(\d+)", line)
    if not m:
        return None
    h, mi, s, ms = m.groups()
    return datetime(2026, 11, 23, int(h), int(mi), int(s), int(ms.ljust(6, "0")[:6]))

with open(LOG, encoding="utf-8", errors="replace") as f:
    lines = f.readlines()

out = []
for i, line in enumerate(lines):
    t = parse_time(line)
    if not t or not (START <= t <= END):
        continue
    s = line.rstrip("\n")
    if "heartbeat: skipping HTTP tick" in s or "semantic activity observed" in s:
        continue
    out.append((i + 1, t, s))

print("non-heartbeat lines in window:", len(out))
for no, t, s in out:
    print(no, s[:300])
