#!/usr/bin/env python3
"""同步 rondo-lilei 到 Multica Desktop 云端；Python 3.10+。

用法：python .cache/sync_multica_desktop.py [--check] [--runtime-id UUID] [--with-workflow | --skip-workflow]
默认跳过 workflow 前置检查和状态同步；服务端支持后可加 --with-workflow 启用。
--check 仅查询 workspace 和 runtime，不执行同步或技能发现。
校验需要 multica 和已登录的 desktop-api.multica.ai profile，执行同步还需要 rondo CLI。
失败即停止，不回滚已完成的步骤；不修改默认 CLI 配置。
"""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import UUID

from disable_multica_desktop_runtime_skills import (
    DEFAULT_SERVER,
    DESKTOP_PROFILES,
    desktop_environment,
)

WORKSPACE = "rondo-lilei"
DEFAULT_RUNTIME = "fc9383de-02a9-4f2e-b6d7-6ee1a9ff24d2"


def query_json(command: list[str], root: Path, env: dict[str, str]):
    """只捕获业务 JSON，凭据仅通过子进程环境传递。"""
    result = subprocess.run(
        command, cwd=root, env=env, check=True,
        stdout=subprocess.PIPE, encoding="utf-8", timeout=60,
    )
    return json.loads(result.stdout)


def main(workspace_slug: str = WORKSPACE, default_runtime: str | None = DEFAULT_RUNTIME,
         description: str = __doc__, server: str = DEFAULT_SERVER) -> int:
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument("--check", action="store_true", help="仅校验云端目标，不执行同步")
    parser.add_argument("--runtime-id", type=UUID, default=default_runtime, help="目标 Desktop runtime UUID")
    workflow = parser.add_mutually_exclusive_group()
    workflow.add_argument("--with-workflow", action="store_true", help="启用 workflow 前置检查和状态同步（需要服务端支持）")
    workflow.add_argument("--skip-workflow", action="store_true", help="跳过 workflow 前置检查和状态同步（默认行为，兼容旧命令）")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    disable_script = root / ".cache" / "disable_multica_desktop_runtime_skills.py"
    multica = shutil.which("multica")
    if not multica:
        print("未找到 multica，请先安装并加入 PATH。", file=sys.stderr)
        return 1
    if not args.check:
        rondo = shutil.which("rondo")
        if not rondo:
            print("未找到 rondo，请先安装 rondo CLI 并加入 PATH。", file=sys.stderr)
            return 1

    label = "校验 Desktop 配置"
    try:
        env = desktop_environment(server)
        profile = DESKTOP_PROFILES[server]
        # 97 的新 overlay 显式绑定 Desktop profile；原云端 overlay 沿用已有绑定。
        rondo_profile = ["--profile", profile] if server != DEFAULT_SERVER else []
        cli = [multica, "--profile", profile, "--server-url", server]
        print(f"服务器：{server} | workspace：{workspace_slug}", flush=True)
        label = "查询云端 workspace"
        workspace = query_json(cli + ["workspace", "get", workspace_slug, "--output", "json"], root, env)
        if not isinstance(workspace, dict) or workspace.get("slug") != workspace_slug:
            raise ValueError("查询结果与目标 workspace slug 不一致。")
        workspace_id = str(UUID(workspace["id"]))
        env["MULTICA_WORKSPACE_ID"] = workspace_id

        label = "校验云端 runtime"
        runtimes = query_json(
            cli + ["--workspace-id", workspace_id, "runtime", "list", "--output", "json"], root, env,
        )
        if not isinstance(runtimes, list):
            raise ValueError("runtime list 返回格式异常。")
        # 未配置默认 runtime 的入口仅在工作区有唯一 runtime 时自动选取。
        if args.runtime_id is None:
            if not runtimes:
                raise ValueError("目标 workspace 尚未注册 runtime。")
            if len(runtimes) > 1:
                ids = ", ".join(str(r["id"]) for r in runtimes)
                raise ValueError(f"请通过 --runtime-id 指定目标，可选 runtime：{ids}")
            runtime_id = str(UUID(runtimes[0]["id"]))
        else:
            runtime_id = str(args.runtime_id)
        if not any(
            isinstance(runtime, dict) and runtime.get("id") == runtime_id
            for runtime in runtimes
        ):
            raise ValueError("目标 runtime 不在云端 workspace 中，已停止。")
        print(f"目标 runtime：{runtime_id}", flush=True)
        if args.check:
            print(f"Desktop 目标校验通过：workspace-id={workspace_id}")
            return 0

        print(f"Workflow：{'启用检查和状态同步' if args.with_workflow else '跳过（可用 --with-workflow 启用）'}", flush=True)
        steps = [
            ("配置 Desktop workspace", [
                rondo, "workspace", "provision", "--workspace", workspace_slug,
                "--slug", workspace_slug, "--runtime-id", runtime_id, *rondo_profile,
                # 与常规同步入口一致，默认兼容尚未支持 workflow 的服务端。
                *([] if args.with_workflow else ["--skip-workflow"]),
            ]),
            ("同步 Desktop skills 和 agents", [
                rondo, "workspace", "sync", "--workspace", workspace_slug, *rondo_profile,
            ]),
            ("禁用 Desktop runtime 继承的 skills", [
                sys.executable, str(disable_script),
                "--server-url", server,
                "--workspace-id", workspace_id, "--runtime-id", runtime_id, "--apply",
            ]),
        ]
        for index, (label, command) in enumerate(steps, start=1):
            print(f"[{index}/{len(steps)}] {label}", flush=True)
            subprocess.run(command, cwd=root, env=env, check=True)
    except subprocess.CalledProcessError as exc:
        print(f"{label}失败（退出码 {exc.returncode}），已停止。", file=sys.stderr)
        return exc.returncode
    except subprocess.TimeoutExpired:
        print(f"{label}超时，已停止。", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        print(f"{label}失败：{exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\n同步已中断。", file=sys.stderr)
        return 130

    print(f"Multica Desktop 同步完成：{workspace_slug}。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
