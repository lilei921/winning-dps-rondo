"""按工作区为 manifest 指定的 WxP Agent 补齐构建会话和默认参数。"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

import yaml
from cli_retry import run_cli
from workspace_paths import MANIFEST_REL, find_repo_root

REGISTRY = Path(__file__).resolve().parent.parent / "config" / "wxp.yaml"
HOST = "https://wxpcpp.winning.com.cn:2443"
SESSION = "WXP_TENANTSESSION"
SHARED = ("WXP_API_HOST", "WXP_PRODUCT_NAME", "WXP_PRODUCT_BRANCH")
BUILD_ONLY = ("WXP_ITERATION", "WXP_APP_PREFIX", "WXP_MODULE_BRANCH", "WXP_BUILD_CREATOR")


def read_config(slug: str, ws_id: str) -> dict:
    """只有显式登记的 owner 和工作区 ID 同时匹配，才可读取其会话。"""
    if not REGISTRY.is_file():
        return {}
    try:
        data = yaml.safe_load(REGISTRY.read_text(encoding="utf-8-sig")) or {}
        owners = data.get("owners", {})
        # 非标准名称必须按完整 slug 登记，不套用 TFS 的别名或白名单。
        owner = slug[len("winning-"):] if slug.startswith("winning-") else slug
        if owner not in owners:
            return {}
        cfg = owners[owner]
        if not isinstance(cfg, dict) or cfg.get("workspace_id") != ws_id:
            raise ValueError("WxP 注册表中的 workspace_id 不匹配")
        if set(cfg) - {"workspace_id", "session_source", SESSION, *SHARED, *BUILD_ONLY}:
            raise ValueError("WxP 注册表包含未支持的字段")
        values = {key: cfg[key] for key in (*SHARED, *BUILD_ONLY, SESSION) if key in cfg}
        if cfg.get("session_source"):
            if SESSION in cfg or cfg["session_source"] != "wxp-mcp":
                raise ValueError("会话来源冲突或不受支持")
            # 只读取显式指定的本机 MCP 配置，禁止自动继承其他 workspace 的会话。
            local = json.loads((Path.home() / ".claude.json").read_text(encoding="utf-8-sig"))
            env = local["mcpServers"]["wxp-mcp"]["env"]
            if env.get("WXP_API_HOST", HOST) != HOST:
                raise ValueError("MCP 会话与构建站点不一致")
            values[SESSION] = env[SESSION]
    except (yaml.YAMLError, OSError, UnicodeError, AttributeError, TypeError, KeyError, json.JSONDecodeError):
        # YAML/JSON 异常可能带出原始配置行。
        raise ValueError("无法解析 WxP 注册表或本机会话配置") from None
    values.setdefault("WXP_API_HOST", HOST)
    if values["WXP_API_HOST"] != HOST:
        raise ValueError("WxP 构建站点未登记")
    if not all(isinstance(v, str) and v.strip() and v.strip() == v and v != "****" for v in values.values()):
        raise ValueError("WxP 配置必须是非空字符串")
    key = values.get(SESSION, "")
    if not key or re.search(r"[^!-~]|;", key) or key.upper().startswith("TENANTSESSION="):
        raise ValueError("缺少有效的 WXP_TENANTSESSION 原始值")
    return values


def query(args: list[str]):
    """只读调用可重试，响应及 CLI 原始报错均不回显。"""
    out = run_cli(["multica", *args, "--output", "json"], transient=True)
    if out.returncode:
        raise ValueError("Multica 查询失败，请核对登录状态及权限")
    try:
        return json.loads(out.stdout)
    except json.JSONDecodeError:
        raise ValueError("Multica 返回格式异常") from None


def read_env(aid, ws_id, reveal=False):
    result = query(["agent", "env", "get", aid, "--workspace-id", ws_id,
                    *(["--show-values"] if reveal else [])])
    if not isinstance(result, dict) or result.get("agent_id") != aid or not isinstance(result.get("custom_env"), dict):
        raise ValueError("Agent 环境变量回读异常")
    return result["custom_env"]


def provision(workspace, dry_run=False, force_session=False):
    workspaces = query(["workspace", "list", "--full-id"])
    matches = [w for w in workspaces if workspace in (w["id"], w.get("slug"))]
    if len(matches) != 1:
        raise ValueError("工作区不存在或匹配不唯一")
    ws_id, slug = matches[0]["id"], matches[0]["slug"]
    cfg = read_config(slug, ws_id)
    if not cfg:
        if force_session:
            raise ValueError("工作区未登记 WxP 会话，不能强制更新")
        print(f"[SKIP] {slug} 未登记 WxP 配置，不写入占位值")
        return

    manifest = json.loads((find_repo_root() / MANIFEST_REL).read_text(encoding="utf-8"))
    agents = query(["agent", "list", "--workspace-id", ws_id])
    pending = []
    for spec in manifest["agents"]:
        if spec.get("wxp_env") is not True:
            continue
        name = spec["name"]
        hits = [a for a in agents if a.get("name") == name]
        if len(hits) != 1:
            if dry_run and not hits:
                print(f"[WARN] {name} 尚未供给")
                continue
            raise ValueError(f"{name} 不存在或匹配不唯一")
        agent = hits[0]
        skills = {s if isinstance(s, str) else s["name"] for s in agent.get("skills") or []}
        if skills != set(spec["skills"]) or not skills.intersection({"wxp-build", "wxp-deploy"}):
            raise ValueError(f"{name} 绑定不一致，停止下发")
        aid = agent["id"]
        current = read_env(aid, ws_id, reveal=True)
        if current.get("WXP_API_HOST", HOST) != HOST:
            raise ValueError(f"{name} 原有构建站点不同，禁止混用会话")
        # 仅补缺失字段。显式轮换仅允许改会话，不能抢占原有文件凭据。
        desired = {k: v for k, v in cfg.items() if k not in BUILD_ONLY or "wxp-build" in skills}
        if "WXP_TENANTSESSION_FILE" in current:
            if force_session:
                raise ValueError(f"{name} 已使用会话文件，请在原文件维护")
            desired.pop(SESSION)
        changes = {k: v for k, v in desired.items() if k not in current or
                   (force_session and k == SESSION and current[k] != v)}
        if changes:
            pending.append((name, aid, current, changes))
        else:
            print(f"[SKIP] {name} 已配置，保留已有值")

    for name, aid, current, changes in pending:
        keys = ", ".join(changes)
        if dry_run:
            print(f"[DRY] {name} 将维护 {keys}")
            continue
        if read_env(aid, ws_id, reveal=True) != current:
            raise ValueError(f"{name} 配置已变化，请重新预演")
        # 整体替换 custom_env。未变更键使用 CLI 掩码原样保留，真实会话只走 stdin。
        merged = {**dict.fromkeys(current, "****"), **changes}
        result = run_cli(["multica", "agent", "env", "set", aid, "--workspace-id", ws_id,
                          "--custom-env-stdin"], stdin_text=json.dumps(merged))
        if result.returncode:
            raise ValueError(f"{name} 写入结果未确认，禁止自动重试")
        if read_env(aid, ws_id, reveal=True) != {**current, **changes}:
            raise ValueError(f"{name} 写入后回读不一致")
        print(f"[OK] {name} 已回读确认 {keys}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", help="工作区 slug 或完整 ID")
    parser.add_argument("--dry-run", action="store_true", help="只预演，不写平台")
    parser.add_argument("--force-wxp-tenantsession", action="store_true", help="显式轮换构建会话")
    args = parser.parse_args()
    try:
        provision(args.workspace, args.dry_run, args.force_wxp_tenantsession)
        return 0
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, json.JSONDecodeError):
        print("[FAIL] 平台调用或配置异常，请先回查，不自动重试", file=sys.stderr)
    except ValueError as exc:
        print(f"[FAIL] {exc}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
