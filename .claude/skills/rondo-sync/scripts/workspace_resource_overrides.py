"""按 workspace overlay 解析 Project 仓库资源（共享于资源补齐 / label 对齐 / check）。

规则：
  - 默认取 provisioning.json 的分组 `project.resources`（组覆盖顶层）。
  - `workspace-config/workspaces/<slug>.json` 若声明 `project_resources`，则整体覆盖默认，
    供“每个人特有”的仓库/label 配置使用；未声明时完全沿用 manifest。
  - 条目结构错误抛 ValueError，由调用方决定如何呈现。
"""

from __future__ import annotations

import json
from pathlib import Path

OVERLAY_DIR = Path("workspace-config") / "workspaces"


def normalize_url(url: str) -> str:
    """URL 只做首尾空白与尾部斜杠归一化，不做模糊匹配或仓库名猜测。"""
    return url.strip().rstrip("/") if isinstance(url, str) else ""


def read_overlay(root: Path, slug: str) -> dict:
    """读取目标 workspace 的 overlay；不存在时返回空字典。"""
    path = root / OVERLAY_DIR / f"{slug}.json"
    if not path.is_file():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"overlay {path} 必须是 JSON 对象")
    return data


def effective_resources(root: Path, slug: str, fallback: list[dict] | None) -> list[dict]:
    """overlay.project_resources 覆盖 manifest 默认；未声明时返回 fallback（已归一化）。"""
    overlay = read_overlay(root, slug)
    if "project_resources" not in overlay:
        return [dict(r) for r in (fallback or [])]
    raw = overlay["project_resources"]
    if not isinstance(raw, list):
        raise ValueError(f"overlay {slug}.json 的 project_resources 必须是列表")
    out: list[dict] = []
    for repo in raw:
        url = normalize_url(repo.get("url") if isinstance(repo, dict) else "")
        if not url:
            raise ValueError(f"overlay {slug}.json 的 project_resources 存在缺少 url 的条目：{repo!r}")
        hint = repo.get("default_branch_hint")
        label = repo.get("label")
        out.append({
            "url": url,
            "default_branch_hint": hint.strip() if isinstance(hint, str) and hint.strip() else None,
            "label": label.strip() if isinstance(label, str) and label.strip() else None,
        })
    return out
