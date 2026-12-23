#!/usr/bin/env python3
"""按 provisioning.json 的 project.resources 为目标 Project 补齐仓库 Resource。

语义：
  - 只增不删：URL 精确匹配已挂载的 github_repo Resource 视为已配置；不改 ref /
    default_branch_hint / label / position，也不删除多余资源。
  - 新建时按清单传入 default_branch_hint 与 label（label 以 manifest 为准）。
  - Project 定位：分组 project.title 覆盖顶层默认（与 check_workspaces.py 同口径），
    在目标 workspace 内按标题精确匹配，不创建项目。
  - 组 project.resources 缺省时继承顶层；显式声明 [] 表示该组不挂仓库资源。
  - `workspace-config/workspaces/<slug>.json` 的 `project_resources` 可整体覆盖清单，
    用于“每个人特有”的仓库（未声明时沿用 manifest）。
  - 只读命令走传输层重试；写命令不重试。写入后回读一次校验 URL 已挂载。

用法：
  python provision_project_resources.py [workspace] [--workspace-id <uuid>]
      [--repo-root <path>] [--dry-run]
  # 默认 workspace 为 winning-admin；主同步流水线按每个目标 workspace 调用本脚本。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import encoding_bootstrap  # noqa: F401  # 先于任何输出完成 UTF-8 自举
from cli_retry import run_cli, run_cli_json
from workspace_paths import command_env, find_repo_root
from workspace_resource_overrides import effective_resources

DEFAULT_WORKSPACE_SLUG = "winning-admin"
MANIFEST_REL = Path("workspace-config") / "provisioning.json"


def normalize_url(url: str) -> str:
    """URL 只做首尾空白与尾部斜杠归一化，不做模糊匹配或仓库名猜测。"""
    return url.strip().rstrip("/") if isinstance(url, str) else ""


def resource_url(resource: dict) -> str:
    """取 github_repo Resource 的归一化 URL；其他类型返回空串。"""
    if resource.get("resource_type") != "github_repo":
        return ""
    ref = resource.get("resource_ref")
    return normalize_url(ref.get("url") if isinstance(ref, dict) else "")


def repo_name(url: str) -> str:
    """仅用于日志展示的仓库名。"""
    return url.rsplit("/", 1)[-1]


def workspace_env(workspace_id: str) -> dict[str, str]:
    """用 MULTICA_WORKSPACE_ID 定向 workspace，不改动 CLI 默认工作区。"""
    return {**command_env(), "MULTICA_WORKSPACE_ID": workspace_id}


def run_read(args: list[str], workspace_id: str):
    """只读 multica 命令：传输层故障自动重试。"""
    return run_cli_json(args, env=workspace_env(workspace_id))


def resolve_workspace_id(name_or_id: str) -> tuple[str, str]:
    """把 slug / name / id 解析为 (workspace_id, slug)。"""
    try:
        workspaces = run_cli_json(
            ["multica", "workspace", "list", "--output", "json"], env=command_env()
        )
    except RuntimeError as exc:
        raise SystemExit(f"workspace list 失败: {exc}") from exc
    for ws in workspaces:
        if name_or_id in (ws.get("id"), ws.get("slug"), ws.get("name")):
            return ws["id"], ws.get("slug", ws["id"])
    raise SystemExit(f"未找到 workspace: {name_or_id}")


def resolve_group(manifest: dict, slug: str) -> dict:
    """按 workspace slug 取分组配置；未分组返回空字典（回落顶层默认）。"""
    for group in (manifest.get("workspace_groups") or {}).values():
        if slug in (group.get("workspaces") or []):
            return group
    return {}


def expected_project(manifest: dict, slug: str) -> dict:
    """分组 project 覆盖顶层默认，与 check_workspaces.py 同一口径。"""
    group = resolve_group(manifest, slug)
    return {**(manifest.get("project") or {}), **(group.get("project") or {})}


def declared_resources(manifest: dict, slug: str) -> list[dict]:
    """取目标 workspace 生效的 Project 资源清单；结构错误抛 ValueError。"""
    resources = expected_project(manifest, slug).get("resources")
    if resources is None:
        return []
    if not isinstance(resources, list):
        raise ValueError(f"{MANIFEST_REL.as_posix()} 的 project.resources 必须是列表")
    out: list[dict] = []
    seen: set[str] = set()
    for repo in resources:
        url = normalize_url(repo.get("url") if isinstance(repo, dict) else "")
        if not url:
            raise ValueError(f"{MANIFEST_REL.as_posix()} 存在缺少 url 的 Project 资源：{repo!r}")
        if url in seen:
            raise ValueError(f"{MANIFEST_REL.as_posix()} 的 Project 资源重复：{url}")
        seen.add(url)
        hint = repo.get("default_branch_hint")
        label = repo.get("label")
        out.append({
            "url": url,
            "default_branch_hint": hint.strip() if isinstance(hint, str) and hint.strip() else None,
            "label": label.strip() if isinstance(label, str) and label.strip() else None,
        })
    return out


def find_project(workspace_id: str, title: str) -> dict | None:
    projects = run_read(["multica", "project", "list", "--output", "json"], workspace_id)
    return next((p for p in projects if p.get("title") == title), None)


def list_resources(workspace_id: str, project_id: str) -> list[dict]:
    return run_read(
        ["multica", "project", "resource", "list", project_id, "--output", "json"],
        workspace_id,
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="按 provisioning.json 的 project.resources 为 Project 补齐仓库 Resource（只增不删）"
    )
    parser.add_argument(
        "workspace", nargs="?", default=DEFAULT_WORKSPACE_SLUG,
        help=f"workspace slug / name / id，默认 {DEFAULT_WORKSPACE_SLUG}",
    )
    parser.add_argument("--workspace-id", help="显式 workspace id（优先于位置参数）")
    parser.add_argument("--dry-run", action="store_true", help="只预演，不写平台")
    parser.add_argument("--repo-root", help="本次使用的仓库根目录；省略时从当前目录、脚本目录上溯")
    args = parser.parse_args()

    root = find_repo_root(repo_root=args.repo_root)
    manifest = json.loads((root / MANIFEST_REL).read_text(encoding="utf-8"))
    workspace_id, slug = resolve_workspace_id(args.workspace_id or args.workspace)
    try:
        declared = declared_resources(manifest, slug)
        declared = effective_resources(root, slug, declared)
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc
    if not declared:
        print(f"[SKIP] Project 资源：{MANIFEST_REL.as_posix()} 未声明 project.resources")
        return

    title = expected_project(manifest, slug).get("title")
    if not title:
        raise SystemExit(f"{MANIFEST_REL.as_posix()} 未声明 project.title")
    project = find_project(workspace_id, title)
    if not project:
        raise SystemExit(f"workspace {slug} 未找到 Project '{title}'（应先执行 provision）")
    project_id = project["id"]
    print(f"目标 workspace: {slug} ({workspace_id})，Project: {title}，资源清单 {len(declared)} 条")

    existing = {resource_url(r) for r in list_resources(workspace_id, project_id)}
    skipped = [r for r in declared if r["url"] in existing]
    pending = [r for r in declared if r["url"] not in existing]
    for repo in skipped:
        print(f"  [SKIP] {repo_name(repo['url'])} | 已挂载，不维护")

    added: list[dict] = []
    failed: list[tuple[str, str]] = []
    for repo in pending:
        if args.dry_run:
            added.append(repo)
            continue
        command = [
            "multica", "project", "resource", "add", project_id,
            "--type", "github_repo", "--url", repo["url"],
        ]
        if repo["default_branch_hint"]:
            command += ["--default-branch-hint", repo["default_branch_hint"]]
        if repo["label"]:
            command += ["--label", repo["label"]]
        out = run_cli(command, env=workspace_env(workspace_id))  # 写命令不重试：避免重复写入
        if out.returncode != 0:
            failed.append((repo_name(repo["url"]), (out.stderr or out.stdout).strip()[:160]))
            continue
        added.append(repo)

    # 有写入才回读一次，逐条确认 URL 已进入 Project 资源。
    if added and not args.dry_run:
        actual = {resource_url(r) for r in list_resources(workspace_id, project_id)}
        confirmed = []
        for repo in added:
            if repo["url"] in actual:
                confirmed.append(repo)
            else:
                failed.append((repo_name(repo["url"]), "回读未命中"))
        added = confirmed

    for repo in added:
        tag = "[DRY ]" if args.dry_run else "[OK  ]"
        action = "预演挂载" if args.dry_run else "已挂载"
        print(f"  {tag} {repo_name(repo['url'])} | {action}（{repo['default_branch_hint'] or '无分支提示'}）")
    for name, err in failed:
        print(f"  [FAIL] {name} | {err}")
    verb = "预演挂载" if args.dry_run else "已挂载"
    print(f"跳过 {len(skipped)}，{verb} {len(added)}，失败 {len(failed)}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
