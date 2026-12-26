/**
 * workspace check-daemon — 多 daemon 部署检查（multi-daemon-root-repo-resolution-plan 阶段 3 / R-14）。
 *
 * （rondo 收编：实现位置为 @winning/skill-flow 包内 commands/workspace/check-daemon.ts，
 * 原 projects/multica/scripts/check-daemon-setup.ts 在迁移窗口期保持有效。）
 *
 * 资源模型硬切换（v1.1 §0 决议②）后根仓解析走 Run 清单（github_repo 检出），
 * 与 local_directory 挂载/daemon 归属解耦——原 mount_uniqueness / delivery_affinity
 * 两项检查随共享目录模型一并删除，保留 daemon 身份与注册检查。
 *
 * 在 daemon 主机上执行（仓维护工具，不进平台物化）。检查项：
 *   1. daemon_env        — MULTICA_DAEMON_ID 部署变量已配置；
 *   2. daemon_registered — 该 ID 存在于目标工作区 runtime list 的 daemon_id 中；
 *   3. skill_flow        — rondo 版本信息（信息项，不参与 PASS/FAIL 判定）。
 *
 * 用法：rondo workspace check-daemon --workspace-id <id> [--project-id <id>（兼容保留，不再限定检查范围）]
 * 退出码：0 PASS / 2 FAIL（逐项 reasons）/ 3 UNKNOWN（CLI 失败等）/ 64 用法错误。
 * stdout 只出 JSON；日志走 stderr。
 */

import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { TOOL_VERSION } from "../../cli/version.js";
import { runJson } from "../../clients/spawn.js";

type CheckResult = "PASS" | "FAIL" | "UNKNOWN";
interface Check { name: string; result: CheckResult; reasons: string[] }

function log(msg: string): void { process.stderr.write(msg + "\n"); }

// --- 平台模型 ---
interface RuntimeRec { id?: string; name?: string; daemon_id?: string; provider?: string; status?: string }

const CLI = "multica";

function main(rawArgs: string[]): void {
  const argv = rawArgs;
  let workspaceId = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--workspace-id") workspaceId = argv[++i] ?? "";
    else if (argv[i] === "--project-id") { argv[++i]; /* 兼容保留：硬切换后检查不再按项目过滤 */ }
    else { log(`无法识别的参数: ${argv[i]}`); throw new ExitSignal(64); }
  }
  if (!workspaceId) {
    log("用法: rondo workspace check-daemon --workspace-id <id>");
    throw new ExitSignal(64);
  }

  const checks: Check[] = [];
  const daemonId = process.env.MULTICA_DAEMON_ID?.trim() || null;

  // 1. daemon_env
  checks.push(daemonId
    ? { name: "daemon_env", result: "PASS", reasons: [`MULTICA_DAEMON_ID=${daemonId}`] }
    : { name: "daemon_env", result: "FAIL", reasons: ["MULTICA_DAEMON_ID 未配置——为本 daemon 的 OS/服务环境配置该变量并重启 daemon（部署手册 runbook）"] });

  // 2. daemon_registered
  const runtimes = runJson([CLI, "runtime", "list", "--workspace-id", workspaceId, "--output", "json"], "读取 Runtime 列表", undefined, { transient: true }) as RuntimeRec[];
  const rtArr = Array.isArray(runtimes) ? runtimes : [];
  const daemonIds = new Set(rtArr.map((r) => r.daemon_id).filter((d): d is string => !!d));
  if (daemonId) {
    checks.push(daemonIds.has(daemonId)
      ? { name: "daemon_registered", result: "PASS", reasons: [`daemon ${daemonId} 在工作区有 ${rtArr.filter((r) => r.daemon_id === daemonId).length} 条 Runtime`] }
      : { name: "daemon_registered", result: "FAIL", reasons: [`MULTICA_DAEMON_ID=${daemonId} 不在本工作区任何 Runtime 的 daemon_id 中（现有: ${[...daemonIds].join(", ") || "<无>"}）——检查变量值或先启动 daemon 注册 Runtime`] });
  } else {
    checks.push({ name: "daemon_registered", result: "FAIL", reasons: ["MULTICA_DAEMON_ID 未配置，无法校验注册（先过 daemon_env）"] });
  }

  // 3. skill_flow（rondo-cli-plan §7.2 版本漂移治理）
  // 本命令运行于 rondo 进程内，可执行性自证；输出当前版本供与 registry 期望版本比对
  //（期望版本声明格式待评审定稿，plan §12 待决项 4；当前为信息项，不参与 PASS/FAIL 判定）。
  checks.push({ name: "skill_flow", result: "PASS", reasons: [`rondo ${TOOL_VERSION}（当前进程）`] });

  const failed = checks.some((c) => c.result === "FAIL");
  process.stdout.write(JSON.stringify({ result: failed ? "FAIL" : "PASS", checks }, null, 2) + "\n");
  throw new ExitSignal(failed ? 2 : 0);
}

/** commander 注册：group=workspace；参数解析沿用原脚本实现以保证契约逐字节等价。
 *  原脚本顶层 try/catch 的 UnknownError → exit 3 映射在此原样保留。 */
export function registerWorkspaceCheckDaemon(group: Command): void {
  group
    .command("check-daemon")
    .description("daemon 部署检查")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      try {
        main(cmd.args);
      } catch (exc) {
        if (exc instanceof UnknownError) {
          process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }, null, 2) + "\n");
          throw new ExitSignal(3);
        }
        throw exc;
      }
    });
}
