#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""仓库 registry 的只读查询入口。

持久元数据只读取 repo-context.yaml（身份 + 位置 repo_url + 语义 + TFS 归属）。
磁盘检出状态不在本工具推导：平铺布局（硬切换 v1.2 §0 决议②）下业务仓检出
落在各 Run workdir（<runDir>/<repo_path>/），不存在常驻本地位置可探。
"""
from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path

import yaml

CONTRACT_VERSION = "repo-registry-result/v1"
REGISTRY_RELPATH = Path("docs/config/repo-context.yaml")


def find_workspace_root(start: Path | None = None) -> Path:
    """定位包含基础配置与 OpenSpec 的工作区根，兼容子仓和 worktree。"""
    base = (start or Path.cwd()).resolve()
    for candidate in (base, *base.parents):
        if ((candidate / REGISTRY_RELPATH).is_file()
                and (candidate / "openspec").is_dir()):
            return candidate
    return Path(__file__).resolve().parents[1]


def _normalize(value: object) -> str:
    return str(value or "").strip().replace("\\", "/").rstrip("/").lower()


@dataclass(frozen=True)
class RepoRecord:
    repo_id: str
    repo_path: str
    repo_url: str
    repo_type: str
    responsibility: str
    keywords: tuple[str, ...]
    not_responsible_for: tuple[str, ...]
    tfs_project: str | None = None
    tfs_collection: str | None = None
    # root-workspace：规格根仓收敛分支（缺省 None → 消费方回落 master）；
    # 业务仓（v0.7.0 起）：默认交付分支，sync 渲染为 registry delivery.default_target_branch。
    target_branch: str | None = None

    def to_dict(self) -> dict:
        return {
            "repo_id": self.repo_id,
            "repo_path": self.repo_path,
            "repo_url": self.repo_url,
            "repo_type": self.repo_type,
            "responsibility": self.responsibility,
            "keywords": list(self.keywords),
            "not_responsible_for": list(self.not_responsible_for),
            "tfs_project": self.tfs_project,
            "tfs_collection": self.tfs_collection,
            "target_branch": self.target_branch,
        }


def _result(operation: str, repos=(), errors=()):
    """所有操作统一返回稳定 JSON 形状，调用方不依赖私有实现细节。"""
    errors = list(errors)
    return {
        "contract_version": CONTRACT_VERSION,
        "operation": operation,
        "status": "error" if errors else "ok",
        "repos": [] if errors else list(repos),
        "errors": errors,
    }


class RepoRegistry:
    def __init__(self, records: list[RepoRecord]):
        self.records = records
        self._identities: dict[str, list[RepoRecord]] = {}
        for record in records:
            for value in (record.repo_id, record.repo_path):
                key = _normalize(value)
                if key:
                    self._identities.setdefault(key, []).append(record)

    @classmethod
    def from_workspace(cls, workspace_root: Path | None = None,
                       context_path: Path | None = None) -> "RepoRegistry":
        # --repo-context 显式指定（v0.7.0，多团队规格根自治：渲染方可指向其他团队的
        # repo-context.yaml 文件）；缺省仍按 <workspace>/docs/config/repo-context.yaml 定位。
        path = Path(context_path) if context_path else (
            (Path(workspace_root) if workspace_root else find_workspace_root()) / REGISTRY_RELPATH)
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        records = []
        for item in data.get("repos") or []:
            records.append(RepoRecord(
                repo_id=item["repo_id"], repo_path=item["repo_path"],
                repo_url=item["repo_url"], repo_type=item["repo_type"],
                responsibility=item.get("responsibility", ""),
                keywords=tuple(item.get("keywords") or ()),
                not_responsible_for=tuple(item.get("not_responsible_for") or ()),
                tfs_project=item.get("tfs_project"), tfs_collection=item.get("tfs_collection"),
                target_branch=item.get("target_branch"),
            ))
        return cls(records)

    def _serialized(self, records: list[RepoRecord]) -> list[dict]:
        return [record.to_dict() for record in records]

    def list(self) -> dict:
        return _result("list", self._serialized(self.records))

    def get(self, repo_id: str) -> dict:
        records = [r for r in self.records if r.repo_id == repo_id]
        return _result("get", self._serialized(records), () if len(records) == 1 else ("unknown_repo_identity",))

    def resolve(self, value: str) -> dict:
        records = self._identities.get(_normalize(value), [])
        unique = list({record.repo_id: record for record in records}.values())
        if not unique:
            return _result("resolve", errors=("unknown_repo_identity",))
        if len(unique) != 1:
            return _result("resolve", errors=("ambiguous_repo_identity",))
        return _result("resolve", self._serialized(unique))

    def match_keywords(self, text: str, limit: int | None = None) -> dict:
        """保留字面匹配供辅助检索；语义选仓由 LLM 读取 registry 后判断。"""
        content = text or ""
        ranked = [(sum(content.count(keyword) for keyword in record.keywords if keyword), record)
                  for record in self.records]
        records = [record for score, record in sorted(ranked, key=lambda item: (-item[0], item[1].repo_id)) if score]
        return _result("match-keywords", self._serialized(records[:limit] if limit is not None else records))


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="只读仓库 registry 查询接口；语义选仓直接读取 repo-context.yaml")
    parser.add_argument("--workspace", type=Path)
    parser.add_argument("--repo-context", type=Path,
                        help="显式指定 repo-context.yaml 文件（多团队场景），优先于 --workspace 推导")
    sub = parser.add_subparsers(dest="operation", required=True)
    sub.add_parser("list")
    sub.add_parser("get").add_argument("repo_id")
    sub.add_parser("resolve").add_argument("value")
    match = sub.add_parser("match-keywords"); match.add_argument("text"); match.add_argument("--limit", type=int)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    registry = RepoRegistry.from_workspace(args.workspace, args.repo_context)
    if args.operation == "list": result = registry.list()
    elif args.operation == "get": result = registry.get(args.repo_id)
    elif args.operation == "resolve": result = registry.resolve(args.value)
    else: result = registry.match_keywords(args.text, args.limit)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    raise SystemExit(main())
