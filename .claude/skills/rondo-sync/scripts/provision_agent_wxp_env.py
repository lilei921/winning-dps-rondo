"""只补齐 WxP 工作区配置。默认参数随 Skill 分发，凭据通过 Multica 直接注入。"""
from __future__ import annotations

import argparse
import json
import ipaddress
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

import yaml
from cli_retry import run_cli
from workspace_paths import MANIFEST_REL, find_repo_root

REGISTRY = Path(__file__).resolve().parent.parent / "config" / "wxp.yaml"
SESSION = "WXP_TENANTSESSION"
SHARED = ("WXP_PRODUCT_NAME", "WXP_PRODUCT_BRANCH")
DEPLOY_ONLY = ("WXP_GROUP_NAME", "DEPLOY_SERVER")
COOKIE = "WXP_COOKIE"
# 兼容旧登记表，但不再把已迁入 Skill 的键自动填回平台。
LEGACY = ("WXP_ITERATION", "WXP_APP_PREFIX", "WXP_MODULE_BRANCH")


def valid_session(key, value):
    """清理前检查直接值的格式，不把掩码、路径或未填写的值当作可用会话。"""
    if not isinstance(value, str) or not value or value == "****":
        return False
    if key == COOKIE:
        return bool(re.match(r"^[^\s=;:/\\]+=", value)) and not re.search(r"[^ -~]", value)
    return not re.search(r"[^!-~]|;", value) and not value.upper().startswith("TENANTSESSION=")


def skill_config(name):
    path = find_repo_root() / "skills" / name / "config/defaults.json"
    return json.loads(path.read_text(encoding="utf-8-sig"))


def fixed_sites():
    """只按两个 Skill 中的固定站点核对旧值，避免把旧会话发到不同站点。"""
    build, deploy = skill_config("wxp-build"), skill_config("ssh-deploy")
    if build["apiHost"] != deploy["apiHost"]:
        raise ValueError("两个 Skill 的构建站点不一致")
    sites = {"WXP_API_HOST": build["apiHost"], "WXP_BASE_URL": deploy["opsBaseUrl"]}
    for key, value in sites.items():
        url = urlsplit(value)
        if not url.hostname or url.username is not None or url.scheme not in ("http", "https") or url.path or url.query or url.fragment:
            raise ValueError("Skill 站点必须为不含凭据的 HTTP(S) 源")
        if key == "WXP_API_HOST" and url.scheme != "https":
            raise ValueError("构建站点必须使用 HTTPS")
    return sites


def defaults_for(build, env):
    """只清理与当前工作区实际默认值等价的键。不同的显式覆盖和未知键保留。"""
    cfg = skill_config("wxp-build" if build else "ssh-deploy")
    if build:
        defaults = {"WXP_API_HOST": cfg["apiHost"], "WXP_ITERATION": cfg["iteration"]}
        if env.get("WXP_PRODUCT_NAME") == cfg["productName"] and env.get("WXP_PRODUCT_BRANCH") == cfg["productBranch"]:
            defaults.update(WXP_APP_PREFIX=cfg["appPrefix"], WXP_MODULE_BRANCH=cfg["moduleBranch"])
        return defaults
    d, ssh, art = cfg["deploy"], cfg["ssh"], cfg["artifact"]
    defaults = {
        "WXP_API_HOST": cfg["apiHost"], "WXP_BASE_URL": cfg["opsBaseUrl"],
        "WXP_ITERATION": d["iteration"], "DEPLOY_MODE": d["mode"], "DEPLOY_APP_ROOT": d["appRoot"],
        "DEPLOY_APP_VERSION": d["appVersion"], "DEPLOY_LOG_ROOT": d["logRoot"], "DEPLOY_WEB_PORT": str(d["webPort"]),
        "DEPLOY_SSH_USER": ssh["user"], "DEPLOY_SSH_PORT": str(ssh["port"]),
        "WXP_ARTIFACT_ORIGINS": ",".join(art["allowedOrigins"]), "WXP_DOWNLOAD_PARTS": str(art["downloadParts"]),
        "WXP_DOWNLOAD_TIMEOUT_SECONDS": str(art["downloadTimeoutSeconds"]),
    }
    targets = cfg["targets"].get(env.get("DEPLOY_SERVER"))
    if targets and env.get("DEPLOY_SSH_TARGETS") == json.dumps(targets, ensure_ascii=False, separators=(",", ":")):
        defaults["DEPLOY_SSH_TARGETS"] = env["DEPLOY_SSH_TARGETS"]
    # 只有本机 Runtime 的原目录才等价。其他账户、共享目录一律保留。
    if env.get("DEPLOY_STATE_DIR") == str(Path.home() / ".winning-deploy"):
        defaults["DEPLOY_STATE_DIR"] = env["DEPLOY_STATE_DIR"]
    return defaults


def group_config(groups: dict, manifest: dict, slug: str) -> dict:
    """只有显式、唯一分组才能使用该组的非敏感配置，部署目标不跨组继承。"""
    declared = manifest.get("workspace_groups") or {}
    names = [name for name, group in declared.items() if slug in (group.get("workspaces") or [])]
    if len(names) > 1:
        raise ValueError(f"{slug} 同时属于多个分组，请核对 provisioning.json")
    if not names:
        return {}
    name = names[0]
    cfg = groups.get(name)
    if cfg is None:
        return {}
    fields = (*SHARED, *DEPLOY_ONLY)
    if not isinstance(cfg, dict) or set(cfg) - set(fields) - {"WXP_API_HOST", "WXP_BASE_URL"}:
        raise ValueError(f"WxP 分组 {name} 只能登记四项非敏感参数")
    if not any(cfg.get(key) for key in fields):
        return {}
    missing = [key for key in fields if not cfg.get(key)]
    if missing:
        raise ValueError(f"WxP 分组 {name} 缺少 {', '.join(missing)}")
    return cfg


def read_config(slug: str, ws_id: str, manifest: dict) -> dict:
    """分组配置与旧版个人登记互斥，避免个人会话通过分组传播。"""
    if not REGISTRY.is_file():
        return {}
    try:
        data = yaml.safe_load(REGISTRY.read_text(encoding="utf-8-sig")) or {}
        if "workspace_groups" in data:
            if set(data) != {"workspace_groups"} or not isinstance(data["workspace_groups"], dict):
                raise ValueError("WxP 分组配置不能与个人登记混用")
            cfg = group_config(data["workspace_groups"], manifest, slug)
            if not cfg:
                return {}
        else:
            # 兼容尚未迁移的独立配置文件，仍须核对 owner 和工作区 ID。
            owners = data.get("owners", {})
            owner = slug.removeprefix("winning-")
            if owner not in owners:
                return {}
            cfg = owners[owner]
            if not isinstance(cfg, dict) or cfg.get("workspace_id") != ws_id:
                raise ValueError("WxP 注册表中的 workspace_id 不匹配")
        sites = fixed_sites()
        if any(k in cfg and cfg[k] != v for k, v in sites.items()):
            raise ValueError("旧登记与 Skill 固定站点不同，请核对会话归属")
        if set(cfg) - {*sites, "workspace_id", "session_source", SESSION, "WXP_BUILD_CREATOR", *SHARED, *DEPLOY_ONLY, *LEGACY}:
            raise ValueError("WxP 注册表包含未支持的字段")
        values = {key: cfg[key] for key in (*SHARED, *DEPLOY_ONLY, "WXP_BUILD_CREATOR", SESSION) if key in cfg}
        if cfg.get("session_source") == "multica" and SESSION in cfg:
            raise ValueError("Multica 托管会话不能同时登记本地值")
        if cfg.get("session_source") and cfg["session_source"] != "multica":
            if SESSION in cfg or cfg["session_source"] != "wxp-mcp":
                raise ValueError("会话来源冲突或不受支持")
            # 只读取显式指定的本机 MCP 配置，禁止自动继承其他 workspace 的会话。
            local = json.loads((Path.home() / ".claude.json").read_text(encoding="utf-8-sig"))
            env = local["mcpServers"]["wxp-mcp"]["env"]
            if env.get("WXP_API_HOST", sites["WXP_API_HOST"]) != sites["WXP_API_HOST"]:
                raise ValueError("MCP 会话与构建站点不一致")
            values[SESSION] = env[SESSION]
    except (yaml.YAMLError, OSError, UnicodeError, AttributeError, TypeError, KeyError, json.JSONDecodeError):
        # YAML/JSON 异常可能带出原始配置行。
        raise ValueError("无法解析 WxP 注册表或本机会话配置") from None
    if not all(isinstance(v, str) and v.strip() and v.strip() == v and v != "****" for v in values.values()):
        raise ValueError("WxP 配置必须是非空字符串")
    key = values.get(SESSION)
    if key and not valid_session(SESSION, key):
        raise ValueError("缺少有效的 WXP_TENANTSESSION 原始值")
    if "DEPLOY_SERVER" in values:
        try:
            ipaddress.IPv4Address(values["DEPLOY_SERVER"])
        except ValueError:
            raise ValueError("目标服务器必须是 IPv4") from None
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


def provision(workspace, dry_run=False, force_session=False, *, prune_defaults=False, cookie=None):
    workspaces = query(["workspace", "list", "--full-id"])
    matches = [w for w in workspaces if workspace in (w["id"], w.get("slug"))]
    if len(matches) != 1:
        raise ValueError("工作区不存在或匹配不唯一")
    ws_id, slug = matches[0]["id"], matches[0]["slug"]
    manifest = json.loads((find_repo_root() / MANIFEST_REL).read_text(encoding="utf-8"))
    cfg = read_config(slug, ws_id, manifest)
    if not cfg:
        if force_session or prune_defaults or cookie is not None:
            raise ValueError("工作区未配置 WxP 参数，不能强制更新")
        print(f"[SKIP] {slug} 未登记 WxP 配置，不写入占位值")
        return

    if force_session and not cfg.get(SESSION):
        raise ValueError("当前构建会话由 Multica 直接维护")
    if cookie is not None and not valid_session(COOKIE, cookie):
        raise ValueError("请输入与登记站点匹配的单行 WXP_COOKIE")
    sites = fixed_sites()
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
        if current.get("WXP_API_HOST", sites["WXP_API_HOST"]) != sites["WXP_API_HOST"]:
            raise ValueError(f"{name} 原有构建站点不同，禁止混用会话")
        build = "wxp-build" in skills
        if build == ("wxp-deploy" in skills):
            raise ValueError(f"{name} WxP 角色不唯一")
        allowed = (*SHARED, SESSION, "WXP_BUILD_CREATOR") if build else (*SHARED, SESSION, *DEPLOY_ONLY)
        desired = {k: cfg[k] for k in allowed if k in cfg}
        if not build:
            if current.get("WXP_BASE_URL", sites["WXP_BASE_URL"]) != sites["WXP_BASE_URL"]:
                raise ValueError("原有运维站点不同，禁止混用 Cookie")
            if cookie is not None:
                desired[COOKIE] = cookie
        changes = {k: v for k, v in desired.items() if k not in current or
                   ((k == COOKIE or (force_session and k == SESSION)) and current[k] != v)}
        effective = {**current, **changes}
        remove = set()
        if prune_defaults:
            required = SHARED if build else (*SHARED, *DEPLOY_ONLY)
            if not all(effective.get(k) for k in required):
                raise ValueError(f"{name} 缺少工作区参数，禁止清理")
            remove = {k for k, v in defaults_for(build, effective).items() if current.get(k) == v}
        for key in ([SESSION] if build else [SESSION, COOKIE]):
            if not valid_session(key, effective.get(key)):
                if prune_defaults:
                    raise ValueError(f"{name} 缺少 {key} 或格式无效，禁止清理")
                print(f"[WARN] {name} 请在 Multica 维护 {key}")
            elif key + "_FILE" in current and (prune_defaults or (key == COOKIE and cookie is not None)):
                remove.add(key + "_FILE")
        if changes or remove:
            pending.append((name, aid, current, changes, remove))
        else:
            print(f"[SKIP] {name} 已配置，保留已有值")

    for name, aid, current, changes, remove in pending:
        keys = "，".join(label + " " + ", ".join(items) for label, items in
                        [("写入", changes), ("移除", sorted(remove))] if items)
        if dry_run:
            print(f"[DRY] {name} 将{keys}")
            continue
        if read_env(aid, ws_id, reveal=True) != current:
            raise ValueError(f"{name} 配置已变化，请重新预演")
        # 整体替换 custom_env。未变更键使用 CLI 掩码原样保留，真实会话只走 stdin。
        kept = {k: v for k, v in current.items() if k not in remove}
        merged = {**dict.fromkeys(kept, "****"), **changes}
        result = run_cli(["multica", "agent", "env", "set", aid, "--workspace-id", ws_id,
                          "--custom-env-stdin"], stdin_text=json.dumps(merged))
        if result.returncode:
            raise ValueError(f"{name} 写入结果未确认，禁止自动重试")
        if read_env(aid, ws_id, reveal=True) != {**kept, **changes}:
            raise ValueError(f"{name} 写入后回读不一致")
        print(f"[OK] {name} 已回读确认 {keys}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", help="工作区 slug 或完整 ID")
    parser.add_argument("--dry-run", action="store_true", help="只预演，不写平台")
    parser.add_argument("--force-wxp-tenantsession", action="store_true", help="显式轮换构建会话")
    parser.add_argument("--prune-defaults", action="store_true", help="仅清理与 Skill 默认配置等价的变量")
    parser.add_argument("--cookie-stdin", action="store_true", help="从标准输入接收部署 Agent 的运维 Cookie")
    args = parser.parse_args()
    try:
        cookie = sys.stdin.read().rstrip("\r\n") if args.cookie_stdin else None
        provision(args.workspace, args.dry_run, args.force_wxp_tenantsession,
                  prune_defaults=args.prune_defaults, cookie=cookie)
        return 0
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, json.JSONDecodeError):
        print("[FAIL] 平台调用或配置异常，请先回查，不自动重试", file=sys.stderr)
    except ValueError as exc:
        print(f"[FAIL] {exc}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
