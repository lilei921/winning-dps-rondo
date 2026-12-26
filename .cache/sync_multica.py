#!/usr/bin/env python3
"""一键同步 winning-lilei 的 Multica 配置；支持 Windows、macOS 和 Linux。

用法：python .cache/sync_multica.py（部分系统使用 python3）。
默认兼容不支持 workflow 的旧服务端；支持后可加 --with-workflow 恢复供给。
需要已全局安装支持 --skip-workflow 的 rondo，并配置好 multica CLI。
任一步失败即停止，不回滚已完成的步骤。
"""

from pathlib import Path
import argparse
import shutil
import subprocess
import sys


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--with-workflow", action="store_true", help="启用 workflow 检查与状态供给（需要服务端支持）")
    args = parser.parse_args()
    # 根据脚本位置定位项目，避免依赖调用者的当前目录。
    root = Path(__file__).resolve().parent.parent
    disable_script = root / ".cache" / "disable_multica_runtime_skills.py"
    # 通过 PATH 定位全局安装的 rondo，与终端直接执行时保持一致。
    rondo = shutil.which("rondo")
    if not rondo:
        print("未找到 rondo，请先全局安装 rondo CLI 并加入 PATH。", file=sys.stderr)
        return 1
    print(f"使用 rondo：{rondo}", flush=True)
    if not disable_script.is_file():
        print(f"未找到脚本：{disable_script}", file=sys.stderr)
        return 1

    # 使用当前 Python 解释器，保持第三步的 Python 环境一致。
    steps = [
        ("配置 workspace", [
            rondo, "workspace", "provision",
            "--workspace", "winning-lilei", "--slug", "winning-lilei",
            "--runtime-id", "c0ae7474-866b-4bd1-b869-a361ab6d8be3",
            *([] if args.with_workflow else ["--skip-workflow"]),
        ]),
        ("同步 skills 和 agents", [
            rondo, "workspace", "sync", "--workspace", "winning-lilei",
        ]),
        ("禁用 runtime skills", [
            sys.executable, str(disable_script),
            "--workspace-id", "a9469044-700c-4206-80d2-b39bad65de56", "--apply",
        ]),
    ]
    for index, (label, command) in enumerate(steps, start=1):
        print(f"[{index}/{len(steps)}] {label}", flush=True)
        try:
            # 直接传递参数列表，无需依赖 Bash 或 PowerShell 的命令连接符。
            subprocess.run(command, cwd=root, check=True)
        except subprocess.CalledProcessError as exc:
            print(f"{label}失败（退出码 {exc.returncode}），已停止。", file=sys.stderr)
            return exc.returncode
        except OSError as exc:
            print(f"{label}无法执行：{exc}", file=sys.stderr)
            return 1
        except KeyboardInterrupt:
            print("\n同步已中断。", file=sys.stderr)
            return 130

    print("Multica 同步完成。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
