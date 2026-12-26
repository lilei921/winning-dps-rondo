#!/usr/bin/env python3
"""禁用 Multica Desktop 云端指定 runtime 继承的 skills。

按服务地址读取对应的 Desktop profile，默认使用云端，也支持 97 环境。
用法：python .cache/disable_multica_desktop_runtime_skills.py
      --workspace-id UUID --runtime-id UUID [--apply]
默认仅预览；不会修改 workspace skills 或 runtime 文件。Python 3.10+。
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any
from uuid import UUID

DEFAULT_SERVER = "https://api.multica.ai"
DESKTOP_PROFILE = "desktop-api.multica.ai"
SERVER_97 = "http://172.17.1.97:8080"
# 凭据必须来自同一服务的 Desktop profile。
DESKTOP_PROFILES = {DEFAULT_SERVER: DESKTOP_PROFILE, SERVER_97: "desktop-172.17.1.97-8080"}
VALID_ROOTS = {"provider", "universal", "plugin"}
SUPPORTED_PROVIDERS = {"claude", "codex"}


class ApiError(Exception):
    """A Multica API call failed."""


class MulticaClient:
    def __init__(self, base_url: str, token: str, workspace_id: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.headers = {
            "Authorization": f"Bearer {token}",
            "X-Workspace-ID": workspace_id,
            "Accept": "application/json",
        }

    def request(self, method: str, path: str, data: dict[str, Any] | None = None) -> Any:
        body = json.dumps(data).encode("utf-8") if data is not None else None
        headers = self.headers.copy()
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            self.base_url + path,
            data=body,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read(800).decode("utf-8", "replace")
            raise ApiError(f"HTTP {exc.code} ({method} {path}): {detail}") from exc
        except urllib.error.URLError as exc:
            raise ApiError(f"Connection failed ({method} {path}): {exc.reason}") from exc
        if not raw:
            return None  # 204 No Content from the disable API.
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ApiError(f"Invalid JSON returned from {method} {path}") from exc

    def list_agents(self, workspace_id: str) -> list[dict[str, Any]]:
        query = urllib.parse.urlencode({"workspace_id": workspace_id})
        result = self.request("GET", f"/api/agents?{query}")
        if not isinstance(result, list):
            raise ApiError("GET /api/agents did not return a list")
        return result

    def get_agent(self, agent_id: str) -> dict[str, Any]:
        result = self.request("GET", f"/api/agents/{urllib.parse.quote(agent_id, safe='')}")
        if not isinstance(result, dict):
            raise ApiError(f"Invalid response for agent {agent_id}")
        return result

    def discover_runtime_skills(self, runtime_id: str, timeout: float) -> list[dict[str, Any]]:
        prefix = f"/api/runtimes/{urllib.parse.quote(runtime_id, safe='')}/local-skills"
        result = self.request("POST", prefix)
        if not isinstance(result, dict) or not result.get("id"):
            raise ApiError(f"Runtime {runtime_id}: discovery did not return a request ID")
        request_id = urllib.parse.quote(str(result["id"]), safe="")
        started = time.monotonic()
        while result.get("status") in ("pending", "running"):
            if time.monotonic() - started >= timeout:
                raise ApiError(f"Runtime {runtime_id}: discovery timed out after {timeout:g}s")
            time.sleep(0.5)
            result = self.request("GET", f"{prefix}/{request_id}")
            if not isinstance(result, dict):
                raise ApiError(f"Runtime {runtime_id}: invalid discovery status response")
        if result.get("status") != "completed":
            raise ApiError(
                f"Runtime {runtime_id}: discovery {result.get('status')} "
                f"({result.get('error', 'unknown error')})"
            )
        if result.get("supported") is not True:
            raise ApiError(f"Runtime {runtime_id}: skill discovery unsupported")
        skills = result.get("skills") or []
        if not isinstance(skills, list):
            raise ApiError(f"Runtime {runtime_id}: invalid skills response")
        return skills

    def disable_skill(self, agent_id: str, runtime_id: str, skill: dict[str, Any]) -> None:
        payload = {
            "runtime_id": runtime_id,
            "root": skill["root"],
            "key": skill["key"],
            "name": skill.get("name") or "",
            "plugin": skill.get("plugin") or "",
            "enabled": False,
        }
        path = f"/api/agents/{urllib.parse.quote(agent_id, safe='')}/runtime-skills/enabled"
        self.request("PUT", path, payload)


def identity(runtime_id: str, skill: dict[str, Any]) -> tuple[str, str, str, str, str]:
    return (
        runtime_id,
        str(skill.get("provider") or ""),
        str(skill.get("root") or ""),
        str(skill.get("key") or ""),
        str(skill.get("plugin") or ""),
    )


def eligible_skill(skill: Any) -> bool:
    if not isinstance(skill, dict):
        return False
    if skill.get("can_disable") is not True:
        return False
    if skill.get("provider") not in SUPPORTED_PROVIDERS:
        return False
    if skill.get("root") not in VALID_ROOTS:
        return False
    if not isinstance(skill.get("key"), str) or not skill["key"].strip():
        return False
    if skill["root"] == "plugin" and (
        skill.get("provider") != "claude" or not skill.get("plugin")
    ):
        return False
    return True


def already_disabled(agent: dict[str, Any], skill: dict[str, Any]) -> bool:
    existing = agent.get("disabled_runtime_skills") or []
    if not isinstance(existing, list):
        raise ApiError(f"Agent {agent.get('id')}: invalid disabled_runtime_skills")
    return any(
        isinstance(item, dict) and identity(str(agent["runtime_id"]), skill)
        == identity(str(item.get("runtime_id") or ""), item)
        for item in existing
    )


def load_desktop_token(server: str = DEFAULT_SERVER) -> str:
    """仅从目标服务对应的 Desktop profile 读取用户凭据。"""
    if any(os.environ.get(key) for key in (
        "MULTICA_AGENT_ID", "MULTICA_TASK_ID", "MULTICA_DAEMON_PORT",
        "MULTICA_TASK_CONFIG_ROOT",
    )):
        raise ValueError("请在普通本地终端执行，禁止在 daemon 托管任务中读取用户凭据。")
    profile = DESKTOP_PROFILES[server]
    path = Path.home() / ".multica" / "profiles" / profile / "config.json"
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"无法读取 Desktop profile：{path}") from exc
    if (not isinstance(config, dict)
            or not isinstance(config.get("server_url"), str)
            or config["server_url"].rstrip("/") != server):
        raise ValueError(f"Desktop profile 的 server_url 必须为 {server}。")
    token = config.get("token")
    if not isinstance(token, str) or not token.strip().startswith("mul_"):
        raise ValueError(
            "Desktop profile 缺少有效用户 PAT，请运行 multica --profile "
            f"{profile} --server-url {server} login。"
        )
    return token.strip()


def desktop_environment(server: str = DEFAULT_SERVER) -> dict[str, str]:
    """为子进程固定目标服务连接，不修改父进程或默认 CLI 配置。"""
    env = os.environ.copy()
    env["MULTICA_SERVER_URL"] = server
    env["MULTICA_TOKEN"] = load_desktop_token(server)
    env.pop("MULTICA_WORKSPACE_ID", None)
    return env


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--server-url", choices=DESKTOP_PROFILES, default=DEFAULT_SERVER, help="目标 Desktop 服务地址")
    parser.add_argument("--workspace-id", required=True, type=UUID, help="云端 workspace UUID")
    parser.add_argument("--runtime-id", required=True, type=UUID, help="仅处理该 runtime 下的 agent")
    parser.add_argument("--agent-id", action="append", dest="agent_ids", default=[], metavar="UUID", help="进一步限定 agent，可重复指定")
    parser.add_argument("--apply", action="store_true", help="实际保存禁用状态；默认仅预览")
    parser.add_argument("--discovery-timeout", type=float, default=60, metavar="SECONDS", help="技能发现超时，默认 60 秒")
    args = parser.parse_args()
    args.workspace_id = str(args.workspace_id)
    args.runtime_id = str(args.runtime_id)
    return args


def main() -> int:
    args = parse_args()
    if args.discovery_timeout <= 0:
        print("ERROR: --discovery-timeout must be positive", file=sys.stderr)
        return 2
    try:
        server_url, workspace_id, token = args.server_url, args.workspace_id, load_desktop_token(args.server_url)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    client = MulticaClient(server_url, token, workspace_id)
    requested_ids = set(args.agent_ids)
    failures = 0
    changed = 0
    planned = 0
    skipped = 0
    runtime_cache: dict[str, list[dict[str, Any]]] = {}
    runtime_failures: dict[str, str] = {}
    print(f"Mode: {'APPLY' if args.apply else 'DRY RUN'} | workspace: {workspace_id}", flush=True)
    try:
        agent_summaries = client.list_agents(workspace_id)
    except ApiError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    selected = [
        a for a in agent_summaries
        if isinstance(a, dict)
        and a.get("id")
        and a.get("runtime_id") == args.runtime_id
        and not a.get("archived_at")
        and a.get("kind", "user") == "user"
        and (not requested_ids or a["id"] in requested_ids)
    ]
    found_ids = {a["id"] for a in selected}
    unknown_ids = requested_ids - found_ids
    for agent_id in sorted(unknown_ids):
        print(f"[WARN] Selected agent not found, archived, or has no runtime: {agent_id}", file=sys.stderr)
        failures += 1

    print(f"Selected agents: {len(selected)} | runtime: {args.runtime_id}")
    if not selected:
        print("ERROR: 目标 runtime 下未找到匹配 agent。", file=sys.stderr)
        return 1
    for summary in selected:
        agent_id = summary["id"]
        try:
            agent = client.get_agent(agent_id)
            runtime_id = agent.get("runtime_id")
            # 回读后再次核对，避免 agent 在查询期间改绑到其他 runtime。
            if (runtime_id != args.runtime_id or agent.get("archived_at")
                    or agent.get("kind", "user") != "user"):
                print(f"[FAIL] {agent_id}: agent 已不属于目标范围，停止处理该 agent。")
                failures += 1
                continue

            if runtime_id in runtime_failures:
                print(f"[SKIP] {agent.get('name', agent_id)}: {runtime_failures[runtime_id]}")
                failures += 1
                continue

            if runtime_id not in runtime_cache:
                try:
                    runtime_cache[runtime_id] = [
                        s for s in client.discover_runtime_skills(runtime_id, args.discovery_timeout)
                        if eligible_skill(s)
                    ]
                except ApiError as exc:
                    runtime_failures[runtime_id] = str(exc)
                    raise

            skills = runtime_cache[runtime_id]
            pending = [s for s in skills if not already_disabled(agent, s)]
            print(
                f"\nAgent: {agent.get('name', agent_id)} [{agent_id}]\n"
                f"  Runtime: {runtime_id} | discovered: {len(skills)} | to disable: {len(pending)}"
            )
            for skill in pending:
                label = f"{skill.get('name') or skill['key']} ({skill['root']}:{skill['key']})"
                planned += 1
                if not args.apply:
                    print(f"  [PREVIEW] disable {label}")
                    continue
                try:
                    client.disable_skill(agent_id, runtime_id, skill)
                    changed += 1
                    print(f"  [OK] disabled {label}")
                except ApiError as exc:
                    failures += 1
                    print(f"  [FAIL] {label}: {exc}", file=sys.stderr)
        except ApiError as exc:
            failures += 1
            print(f"[FAIL] Agent {summary.get('name', agent_id)} [{agent_id}]: {exc}", file=sys.stderr)

    print(f"\nSummary: planned={planned}, changed={changed}, skipped_agents={skipped}, failures={failures}")
    if not args.apply:
        print("Dry-run only. Add --apply to save these changes.")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
