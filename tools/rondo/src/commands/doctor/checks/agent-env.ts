/**
 * doctor/checks/agent-env.ts — agent env secret store 体检（agent级环境变量供给方案 D6）。
 *
 * 三项合一（值永不报告，只出路径与键名）：
 * ① secret store 存在性与可解析（~/.multica/secrets/agent-env.json）；
 * ② 泄露面：路径不得在 git 跟踪范围（仓内出现 secret store = 红线）；
 * ③ 本机 TFS_* env 存在性（存在 = 未注入键的机器兜底生效，方案 D4 优先级链）。
 * opt-in：仅 provision env 收敛的执行机需要，不进默认体检面。
 */

import { existsSync, readFileSync } from "node:fs";
import { agentEnvStorePath } from "../../../clients/agent-env.js";
import { resolveMulticaRoot } from "../../../clients/repo-root.js";
import { TFS_USER_ENV_VARS } from "../expectations.js";
import type { CheckContext, CheckOutcome } from "./registry.js";

export async function checkAgentEnvStore(_ctx: CheckContext): Promise<CheckOutcome> {
  const name = "agent_env";
  const storePath = agentEnvStorePath();

  // ② 泄露面：secret store 落在仓内 = 红线（不论文件是否存在先查路径）
  try {
    const { multicaRoot, monorepoRoot } = resolveMulticaRoot();
    for (const root of [multicaRoot, monorepoRoot]) {
      if (root && storePath.startsWith(root)) {
        return {
          name, level: "WARN", result: "FAIL", failure_kind: "store_in_git_tree",
          detail: `agent env secret store 路径在 git 仓内: ${storePath}（root: ${root}）——secret 值有入库泄露风险`,
          remediation: "把 secret store 移回仓外默认位 %USERPROFILE%\\.multica\\secrets\\agent-env.json",
        };
      }
    }
  } catch {
    // 非仓内环境（如独立执行机）：仓定位失败不影响 store 检查本身
  }

  // ③ 机器兜底 env（键名级报告，值永不出现）
  const tfsMissing = TFS_USER_ENV_VARS.filter((v) => !process.env[v]?.trim());
  const fallbackNote = tfsMissing.length === 0
    ? `本机兜底 env 齐（${TFS_USER_ENV_VARS.join("/")} 已配置）`
    : `本机兜底 env 缺: ${tfsMissing.join(", ")}（未注入键将无兜底——仅 provision 执行机可忽略）`;

  // ① 存在性与可解析
  if (!existsSync(storePath)) {
    return {
      name, level: "WARN", result: "INFO", failure_kind: "store_missing",
      detail: `agent env secret store 未配置: ${storePath}（仅当 provision 的 manifest 声明 agent env 时才需要）；${fallbackNote}`,
    };
  }
  try {
    const raw = JSON.parse(readFileSync(storePath, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("顶层必须是对象");
    const shared = Object.keys(raw.shared ?? {}).length;
    const secrets = Object.keys(raw.secrets ?? {}).length;
    return {
      name, level: "WARN", result: "PASS",
      detail: `secret store 在位可解析（shared ${shared} 键 / secrets ${secrets} 条，路径 ${storePath}）；${fallbackNote}`,
    };
  } catch (exc) {
    return {
      name, level: "WARN", result: "WARN", failure_kind: "store_unparseable",
      detail: `agent env secret store 不可解析: ${storePath}: ${exc instanceof Error ? exc.message : String(exc)}`,
      remediation: "修正 JSON 结构（{\"shared\": {...}, \"secrets\": {...}}），值只存在这一处，改坏前备份",
    };
  }
}
