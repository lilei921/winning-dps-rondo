import sqlite3
from datetime import datetime, timezone, timedelta

DB = r"D:\Multica\default\winning-lil-b39bad65de56\task-352455e42d54\codex-home\logs_2.sqlite"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
cur = con.cursor()
for log_id in (2694, 2693, 2683, 2682, 2676, 2669, 2696):
    row = cur.execute("SELECT id,ts,ts_nanos,level,target,feedback_log_body FROM logs WHERE id=?", (log_id,)).fetchone()
    if not row:
        continue
    i, ts, ns, level, target, body = row
    t = (datetime.fromtimestamp(ts, timezone.utc) + timedelta(hours=8)).strftime("%H:%M:%S.%f")[:-3]
    print(f"\n===== {i} {t} {level} {target} =====")
    print(body)
con.close()
