import json
import sqlite3
from datetime import datetime, timezone, timedelta

DB = r"D:\Multica\default\winning-lil-b39bad65de56\task-352455e42d54\codex-home\thread_history_1.sqlite"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
cur = con.cursor()

def fmt(ms):
    if ms is None:
        return "-"
    return (datetime.fromtimestamp(ms / 1000, timezone.utc) + timedelta(hours=8)).strftime("%H:%M:%S")

rows = cur.execute("SELECT item_id,item_type,created_at_ms,started_at_ms,completed_at_ms,item_json FROM thread_items ORDER BY rollout_ordinal").fetchall()
print("total items:", len(rows))
cmds = []
for item_id, typ, created, started, completed, raw in rows:
    if typ != "commandExecution":
        continue
    try:
        d = json.loads(raw)
    except Exception:
        continue
    cmd = d.get("command", "")
    # simplify: strip powershell wrapper and take core command
    simple = cmd.replace('\\\\', '\\')
    if 'rondo ' in simple:
        simple = 'RONDO ' + simple.split('rondo ', 1)[1].split('"', 1)[0][:110]
    elif 'git ' in simple:
        simple = 'GIT ' + simple.split('git ', 1)[1].split('"', 1)[0][:110]
    elif 'multica ' in simple:
        simple = 'MULTICA ' + simple.split('multica ', 1)[1].split('"', 1)[0][:110]
    else:
        simple = simple[:120]
    dur = None
    if started and completed:
        dur = (completed - started) / 1000
    cmds.append((item_id, fmt(created), dur, simple, d.get("exit_code"), d.get("status")))

print("command executions:", len(cmds))
print("\n=== TIMELINE ===")
for i, (item_id, t, dur, cmd, exit_code, status) in enumerate(cmds, 1):
    print(f"{i:2d} {t} {dur if dur is not None else '?':>7} {cmd}  [exit={exit_code} status={status}]")

print("\n=== TOP 15 BY DURATION ===")
for item_id, t, dur, cmd, exit_code, status in sorted([c for c in cmds if c[2] is not None], key=lambda x: -x[2])[:15]:
    print(f"{dur:7.1f}s {t} {cmd}")

print("\n=== ITEM TYPE COUNTS ===")
from collections import Counter
print(Counter(r[1] for r in rows))
con.close()
