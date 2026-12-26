import re
from datetime import datetime

LOG = r"C:\Users\lilei\.multica\daemon.log"
TASK = "01a20697-8f6d-7c66-a79e-352455e42d54"
RUN = "01a20697-8f6a-7331-b4c8-ce6ff1fde295"
THREAD = "01a20697-8eee-7a03-a2a9-2309bda1e998"

def parse_time(line):
    m = re.match(r"(\d\d):(\d\d):(\d\d)\.(\d+)", line)
    if not m:
        return None
    h, mi, s, ms = m.groups()
    return datetime(2026, 11, 23, int(h), int(mi), int(s), int(ms.ljust(6, "0")[:6]))

with open(LOG, encoding="utf-8", errors="replace") as f:
    all_lines = f.readlines()

lines = [(i + 1, l.rstrip("\n")) for i, l in enumerate(all_lines) if TASK in l]
print("matched lines:", len(lines), "first file line:", lines[0][0], "last:", lines[-1][0])

# phases
print("\n=== PHASES ===")
for no, line in lines:
    if "task phase recorded" in line:
        print(no, line[:230])

# tool counts
tools = [(no, l) for no, l in lines if " INF tool #" in l and "exec_command" in l]
results = [(no, l) for no, l in lines if "tool_result observed" in l]
print("\n=== COUNTS ===")
print("tool invocations:", len(tools), "tool results:", len(results))
print("first tool:", tools[0][0] if tools else None, "last tool:", tools[-1][0] if tools else None)
print("first result:", results[0][0] if results else None, "last result:", results[-1][0] if results else None)

# gaps between consecutive timestamped lines
stamped = [(no, parse_time(l), l) for no, l in lines if parse_time(l)]
gaps = []
for (no1, t1, l1), (no2, t2, l2) in zip(stamped, stamped[1:]):
    gap = (t2 - t1).total_seconds()
    if gap >= 5:
        gaps.append((gap, no1, no2, l1, l2))
print("\n=== TOP 30 GAPS >= 5s ===")
for gap, no1, no2, l1, l2 in sorted(gaps, reverse=True)[:30]:
    print(f"\n--- {gap:.1f}s (lines {no1}->{no2}) ---")
    print("FROM:", l1[:220])
    print("TO:  ", l2[:220])

# tool duration: pair tool #N with next tool_result observed after it
print("\n=== TOOL CALL DURATIONS (tool -> next result) ===")
for idx, (no, l) in enumerate(tools):
    t1 = parse_time(l)
    nxt = None
    for no2, l2 in lines[idx + 1:]:
        if "tool_result observed" in l2:
            t2 = parse_time(l2)
            if t1 and t2:
                nxt = ((t2 - t1).total_seconds(), no2, l2)
            break
    if nxt:
        print(f"tool line {no}: {nxt[0]:.1f}s -> result line {nxt[1]}")

print("\n=== LAST 60 MATCHED LINES ===")
for no, l in lines[-60:]:
    print(no, l[:260])
