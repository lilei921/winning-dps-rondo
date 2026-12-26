import json
import os

PATHS = [
    r"C:\Users\lilei\.codex\sessions\2026\11\23\rollout-2026-11-23T11-27-19-01a20671-9ebc-7ab0-9886-e4a720dcf902.jsonl",
    r"C:\Users\lilei\.claude\projects\D--ai-project-winning-platform-rondo\90f77121-49ae-45bf-86f3-ae96ce286a4d.jsonl",
    r"C:\Users\lilei\.claude\projects\D--ai-project-winning-platform-rondo\8fd19132-e39e-4155-9d9f-26a9b6b7b18c.jsonl",
    r"C:\Users\lilei\.claude\projects\D--ai-project-winning-platform-rondo\81a02a98-e850-42e1-a531-f24e99d35b92.jsonl",
]
KEYS = ("01a20697", "pr-status-sync", "PR Status Sync", "ba14e806")

for p in PATHS:
    print("===", os.path.basename(p), os.path.getsize(p))
    if not os.path.exists(p):
        continue
    with open(p, encoding="utf-8", errors="replace") as f:
        lines = f.readlines()
    print("lines:", len(lines))
    for i in (0, 1, len(lines) - 1):
        if 0 <= i < len(lines):
            try:
                d = json.loads(lines[i])
                summary = {k: d.get(k) for k in ("timestamp", "type", "session_id", "id", "role", "name") if k in d}
                print(" line", i, summary)
            except Exception as e:
                print(" line", i, "ERR", str(e)[:80], lines[i][:160])
    for key in KEYS:
        hits = [i + 1 for i, line in enumerate(lines) if key in line]
        if hits:
            print(" key", key, "hits", len(hits), "first", hits[:5])
