import sqlite3

DB = r"D:\Multica\default\winning-lil-b39bad65de56\task-352455e42d54\codex-home\thread_history_1.sqlite"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
cur = con.cursor()
tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")]
print("tables:", tables)
for t in tables:
    cols = [c[1] for c in cur.execute(f"PRAGMA table_info({t})")]
    n = cur.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
    print(f"\n=== {t} rows={n} cols={cols} ===")
    for row in cur.execute(f"SELECT * FROM {t} ORDER BY rowid DESC LIMIT 2"):
        print(str(row)[:400])
con.close()
