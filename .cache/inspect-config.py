import json

for p in [r"C:\Users\lilei\.multica\config.json", r"C:\Users\lilei\.multica\profiles\desktop-api.multica.ai\config.json"]:
    print("===", p)
    with open(p, encoding="utf-8-sig", errors="replace") as f:
        try:
            d = json.load(f)
        except Exception as e:
            print("parse err", e)
            continue
    def walk(obj, prefix=""):
        if isinstance(obj, dict):
            for k, v in obj.items():
                key = prefix + "." + k if prefix else k
                if any(s in k.lower() for s in ("token", "secret", "password", "key", "auth", "credential")):
                    print(f"{key} = <redacted>")
                elif isinstance(v, (dict, list)):
                    walk(v, key)
                else:
                    print(f"{key} = {v}")
        elif isinstance(obj, list):
            for i, v in enumerate(obj):
                walk(v, f"{prefix}[{i}]")
    walk(d)
