import sqlite3
from datetime import datetime, timezone, timedelta

DB = r"D:\Multica\default\winning-lil-b39bad65de56\task-352455e42d54\codex-home\logs_2.sqlite"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
cur = con.cursor()

def fmt(ts, ns):
    return (datetime.fromtimestamp(ts, timezone.utc) + timedelta(hours=8)).strftime("%H:%M:%S") + f".{ns//1000000:03d}"

print("=== LAST 40 LOG ENTRIES ===")
for row in cur.execute("SELECT id,ts,ts_nanos,level,target,feedback_log_body FROM logs ORDER BY id DESC LIMIT 40"):
    i, ts, ns, level, target, body = row
    print(f"{i} {fmt(ts,ns)} {level:5} {target}: {str(body)[:280]}")

print("\n=== ERROR / WARN ENTRIES ===")
for row in cur.execute("SELECT id,ts,ts_nanos,level,target,feedback_log_body FROM logs WHERE level IN ('ERROR','WARN') ORDER BY id DESC LIMIT 60"):
    i, ts, ns, level, target, body = row
    print(f"{i} {fmt(ts,ns)} {level:5} {target}: {str(body)[:320]}")
con.close()
