import sqlite3

DB = r"D:\Multica\default\winning-lil-b39bad65de56\task-352455e42d54\codex-home\logs_2.sqlite"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
cur = con.cursor()
tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")]
print("tables:", tables)
for t in tables:
    try:
        cols = [c[1] for c in cur.execute(f"PRAGMA table_info({t})")]
        n = cur.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
        print(f"\n=== {t} rows={n} cols={cols} ===")
        for row in cur.execute(f"SELECT * FROM {t} ORDER BY rowid DESC LIMIT 3"):
            print(str(row)[:500])
    except Exception as e:
        print(t, "ERR", str(e)[:100])
con.close()
