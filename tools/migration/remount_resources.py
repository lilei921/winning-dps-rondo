#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Phase 4 资源改挂：local_directory → github_repo（硬切换 v1.2 §0 决议②）。

事实源：
- docs/config/repo-context.yaml —— 每仓 repo_url + target_branch（v0.7.0；--repo-context 可指向其他团队规格根仓）；
- workspace/workspace-skills/_shared/repo-registry.base.json —— delivery overlay（v0.7.0 起降级为应急回落层，常规为空）。

对指定项目：
  plan（默认，只读）：输出 diff 计划——待挂 github_repo（按 URL 去重）、待摘 local_directory、
                     已存在匹配、以及"已挂 github_repo 但不在目标清单"的陌生仓（需人工裁决）。
  apply：先快照（snapshots/<project-id>-<ts>.json）→ 先挂后摘（挂摘之间项目始终可用；
         快照即回滚依据）→ 逐步执行并落执行日志。

用法：
  python tools/migration/remount_resources.py plan --profile <p> --workspace-id <ws> --project-id <proj>
  python tools/migration/remount_resources.py apply ... [--root-url <url>] [--root-ref master]
                                                       [--fallback-ref dev] [--yes]

回滚（逆序）：按快照把 local_directory 挂回（resource add --type local_directory --local-path …），
再摘除恶意的 github_repo 即可；快照含改挂前完整 resource list。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
CONTEXT_YAML = REPO_ROOT / "docs" / "config" / "repo-context.yaml"
BASE_JSON = REPO_ROOT / "workspace" / "workspace-skills" / "_shared" / "repo-registry.base.json"
SNAPSHOT_DIR = Path(__file__).resolve().parent / "snapshots"


@dataclass(frozen=True)
class DesiredRepo:
    repo_id: str
    url: str
    ref: str


def load_desired(root_url: str | None, root_ref: str | None, fallback_ref: str,
                 context_path: Path | None = None) -> list[DesiredRepo]:
    import yaml  # 延迟导入：plan 之外的调用方不需要

    context_yaml = Path(context_path) if context_path else CONTEXT_YAML
    if not context_yaml.is_file():
        raise SystemExit(f"repo-context 不存在: {context_yaml}")
    ctx = yaml.safe_load(context_yaml.read_text(encoding="utf-8")) or {}
    base = json.loads(BASE_JSON.read_text(encoding="utf-8"))
    delivery = base.get("delivery") or {}
    out: list[DesiredRepo] = []
    for item in ctx.get("repos") or []:
        repo_id = item["repo_id"]
        url = item.get("repo_url") or ""
        if not url:
            raise SystemExit(f"repo-context {repo_id} 缺 repo_url，先补全再改挂")
        if item.get("repo_type") == "root-workspace":
            # root ref 优先级：--root-ref 显式传参 > repo-context target_branch（v0.6.0）> master
            ref = root_ref or item.get("target_branch") or "master"
            out.append(DesiredRepo(repo_id, root_url or url, ref))
            continue
        # 业务仓 ref 优先级（v0.7.0）：repo-context target_branch > delivery overlay > fallback
        ref = item.get("target_branch") or (delivery.get(repo_id) or {}).get("default_target_branch") or fallback_ref
        if not item.get("target_branch") and repo_id not in delivery:
            print(f"warn: {repo_id} 无 target_branch/overlay，ref 回退 {fallback_ref}", file=sys.stderr)
        out.append(DesiredRepo(repo_id, url, ref))
    return out


def multica(profile: str | None, args: list[str], workspace_id: str) -> dict:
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


def list_resources(profile: str | None, workspace_id: str, project_id: str) -> list[dict]:
    data = multica(profile, ["project", "resource", "list", project_id], workspace_id)
    if not isinstance(data, list):
        raise SystemExit(f"resource list 返回非列表: {data!r:.300}")
    return data


def diff_plan(current: list[dict], desired: list[DesiredRepo]) -> dict:
    gh_urls = {
        (r.get("resource_ref") or {}).get("url")
        for r in current
        if r.get("resource_type") == "github_repo"
    }
    desired_urls = {d.url for d in desired}
    return {
        "add": [d.__dict__ for d in desired if d.url not in gh_urls],
        "already": [d.__dict__ for d in desired if d.url in gh_urls],
        "remove": [
            {"id": r["id"], "label": r.get("label"), "resource_ref": r.get("resource_ref")}
            for r in current
            if r.get("resource_type") == "local_directory"
        ],
        "stray_github_repo": [
            {"id": r["id"], "url": u, "ref": (r.get("resource_ref") or {}).get("ref")}
            for r in current
            if r.get("resource_type") == "github_repo"
            and (u := (r.get("resource_ref") or {}).get("url")) not in desired_urls
        ],
    }


def cmd_plan(a: argparse.Namespace) -> None:
    desired = load_desired(a.root_url, a.root_ref, a.fallback_ref, a.repo_context)
    current = list_resources(a.profile, a.workspace_id, a.project_id)
    plan = diff_plan(current, desired)
    plan["summary"] = {
        "project_id": a.project_id,
        "desired_total": len(desired),
        "to_add": len(plan["add"]),
        "already_mounted": len(plan["already"]),
        "local_directory_to_remove": len(plan["remove"]),
        "stray_github_repo_needs_review": len(plan["stray_github_repo"]),
    }
    print(json.dumps(plan, ensure_ascii=False, indent=2))


def cmd_apply(a: argparse.Namespace) -> None:
    desired = load_desired(a.root_url, a.root_ref, a.fallback_ref, a.repo_context)
    current = list_resources(a.profile, a.workspace_id, a.project_id)
    plan = diff_plan(current, desired)
    s = plan["summary" ] = {
        "to_add": len(plan["add"]),
        "local_directory_to_remove": len(plan["remove"]),
        "stray_github_repo_needs_review": len(plan["stray_github_repo"]),
    }
    print(f"计划：挂 {s['to_add']}，摘 {s['local_directory_to_remove']}，"
          f"陌生 github_repo {s['stray_github_repo_needs_review']}（不自动处理）", file=sys.stderr)
    if plan["stray_github_repo"]:
        print("陌生 github_repo 需先人工裁决，apply 中止：", file=sys.stderr)
        print(json.dumps(plan["stray_github_repo"], ensure_ascii=False, indent=2), file=sys.stderr)
        raise SystemExit(2)
    if not a.yes:
        print(json.dumps(plan, ensure_ascii=False, indent=2))
        raise SystemExit("确认无误后加 --yes 执行（本次未做任何变更）")

    SNAPSHOT_DIR.mkdir(parents=True, exist_ok=True)
    snap = SNAPSHOT_DIR / f"{a.project_id}-{time.strftime('%Y%m%d-%H%M%S')}.json"
    snap.write_text(json.dumps(current, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"快照已存：{snap}", file=sys.stderr)

    log: list[dict] = []
    for d in plan["add"]:
        r = multica(a.profile, ["project", "resource", "add", a.project_id,
                                "--type", "github_repo", "--url", d["url"],
                                "--ref", d["ref"], "--label", d["repo_id"]], a.workspace_id)
        log.append({"op": "add", **d, "result_id": r.get("id")})
        print(f"挂 {d['repo_id']} -> {d['url']} @{d['ref']}", file=sys.stderr)
    for r in plan["remove"]:
        multica(a.profile, ["project", "resource", "remove", a.project_id, r["id"]], a.workspace_id)
        log.append({"op": "remove_local_directory", **r})
        print(f"摘 local_directory {r['id']} {r.get('label') or ''}", file=sys.stderr)

    log_path = snap.with_suffix(".log.json")
    log_path.write_text(json.dumps(log, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"执行日志：{log_path}", file=sys.stderr)
    print(json.dumps({"result": "ok", "snapshot": str(snap), "ops": len(log)}, ensure_ascii=False))


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="mode", required=True)
    for name, fn in [("plan", cmd_plan), ("apply", cmd_apply)]:
        sp = sub.add_parser(name)
        sp.add_argument("--profile", help="multica profile（如 desktop-172.17.1.97-8080）")
        sp.add_argument("--workspace-id", required=True)
        sp.add_argument("--project-id", required=True)
        sp.add_argument("--root-url", help="规格根仓 URL 覆盖（默认 repo-context root 的 gitee 地址）")
        sp.add_argument("--root-ref", default=None,
                        help="规格根仓 ref 覆盖（缺省读 repo-context root.target_branch，再缺省 master）")
        sp.add_argument("--fallback-ref", default="dev", help="无 target_branch/overlay 时的业务仓 ref 回退")
        sp.add_argument("--repo-context", type=Path,
                        help="显式指定 repo-context.yaml 文件（多团队场景，如 BI monorepo），缺省读本仓")
        if name == "apply":
            sp.add_argument("--yes", action="store_true", help="确认计划后执行")
        sp.set_defaults(fn=fn)
    a = p.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
