#!/usr/bin/env python3
"""同步本地 agents 和 skills 到 97 环境的 Multica Desktop 工作区 rondo-test。

用法：python .cache/rondo_test_sync.py [--check] [--runtime-id UUID] [--with-workflow]
默认使用 Codex (lileipc)，可用 --runtime-id 指定其他 runtime。
"""

from disable_multica_desktop_runtime_skills import SERVER_97
from sync_multica_desktop import main as sync_desktop

CODEX_RUNTIME_ID = "c55feddd-7910-480a-8f9f-9d6180b1f061"

def main() -> int:
    # 同步前由公共入口核对该 runtime 仍属于 rondo-test。
    return sync_desktop(workspace_slug="rondo-test", default_runtime=CODEX_RUNTIME_ID,
                        description=__doc__, server=SERVER_97)


if __name__ == "__main__":
    raise SystemExit(main())
