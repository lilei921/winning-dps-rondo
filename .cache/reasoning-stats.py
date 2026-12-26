import sqlite3
from collections import defaultdict
from datetime import datetime, timezone, timedelta

DB = r"D:\Multica\default\winning-lil-b39bad65de56\task-352455e42d54\codex-home\thread_history_1.sqlite"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
cur = con.cursor()
rows = cur.execute("SELECT item_type,started_at_ms,completed_at_ms FROM thread_items").fetchall()
stats = defaultdict(lambda: [0, 0.0])
for typ, s, c in rows:
    stats[typ][0] += 1
    if s and c:
        stats[typ][1] += (c - s) / 1000
for typ, (n, total) in sorted(stats.items(), key=lambda x: -x[1][1]):
    print(f"{typ:18} count={n:3d} total={total:8.1f}s avg={total/n if n else 0:6.1f}s")
con.close()
