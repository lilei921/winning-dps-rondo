#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""工作区仓清单（workspace repos）同步：repo-context.yaml → multica repo add/remove。

背景（2026-11-20 multica-pro-02 踩坑）：平台有两层相互独立的仓登记——
  1. 项目资源（github_repo 挂载，`multica project resource add`）：注入 Run 的 resources.json；
  2. 工作区仓清单（`multica repo add`，PATCH /api/workspaces/{id} 的 repos 字段）：
     daemon 的 checkout 白名单 + .repos 裸仓缓存 sync 的唯一数据源。
只挂项目资源不补工作区清单时，daemon 注册响应 repos=0（repos_version=空串 sha256），
.repos 缓存永不预热，Run 内 `multica repo checkout` 撞白名单 ErrRepoNotConfigured。
两层必须成对做；本脚本负责第 2 层（第 1 层由 remount_resources.py 负责）。

事实源：docs/config/repo-context.yaml 全部 repo_url（25 仓）；
--repo-context 可指向其他团队规格根仓的 repo-context.yaml（v0.7.0 多团队自治）。

用法：
  python tools/migration/sync_workspace_repos.py plan  --profile <p> --workspace-id <ws> [--repo-context <path>]
  python tools/migration/sync_workspace_repos.py apply --profile <p> --workspace-id <ws> --yes [--prune] [--repo-context <path>]

plan（默认，只读）：add（清单缺失待补）/ already（已一致）/ stray（清单有但 repo-context 无）。
apply：快照 → repo add 补齐缺失；--prune 时同步 repo remove stray（默认只报不摘）。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CONTEXT_YAML = REPO_ROOT / "docs" / "config" / "repo-context.yaml"
SNAPSHOT_DIR = Path(__file__).resolve().parent / "snapshots"


def desired_urls(context_yaml: Path | None = None) -> list[str]:
    import yaml  # 延迟导入：与 remount_resources.py 同款约定

    path = Path(context_yaml) if context_yaml else DEFAULT_CONTEXT_YAML
    if not path.is_file():
        raise SystemExit(f"repo-context 不存在: {path}")
    ctx = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    urls: list[str] = []
    for item in ctx.get("repos") or []:
        url = (item.get("repo_url") or "").strip()
        if not url:
            raise SystemExit(f"repo-context {item.get('repo_id')} 缺 repo_url，先补全再同步")
        urls.append(url)
    if not urls:
        raise SystemExit("repo-context 未解析到任何 repo_url")
    return urls


def multica(profile: str | None, args: list[str], workspace_id: str) -> object:
    cmd = ["multica"]
    if profile:
        cmd += ["--profile", profile]
    cmd += args + ["--workspace-id", workspace_id, "--output", "json"]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise SystemExit(f"multica 失败 rc={r.returncode}: {' '.join(cmd)}\n{r.stderr.strip()[:500]}")
    try:
        return json.loads(r.stdout)
    except json.JSONDecodeError:
        raise SystemExit(f"multica 输出非 JSON: {' '.join(cmd)}\n{r.stdout.strip()[:500]}")


def list_workspace_repos(profile: str | None, workspace_id: str) -> list[str]:
    data = multica(profile, ["repo", "list"], workspace_id)
    # repo list --output json 输出裸数组 [{url,description}...]（cmd_repo.go PrintJSON(ws.Repos)）；
    # 兼容对象形 {"repos":[...]} 以防 CLI 版本差异。注意空数组是 falsy，(data or {}) 会把
    # 空清单静默吞成 {}——空数组走这里必须显式判型。
    if isinstance(data, list):
        repos = data
    else:
        repos = (data or {}).get("repos") or []
    return [r.get("url") for r in repos if isinstance(r, dict) and r.get("url")]


def build_plan(current: list[str], desired: list[str]) -> dict:
    cur, des = set(current), set(desired)
    return {
        "add": [u for u in desired if u not in cur],
        "already": [u for u in desired if u in cur],
        "stray": [u for u in current if u not in des],
    }


def cmd_plan(a: argparse.Namespace) -> None:
    plan = build_plan(list_workspace_repos(a.profile, a.workspace_id), desired_urls(a.repo_context))
    print(json.dumps(plan, ensure_ascii=False, indent=2))


def cmd_apply(a: argparse.Namespace) -> None:
    current = list_workspace_repos(a.profile, a.workspace_id)
    plan = build_plan(current, desired_urls(a.repo_context))
    if not a.yes:
        print(json.dumps(plan, ensure_ascii=False, indent=2))
        raise SystemExit("确认无误后加 --yes 执行（本次未做任何变更）")

    SNAPSHOT_DIR.mkdir(parents=True, exist_ok=True)
    snap = SNAPSHOT_DIR / f"wsrepos-{a.workspace_id}-{time.strftime('%Y%m%d-%H%M%S')}.json"
    snap.write_text(json.dumps(current, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"快照已存：{snap}", file=sys.stderr)

    if plan["add"]:
        multica(a.profile, ["repo", "add", *plan["add"]], a.workspace_id)
        print(f"已补挂 {len(plan['add'])} 条", file=sys.stderr)
    if a.prune and plan["stray"]:
        multica(a.profile, ["repo", "remove", *plan["stray"]], a.workspace_id)
        print(f"已摘除 stray {len(plan['stray'])} 条", file=sys.stderr)
    elif plan["stray"]:
        print(f"stray {len(plan['stray'])} 条未摘（--prune 才摘）：{plan['stray']}", file=sys.stderr)

    after = list_workspace_repos(a.profile, a.workspace_id)
    missing = [u for u in desired_urls(a.repo_context) if u not in set(after)]
    if missing:
        raise SystemExit(f"回读核对失败，仍缺 {len(missing)} 条：{missing}")
    print(f"回读核对通过：工作区仓清单 {len(after)} 条，与 repo-context 一致", file=sys.stderr)
    print("提示：daemon 重启后注册响应 repos>0 才会后台预热 .repos 缓存", file=sys.stderr)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("plan", "apply"):
        sp = sub.add_parser(name)
        sp.add_argument("--profile", help="multica profile（如 desktop-api.multica.ai）")
        sp.add_argument("--workspace-id", required=True)
        sp.add_argument("--repo-context", type=Path,
                        help="显式指定 repo-context.yaml 文件（多团队场景），缺省读本仓 docs/config/repo-context.yaml")
        if name == "apply":
            sp.add_argument("--yes", action="store_true", help="确认计划后执行")
            sp.add_argument("--prune", action="store_true", help="同步摘除 stray（清单有但 repo-context 无）")
    a = p.parse_args()
    (cmd_plan if a.cmd == "plan" else cmd_apply)(a)


if __name__ == "__main__":
    main()
