#!/usr/bin/env python3
"""本地 Agent 运行时 Skill 禁用审计/补写工具（临时脚本，不入库）。

默认只预览；--apply 才写平台。本机 runtime 离线时用本机在线 runtime 的
Skill 目录作为兜底，因为同一台机器上的本地 Skill 集合相同。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / ".claude/skills/multica-workspace-sync/scripts"))
import disable_runtime_skills as dis  # noqa: E402

PROFILES = [("", "http://172.17.1.97:8080"), ("desktop-api.multica.ai", "https://api.multica.ai")]
CATALOG_SOURCES = [
    (PROFILES[0][0], PROFILES[0][1], "a9469044-700c-4206-80d2-b39bad65de56",
     "a35e3e28-0fd8-44d3-b39c-af9eb326e4bf", "claude"),
    (PROFILES[0][0], PROFILES[0][1], "a9469044-700c-4206-80d2-b39bad65de56",
     "9a110f41-1faa-42e8-9bfe-b85615b5287f", "codex"),
]


def profile_token(profile: str) -> str:
    path = (Path.home() / ".multica" / "profiles" / profile / "config.json") if profile \
        else (Path.home() / ".multica" / "config.json")
    return json.loads(path.read_text(encoding="utf-8"))["token"]


def api_get(url: str, token: str, workspace_id: str) -> object:
    """带传输层重试的只读 API 调用。"""
    headers = {"Authorization": "Bearer " + token, "X-Workspace-ID": workspace_id, "Accept": "application/json"}
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=30) as response:
                return json.load(response)
        except (urllib.error.URLError, OSError):
            if attempt == 3:
                raise
            time.sleep(1.5 * (2 ** attempt))
    raise RuntimeError("unreachable")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="写入禁用记录；默认只预览")
    parser.add_argument("--only-missing", action="store_true", help="只处理完全没有禁用记录的 Agent")
    args = parser.parse_args()

    catalog: dict[str, list[dict]] = {}
    for profile, server, workspace_id, runtime_id, kind in CATALOG_SOURCES:
        client = dis.MulticaClient(server, profile_token(profile), workspace_id)
        catalog[kind] = [s for s in client.discover_runtime_skills(runtime_id, 90) if dis.eligible_skill(s)]
        print(f"Skill 目录 {kind}: {len(catalog[kind])}", flush=True)

    total = 0
    for profile, server in PROFILES:
        cli = ["multica"] + (["--profile", profile] if profile else [])
        token = profile_token(profile)
        workspaces = json.loads(subprocess.run(
            cli + ["workspace", "list", "--output", "json"], capture_output=True, text=True, encoding="utf-8", check=True,
        ).stdout)
        for ws in workspaces:
            wid = ws["id"]
            runtimes = json.loads(subprocess.run(
                cli + ["runtime", "list", "--workspace-id", wid, "--output", "json"],
                capture_output=True, text=True, encoding="utf-8", check=True,
            ).stdout)
            local_runtimes = {r["id"]: r.get("device_info") or "" for r in runtimes
                              if (r.get("device_info") or "").startswith("lileipc")}
            if not local_runtimes:
                continue
            agents = json.loads(subprocess.run(
                cli + ["agent", "list", "--workspace-id", wid, "--output", "json"],
                capture_output=True, text=True, encoding="utf-8", check=True,
            ).stdout)
            for summary in agents:
                rid = summary.get("runtime_id")
                if rid not in local_runtimes:
                    continue
                kind = "codex" if "codex" in local_runtimes[rid] else "claude"
                agent = api_get(f"{server}/api/agents/{summary['id']}", token, wid)
                disabled = agent.get("disabled_runtime_skills") or []
                pending = [s for s in catalog[kind] if not dis.already_disabled(agent, s)]
                if args.only_missing and disabled:
                    continue
                if not pending:
                    continue
                print(f"[{ws['slug']}] {summary['name']} ({kind}, runtime {rid[:8]}, 已禁用 {len(disabled)}) -> {len(pending)} 项", flush=True)
                for skill in pending:
                    total += 1
                    if args.apply:
                        dis.MulticaClient(server, token, wid).disable_skill(summary["id"], rid, skill)
                if args.apply:
                    after = api_get(f"{server}/api/agents/{summary['id']}", token, wid)
                    now = len(after.get("disabled_runtime_skills") or [])
                    print(f"  [OK] 回读禁用数量 {len(disabled)} -> {now}", flush=True)
    print(f"{'已写入' if args.apply else '预览'}合计 {total} 项")
    return 0


if __name__ == "__main__":
    sys.exit(main())
