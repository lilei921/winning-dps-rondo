import json
import sqlite3

DB = r"D:\Multica\default\winning-lil-b39bad65de56\task-352455e42d54\codex-home\thread_history_1.sqlite"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
cur = con.cursor()
rows = cur.execute("SELECT rollout_ordinal,item_type,item_json FROM thread_items WHERE item_type='commandExecution' ORDER BY rollout_ordinal").fetchall()
for idx, (ordinal, typ, raw) in enumerate(rows, 1):
    if idx not in (8, 18, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30):
        continue
    d = json.loads(raw)
    print(f"\n===== #{idx} ordinal={ordinal} =====")
    print(d.get("command", "")[:1400])
con.close()
