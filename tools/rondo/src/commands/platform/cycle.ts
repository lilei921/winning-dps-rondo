/**
 * platform cycle —— 平台同步单周期（轮次优化重构方案 §5 / 任务卡 D21）。
 *
 *   rondo platform cycle --config <sync-config> [--registry-config <repo-registry>]
 *     [--role bot|human] [--steps reconcile,intake,review,scan,pr-sync,mirror]
 *     [--dry-run] [--verbose]
 *
 * 把 TFS Sync / PR Status Sync / Approval Bridge 三个 Autopilot 的确定性动作收敛为一次调用：
 *   bot 区：reconcile → intake → review（review-request --scan）→ scan（approval-scan）
 *           → pr-sync（reconcile-status --apply，含需求交接与 Bug 直跑收口）
 *   人  区：reconcile → mirror（mirror-approval）→ pr-sync（同一 PR 对账/收口入口）
 *
 * 设计约束（方案 §5.3）：
 *   - 每步失败隔离，不阻断后续步骤；依赖步骤 FAIL/UNKNOWN 时下游 SKIPPED；
 *   - `--steps` 支持单步重跑；
 *   - `--dry-run` 零写入：reconcile-workitem 暂不支持 dry-run 时整步跳过并在 detail 说明；
 *   - 退出码聚合：任一 FAIL → 2；无 FAIL 但 UNKNOWN → 3；否则 0。
 *
 * 角色分键不变（§13#1）：bot/human 由 sync.service_account 在场与否推导，也可显式 --role 覆盖。
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { parseFlags, runChain, exitOf, type ChainStep } from "../../cli/chain.js";
import { loadConfig, type SyncConfig } from "../tfs/reconcile-workitem.js";

const USAGE =
  "用法: rondo platform cycle --config <sync-config> [--registry-config <repo-registry>]\n" +
  "  [--role bot|human] [--steps reconcile,intake,review,scan,pr-sync,mirror] [--dry-run] [--verbose]\n";

const BOT_STEPS = ["reconcile", "intake", "review", "scan", "pr-sync"] as const;
const HUMAN_STEPS = ["reconcile", "mirror", "pr-sync"] as const;
const ALL_STEPS = new Set<string>(["reconcile", "intake", "review", "scan", "pr-sync", "mirror", "handoff", "bug-finalize"]);
const BOT_ONLY = new Set(["intake", "review", "scan"]);
const HUMAN_ONLY = new Set(["mirror"]);

/** handoff / bug-finalize 已折叠进 pr-sync（reconcile-status --apply 的确定性动作）。 */
const STEP_ALIASES: Record<string, string> = {
  handoff: "pr-sync",
  "bug-finalize": "pr-sync",
};

export function normalizeSteps(raw: string | undefined, role: "bot" | "human"): string[] | null {
  const defaults = role === "bot" ? BOT_STEPS : HUMAN_STEPS;
  const requested = (raw ? raw.split(",") : [...defaults]).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (const item of requested) {
    if (!ALL_STEPS.has(item)) return null;
    if (role === "human" && BOT_ONLY.has(item)) return null;
    if (role === "bot" && HUMAN_ONLY.has(item)) return null;
    const name = STEP_ALIASES[item] ?? item;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

export function planCycleSteps(opts: {
  role: "bot" | "human";
  syncConfig: string;
  registryConfig: string | null;
  names: readonly string[];
  dryRun: boolean;
}): ChainStep[] {
  const steps: ChainStep[] = [];
  for (const name of opts.names) {
    switch (name) {
      case "reconcile":
        steps.push({
          name,
          args: ["tfs", "reconcile-workitem", "--config", opts.syncConfig],
          write: true,
          counts: ["created", "updated", "skipped", "failed", "swept"],
          // reconcile-workitem 无 dry-run 语义；dry-run 时按零写入跳过（不伪造预览）。
          skipReason: opts.dryRun ? "dry-run：reconcile-workitem 暂不支持预览，零写入跳过" : undefined,
        });
        break;
      case "intake":
        steps.push({
          name,
          args: ["tfs", "intake-activate", "--config", opts.syncConfig],
          write: true,
          dryRunArgs: ["--dry-run"],
          counts: ["candidates", "activated", "skipped", "failed"],
        });
        break;
      case "review":
        steps.push({
          name,
          args: ["tfs", "review-request", "--scan", "--apply", "--config", opts.syncConfig],
          dependsOn: ["reconcile"],
          write: true,
          dryRunArgs: ["--dry-run"],
          counts: ["scanned", "requested", "skipped", "failed"],
        });
        break;
      case "scan":
        steps.push({
          name,
          args: ["tfs", "approval-scan", "--config", opts.syncConfig],
          write: true,
          dryRunArgs: ["--dry-run"],
          counts: ["candidates", "approved", "escalated", "waiting", "skipped", "cleaned", "failed"],
        });
        break;
      case "pr-sync":
        steps.push({
          name,
          args: ["pr", "reconcile-status", "--config", opts.registryConfig as string, "--apply", "--handoff", "auto"],
          write: true,
          dryRunArgs: ["--dry-run"],
          counts: ["scanned", "included", "finalized", "handoffs", "failed"],
        });
        break;
      case "mirror":
        steps.push({
          name,
          args: ["tfs", "mirror-approval", "--config", opts.syncConfig],
          write: true,
          dryRunArgs: ["--dry-run"],
          counts: ["mirrored", "answered", "skipped", "failed"],
        });
        break;
      default:
        throw new UnknownError(`未知周期步骤: ${name}`);
    }
  }
  return steps;
}

/** 从 sync-config 推导角色：sync.service_account 在场 = bot 工作区。 */
export function detectRole(cfg: SyncConfig): "bot" | "human" {
  return cfg.sync?.service_account ? "bot" : "human";
}

/** 显式 --registry-config 优先；platform-sync Skill 渲染布局下缺省取 sync-config 同目录 repo-registry.json。 */
export function resolveRegistryConfig(syncConfig: string, explicit: string | undefined): string | null {
  if (explicit) return explicit;
  const sibling = join(dirname(syncConfig), "repo-registry.json");
  return existsSync(sibling) ? sibling : null;
}

async function main(argv: string[]): Promise<number> {
  const { values, flags } = parseFlags(argv);
  const config = values.config;
  if (!config) {
    process.stderr.write(USAGE);
    return 64;
  }
  const dryRun = flags.has("dry-run");
  const verbose = flags.has("verbose");
  const explicitRole = values.role;
  if (explicitRole !== undefined && explicitRole !== "bot" && explicitRole !== "human") {
    process.stderr.write(`--role 只能是 bot 或 human（收到: ${explicitRole}）\n`);
    return 64;
  }

  let cfg: SyncConfig;
  try {
    cfg = loadConfig(config);
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: message }, null, 2) + "\n");
    process.stderr.write(`UNKNOWN: ${message}\n`);
    return 3;
  }
  const detected = detectRole(cfg);
  const role = (explicitRole ?? detected) as "bot" | "human";
  if (explicitRole && explicitRole !== detected) {
    process.stderr.write(`[platform cycle] 警告：显式 --role=${explicitRole} 与配置推导（${detected}）不一致，按显式值执行\n`);
  }

  const names = normalizeSteps(values.steps, role);
  if (!names) {
    process.stderr.write(`--steps 非法或与角色 ${role} 不匹配；可用步骤: ${role === "bot" ? BOT_STEPS.join(",") : HUMAN_STEPS.join(",")}\n`);
    return 64;
  }
  const registryConfig = resolveRegistryConfig(config, values["registry-config"]);
  if (names.includes("pr-sync") && !registryConfig) {
    process.stderr.write("周期包含 pr-sync，必须提供 --registry-config <repo-registry.json>（或与 sync-config 同目录存在 repo-registry.json）\n");
    return 64;
  }

  const steps = planCycleSteps({ role, syncConfig: config, registryConfig, names, dryRun });
  const outcome = runChain(steps, { dryRun, verbose });
  const payload = {
    result: outcome.result,
    role,
    cycle_id: `${new Date().toISOString()}#${role}`,
    dry_run: dryRun,
    changed: outcome.changed,
    steps: outcome.steps,
    failed: outcome.failed,
    unknown: outcome.unknown,
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  if (outcome.failed.length > 0) process.stderr.write(`FAIL: ${outcome.failed.join(", ")}\n`);
  if (outcome.result === "UNKNOWN") process.stderr.write(`UNKNOWN: ${outcome.unknown.join(", ")}\n`);
  return exitOf(outcome);
}

/** commander 注册：group=platform（顶层新组，平台同步入口）。 */
export function registerPlatformCycle(group: Command): void {
  group
    .command("cycle")
    .description("平台同步单周期（bot reconcile/intake/review/scan/pr-sync；人区 reconcile/mirror/pr-sync；--steps 单跑，--dry-run 零写入）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
