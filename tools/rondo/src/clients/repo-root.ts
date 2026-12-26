/**
 * clients/repo-root.ts — monorepo 根目录定位。
 *
 * 包经 npm pack 全局安装后，模块位于全局 node_modules，不能再用 import.meta.url 回推仓内路径
 *（npm link 场景下符号链接解析恰好掩盖了这一点）。解析顺序：
 *   1. MULTICA_REPO_ROOT 环境变量（显式覆盖，指向 monorepo 根）；
 *   2. 从 cwd 逐级上溯，以 workspace-skills/_shared 标记目录命中为准。
 * 仓布局双候选（2026-11-16 布局漂移，与测试套件口径一致）：
 *   - legacy：projects/multica/workspace-skills/_shared（multica 平台仓），multicaRoot = <根>/projects/multica；
 *   - 现行：workspace/workspace-skills/_shared（gitee multica_pro 仓），multicaRoot = <根>/workspace。
 * 解析失败一律 UnknownError（exit 3）。
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { UnknownError } from "../cli/errors.js";

interface Layout {
  marker: string;
  /** 标记命中后 multicaRoot 相对 monorepo 根的子路径（"" 表示根即 multicaRoot 父） */
  multicaSub: string;
}

const LAYOUTS: Layout[] = [
  { marker: join("projects", "multica", "workspace-skills", "_shared"), multicaSub: join("projects", "multica") },
  { marker: join("workspace", "workspace-skills", "_shared"), multicaSub: "workspace" },
];

function hitLayout(root: string): Layout | undefined {
  return LAYOUTS.find((l) => existsSync(join(root, l.marker)));
}

export function resolveMulticaRoot(): { multicaRoot: string; monorepoRoot: string } {
  const envRoot = process.env.MULTICA_REPO_ROOT?.trim();
  if (envRoot) {
    const abs = resolve(envRoot);
    const layout = hitLayout(abs);
    if (!layout) {
      const markers = LAYOUTS.map((l) => l.marker).join(" 或 ");
      throw new UnknownError(`MULTICA_REPO_ROOT 无效（缺少标记目录 ${markers}）: ${abs}`);
    }
    return { multicaRoot: join(abs, layout.multicaSub), monorepoRoot: abs };
  }
  let dir = resolve(process.cwd());
  for (;;) {
    const layout = hitLayout(dir);
    if (layout) {
      return { multicaRoot: join(dir, layout.multicaSub), monorepoRoot: dir };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const markers = LAYOUTS.map((l) => l.marker).join(" 或 ");
  throw new UnknownError(
    `无法定位 monorepo 根：从 cwd(${process.cwd()}) 上溯未找到标记目录 ${markers}——请在 monorepo 内执行，或设置 MULTICA_REPO_ROOT 环境变量`,
  );
}
