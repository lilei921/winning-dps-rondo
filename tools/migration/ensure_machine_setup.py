#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""⚠️ 已迁移：本脚本能力已并入 `rondo init`（rondo ≥1.3.13，docs/plans/rondo-init装机收敛方案.md）。

  rondo init            # 计划（不改动）；确认后 --yes
  rondo init --check    # 只读体检（= 本脚本 plan），有缺口 rc=3
  rondo init --yes      # 写入 + 迁 store（= 本脚本 apply --yes）

本壳保留至下个大版本，随后删除。新逻辑不再维护，请勿改这里，改 tools/rondo/src/commands/init/。

历史说明（能力描述以 rondo init 为准）：workspaces_root 统一约定（有 D 盘 D:\\multica_workspace，
无 D 盘 C:\\multica_ws，MAX_PATH 预算）+ pnpm store 同卷（跨卷硬链接静默失效）+ pnpm 钉版体检
（只检测不代跑，Nexus 400 坑）。apply 后须人工：逐个 daemon restart；store 迁移不搬旧内容，
新 store 首次 install 重新下载一次。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PINNED_FILE = REPO_ROOT / "templates" / "package-manager.txt"
PROFILES_DIR = Path.home() / ".multica" / "profiles"
DEFAULT_ROOT = r"D:\multica_workspace"
# MAX_PATH 预算参考：worktree gitdir 全路径 = root + \<workspace-id>\worktrees\<task>\<repo>\.git
# ≈ len(root) + 150 左右；留足余量，root 超过此长度直接 FAIL（Phase 0 Q3 实证 260 阈值）
ROOT_LEN_BUDGET = 60


# ---------- workspaces_root ----------

def profile_dirs(only: str | None) -> list[Path]:
    if not PROFILES_DIR.is_dir():
        raise SystemExit(f"未找到 {PROFILES_DIR}——本机还没用过 multica？")
    dirs = sorted(p for p in PROFILES_DIR.iterdir() if p.is_dir())
    if only:
        dirs = [p for p in dirs if p.name == only]
        if not dirs:
            raise SystemExit(f"profile 不存在：{only}（现有：{[p.name for p in PROFILES_DIR.iterdir() if p.is_dir()]}）")
    return dirs


def load_config(cfg: Path) -> dict:
    if not cfg.is_file():
        return {}
    try:
        data = json.loads(cfg.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise SystemExit(f"{cfg} 不是合法 JSON（{e}），先人工修复再跑，脚本不碰它")
    if not isinstance(data, dict):
        raise SystemExit(f"{cfg} 顶层非对象，异常，脚本不碰它")
    return data


def check_root(root: str) -> None:
    if len(root) > ROOT_LEN_BUDGET:
        raise SystemExit(f"root 过长（{len(root)} > {ROOT_LEN_BUDGET} 字符），MAX_PATH 预算不够：{root}")
    if not Path(root).anchor or not Path(root).is_absolute():
        raise SystemExit(f"root 必须是绝对路径：{root}")
    drive = Path(root).anchor  # Windows 下如 'D:\\'
    if drive and not Path(drive).exists():
        raise SystemExit(f"目标盘不存在：{drive}（本机无此盘，换 --root，如 C:\\multica_ws）")


def root_plan(names: list[Path], root: str) -> list[dict]:
    rows = []
    for pdir in names:
        cfg = pdir / "config.json"
        cur = load_config(cfg).get("workspaces_root")
        rows.append({
            "profile": pdir.name,
            "config": str(cfg),
            "current": cur,
            "action": "already" if cur == root else ("set" if cfg.is_file() else "create"),
        })
    return rows


# ---------- pnpm store 同卷 ----------

def pinned_pnpm() -> str:
    if not PINNED_FILE.is_file():
        raise SystemExit(f"缺 {PINNED_FILE}（钉版事实源），先确认在 multica_pro 仓内执行")
    return PINNED_FILE.read_text(encoding="utf-8").strip().removeprefix("pnpm@")


def run_capture(cmd: list[str]) -> tuple[int, str]:
    # pnpm 在 Windows 上是 corepack 的 .cmd shim——CreateProcess 不解析 PATHEXT，
    # subprocess 列表形直接 FileNotFoundError；先 shutil.which 解析再走 shell。
    # 参数全为脚本内固定串，无注入面。
    import shutil

    exe = shutil.which(cmd[0])
    if not exe:
        return 127, ""
    line = " ".join([f'"{exe}"', *cmd[1:]])
    r = subprocess.run(line, capture_output=True, text=True, encoding="utf-8",
                       errors="replace", shell=True)
    return r.returncode, (r.stdout or r.stderr).strip()


def desired_store(root: str) -> str:
    return f"{Path(root).drive}\\.pnpm-store"  # pnpm 官方约定名（与本机 D:\\.pnpm-store 一致）


def pnpm_plan(root: str, pinned: str) -> dict:
    rc, ver = run_capture(["pnpm", "--version"])
    if rc != 0:
        return {"available": False, "pinned": pinned,
                "note": "pnpm 不在 PATH（corepack 未启用？）——见 fix_commands"}
    rc, store_raw = run_capture(["pnpm", "store", "path"])
    store = store_raw.splitlines()[-1].strip() if store_raw else ""
    if rc != 0 or not store:
        return {"available": True, "version": ver, "pinned": pinned,
                "version_ok": ver == pinned,
                "note": "pnpm store path 查询失败", "fix_commands": corepack_fix(pinned)}
    same = Path(store).drive.upper() == Path(root).drive.upper()
    return {
        "available": True,
        "version": ver,
        "pinned": pinned,
        "version_ok": ver == pinned,
        "store_path": store,
        "store_volume": Path(store).drive,
        "root_volume": Path(root).drive,
        "same_volume": same,
        "action": "already" if same else "migrate",
        "desired_store": None if same else desired_store(root),
        **({} if ver == pinned else {"fix_commands": corepack_fix(pinned)}),
    }


def corepack_fix(pinned: str) -> list[str]:
    return ["corepack enable", f"corepack prepare pnpm@{pinned} --activate"]


# ---------- 子命令 ----------

def full_plan(a: argparse.Namespace) -> dict:
    check_root(a.root)
    pinned = pinned_pnpm()
    return {
        "target_root": a.root,
        "profiles": root_plan(profile_dirs(a.profile), a.root),
        "pnpm": pnpm_plan(a.root, pinned),
    }


def cmd_plan(a: argparse.Namespace) -> None:
    print(json.dumps(full_plan(a), ensure_ascii=False, indent=2))


def cmd_apply(a: argparse.Namespace) -> None:
    plan = full_plan(a)
    if not a.yes:
        print(json.dumps(plan, ensure_ascii=False, indent=2))
        raise SystemExit("确认无误后加 --yes 执行（本次未做任何变更）")

    # 1) workspaces_root
    Path(a.root).mkdir(parents=True, exist_ok=True)
    changed = []
    for row in plan["profiles"]:
        if row["action"] == "already":
            continue
        cfg = Path(row["config"])
        data = load_config(cfg)
        data["workspaces_root"] = a.root
        cfg.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        # 回读核对：写坏当场发现，不留给 daemon 启动时炸
        if load_config(cfg).get("workspaces_root") != a.root:
            raise SystemExit(f"回读核对失败：{cfg}")
        changed.append(row["profile"])
        print(f"[{row['action']}] {row['profile']}: workspaces_root = {a.root}", file=sys.stderr)
    print(f"workspaces_root：改 {len(changed)} 个 profile，跳过已一致 {len(plan['profiles']) - len(changed)} 个", file=sys.stderr)

    # 2) pnpm store 同卷迁移
    pn = plan["pnpm"]
    if pn.get("action") == "migrate":
        target = pn["desired_store"]
        rc, out = run_capture(["pnpm", "config", "set", "store-dir", target])
        if rc != 0:
            raise SystemExit(f"pnpm config set store-dir 失败：{out[:300]}")
        rc, now = run_capture(["pnpm", "store", "path"])
        if rc != 0 or Path(now.strip().splitlines()[-1]).drive.upper() != Path(target).drive.upper():
            raise SystemExit(f"store-dir 回读核对失败：{now[:300]}")
        print(f"pnpm store：{pn['store_path']} → {now.strip()}（同卷 ✅）", file=sys.stderr)
        print("⚠️ 旧 store 内容不搬，新 store 首次 install 重新下载一次（一个冷启动）", file=sys.stderr)
    elif pn.get("action") == "already":
        print(f"pnpm store：{pn['store_path']} 已与 root 同卷，跳过", file=sys.stderr)
    else:
        print(f"⚠️ pnpm 不可用，跳过 store 检查：{pn.get('note')}", file=sys.stderr)

    # 3) 收尾提示
    if pn.get("available") and not pn.get("version_ok"):
        print(f"⚠️ pnpm 版本 {pn['version']} ≠ 钉版 {pn['pinned']}，手动执行：", file=sys.stderr)
        for c in corepack_fix(pn["pinned"]):
            print(f"    {c}", file=sys.stderr)
    if not pn.get("available"):
        print("手动启用 corepack（联网，Nexus 400 时见运维手册 §4.3）：", file=sys.stderr)
        for c in corepack_fix(pn["pinned"]):
            print(f"    {c}", file=sys.stderr)
    if changed:
        print("⚠️ 逐个重启 daemon 生效（确认空闲）：", file=sys.stderr)
        for name in changed:
            print(f"    multica --profile {name} daemon restart", file=sys.stderr)


def main() -> None:
    print("⚠️ 本脚本已迁移为 rondo init（≥1.3.13），保留至下个大版本后删除，请改用：rondo init [--check|--yes]", file=sys.stderr)
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("plan", "apply"):
        sp = sub.add_parser(name)
        sp.add_argument("--profile", help="workspaces_root 只处理指定 profile（缺省全部）")
        sp.add_argument("--root", default=DEFAULT_ROOT, help=f"目标 workspaces_root（缺省 {DEFAULT_ROOT}）")
        if name == "apply":
            sp.add_argument("--yes", action="store_true", help="确认计划后执行")
    a = p.parse_args()
    (cmd_plan if a.cmd == "plan" else cmd_apply)(a)


if __name__ == "__main__":
    main()
