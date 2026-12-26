/**
 * analysis intake —— 准入事实包落账与新鲜度核验（AN-2）。
 *
 * 用法:
 *   rondo analysis intake --issue <id> --workspace-id <id> --facts <file>
 *     [--registry-config <file>] [--multica <cli>] [--dry-run]
 *     → 校验并幂等写入 metadata analysis.intake_facts（analysis-intake/v1）
 *   rondo analysis intake --issue <id> --workspace-id <id>
 *     [--registry-config <file>] [--root-repo <path>] [--multica <cli>]
 *     → 回读事实包并核验来源版本/commit/证据路径；缺失输出 first_intake=true（首次准入/未落账正常），
 *       非法/过期输出 first_intake=false 且 usable=false + fallback_required=true（exit 0，仅正式分析轮消费回退）
 *
 * 事实包不替代 Analysis Gate、Evidence 校验或人工审批；只供正式分析增量核验。
 */
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { FailError, UnknownError } from "../../cli/errors.js";
import { ExitSignal, logLine as log, markLeafExecuted } from "../../cli/output.js";
import { loadConfig, type BaseRegistryConfig, type RuntimeConfig } from "../../clients/config.js";
import { multicaPrefix } from "../../clients/multica-environment.js";
import { assertMetadataBudget } from "../../clients/metadata-budget.js";
import { resolveRuntimePaths } from "../../clients/runtime-paths.js";
import { runJson } from "../../clients/spawn.js";
import { analysisRuntime } from "./runtime.js";
import { PreconditionError } from "./facts.js";
import { analysisSchemaDocument, helpText, INTAKE_FACTS_METADATA_KEY, wantsHelp } from "./contract.js";
import {
  intakeMetadataReasons,
  normalizeIntakeFacts,
  validateIntakeFacts,
  verifyIntakePackage,
  type IntakeFacts,
} from "./intake-facts.js";

const USAGE = helpText("analysis intake");
const TERMINAL_STATUSES = new Set(["analysis_review", "done", "cancelled", "canceled", "closed"]);
export const INTAKE_FIRST_MISSING_REASON = "尚无 analysis.intake_facts（首次准入/未落账正常）";

interface Args {
  issue: string;
  workspaceId: string;
  facts: string | null;
  registryConfig: string | null;
  rootRepo: string | null;
  cli: string;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    if (i < 0) return null;
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new PreconditionError(`${flag} 缺值`);
    return value;
  };
  const issue = get("--issue");
  const workspaceId = get("--workspace-id");
  if (!issue || !workspaceId) throw new PreconditionError("用法错误：缺少 --issue / --workspace-id");
  return {
    issue,
    workspaceId,
    facts: get("--facts"),
    registryConfig: get("--registry-config"),
    rootRepo: get("--root-repo"),
    cli: get("--multica") ?? "multica",
    dryRun: argv.includes("--dry-run"),
  };
}

export function readIntakeFacts(path: string): IntakeFacts {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (exc) {
    throw new PreconditionError(`无法读取 intake facts 文件 ${path}: ${exc instanceof Error ? exc.message : String(exc)}`);
  }
  const invalid = validateIntakeFacts(raw);
  if (invalid.length > 0) {
    throw new PreconditionError(`intake facts 字段非法: ${invalid.join("; ")}`);
  }
  return normalizeIntakeFacts(raw);
}

/** 只读回读分支的 structured 输出（供单测与 triage/消费方复用）。 */
export function buildIntakeFallbackPayload(opts: {
  issue: string;
  schemaVersion: string;
  metadataKey: string;
  reasons: string[];
  firstIntake: boolean;
  pkg?: IntakeFacts;
}): Record<string, unknown> {
  return {
    result: "PASS",
    issue: opts.issue,
    schema_version: opts.schemaVersion,
    metadata_key: opts.metadataKey,
    ...(opts.pkg ? {
      tfs_id: opts.pkg.tfs_id,
      source_revision: opts.pkg.source_revision,
      candidates: opts.pkg.candidates.map((c) => ({
        repo_id: c.repo_id, repo_path: c.repo_path, commit: c.commit, scope: c.scope,
      })),
    } : {}),
    usable: false,
    fallback_required: true,
    first_intake: opts.firstIntake,
    reasons: opts.reasons,
  };
}

/** 只读回读分支的正常输出（first_intake 恒为 false，保留 usable/fallback_required 语义）。 */
export function buildIntakeReadPayload(opts: {
  issue: string;
  metadataKey: string;
  pkg: IntakeFacts;
  verdict: { usable: boolean; reasons: string[] };
  metadataReasons: string[];
}): Record<string, unknown> {
  const pkg = opts.pkg;
  return {
    result: "PASS",
    issue: opts.issue,
    schema_version: pkg.schema,
    metadata_key: opts.metadataKey,
    tfs_id: pkg.tfs_id,
    source_revision: pkg.source_revision,
    usable: opts.verdict.usable,
    fallback_required: !opts.verdict.usable,
    first_intake: false,
    reasons: opts.verdict.reasons,
    candidates: pkg.candidates.map((c) => ({
      repo_id: c.repo_id, repo_path: c.repo_path, commit: c.commit, scope: c.scope,
    })),
    metadata_reasons: opts.metadataReasons,
    open_questions: pkg.open_questions,
    suggested_goal: pkg.suggested_goal,
    ...(pkg.body_excerpt !== undefined ? { body_excerpt: pkg.body_excerpt } : {}),
    ...(pkg.body_blank_template !== undefined ? { body_blank_template: pkg.body_blank_template } : {}),
  };
}

function writePayload(opts: {
  issue: string;
  schemaVersion: string;
  metadataKey: string;
  dryRun: boolean;
  changed: boolean;
}): Record<string, unknown> {
  return {
    result: "PASS",
    issue: opts.issue,
    schema_version: opts.schemaVersion,
    metadata_key: opts.metadataKey,
    dry_run: opts.dryRun,
    changed: opts.changed,
    metadata_keys: [opts.metadataKey],
  };
}

function resolveReadRootRepo(
  args: Args,
  runtime: RuntimeConfig,
  issue: Record<string, unknown>,
): string {
  if (args.rootRepo) return args.rootRepo;
  let cfg: BaseRegistryConfig;
  if (args.registryConfig) {
    cfg = loadConfig<BaseRegistryConfig>(args.registryConfig, { requireRegistry: false });
  } else {
    cfg = { runtime };
  }
  cfg.runtime = runtime;
  return resolveRuntimePaths(cfg, {
    issue: issue as { project_id?: string | null },
    need: ["openspec"],
  }).rootRepo;
}

async function main(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(USAGE);
    return 0;
  }
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (exc) {
    process.stderr.write(`${USAGE}错误: ${exc instanceof Error ? exc.message : String(exc)}\n`);
    return 64;
  }
  const ws = ["--workspace-id", args.workspaceId];
  try {
    const runtime = analysisRuntime(argv, args.cli, args.workspaceId);
    const MC = multicaPrefix(runtime);
    const before = runJson([...MC, "issue", "get", args.issue, ...ws, "--output", "json"], "读取 Issue", undefined, { transient: true }) as Record<string, unknown>;
    if (!before.id) throw new UnknownError(`Issue ${args.issue} 不可读取（不存在或不属于当前工作区）`);
    const priorMeta = runJson([...MC, "issue", "metadata", "list", args.issue, ...ws, "--output", "json"], "读取 Issue metadata", undefined, { transient: true }) as Record<string, unknown>;

    if (args.facts) {
      const pkg = readIntakeFacts(args.facts);
      const currentTfsId = priorMeta["tfs.id"];
      if (currentTfsId !== undefined && currentTfsId !== null && String(currentTfsId).trim() !== "" &&
          String(currentTfsId).trim() !== pkg.tfs_id) {
        throw new PreconditionError(`intake facts tfs_id=${pkg.tfs_id} 与 Issue metadata tfs.id=${String(currentTfsId)} 不一致`);
      }
      const status = String(before.status ?? before.status_name ?? "");
      if (TERMINAL_STATUSES.has(status)) {
        throw new PreconditionError(`Issue.status=${status}，禁止改写准入事实包`);
      }
      const canonical = JSON.stringify(pkg);
      const entries: Record<string, string> = { [INTAKE_FACTS_METADATA_KEY]: canonical };
      if (String(priorMeta[INTAKE_FACTS_METADATA_KEY] ?? "") === canonical) {
        process.stdout.write(JSON.stringify(writePayload({
          issue: args.issue,
          schemaVersion: pkg.schema,
          metadataKey: INTAKE_FACTS_METADATA_KEY,
          dryRun: args.dryRun,
          changed: false,
        }), null, 2) + "\n");
        return 0;
      }
      assertMetadataBudget(priorMeta, entries, `Issue ${args.issue} analysis intake`);
      if (args.dryRun) {
        process.stdout.write(JSON.stringify(writePayload({
          issue: args.issue,
          schemaVersion: pkg.schema,
          metadataKey: INTAKE_FACTS_METADATA_KEY,
          dryRun: true,
          changed: true,
        }), null, 2) + "\n");
        return 0;
      }
      for (const [key, value] of Object.entries(entries)) {
        runJson([...MC, "issue", "metadata", "set", args.issue,
          "--key", key, "--value", value, "--type", "string", ...ws, "--output", "json"],
          `写入 metadata(key=${key})`);
      }
      const meta = runJson([...MC, "issue", "metadata", "list", args.issue, ...ws, "--output", "json"], "回读 metadata", undefined, { transient: true }) as Record<string, unknown>;
      if (String(meta[INTAKE_FACTS_METADATA_KEY] ?? "") !== canonical) {
        process.stdout.write(JSON.stringify({ result: "FAIL", reason: "回读校验不一致", mismatches: [`metadata ${INTAKE_FACTS_METADATA_KEY} 回读不一致`] }, null, 2) + "\n");
        return 2;
      }
      process.stdout.write(JSON.stringify(writePayload({
        issue: args.issue,
        schemaVersion: pkg.schema,
        metadataKey: INTAKE_FACTS_METADATA_KEY,
        dryRun: false,
        changed: true,
      }), null, 2) + "\n");
      return 0;
    }

    // 只读核验：缺失（first_intake=true，首次准入/未落账正常）或非法/过期
    // （first_intake=false）一律 usable=false + fallback_required=true（exit 0，只读）。
    // fallback_required 仅正式分析轮消费；first_intake=true 的准入轮走 rondo analysis triage。
    const raw = priorMeta[INTAKE_FACTS_METADATA_KEY];
    const fallback = (reasons: string[], pkg?: IntakeFacts, firstIntake = false): number => {
      process.stdout.write(JSON.stringify(buildIntakeFallbackPayload({
        issue: args.issue,
        schemaVersion: analysisSchemaDocument().intake_schema_version,
        metadataKey: INTAKE_FACTS_METADATA_KEY,
        reasons,
        firstIntake,
        pkg,
      }), null, 2) + "\n");
      return 0;
    };
    if (typeof raw !== "string" || !raw.trim()) return fallback([INTAKE_FIRST_MISSING_REASON], undefined, true);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch (exc) {
      return fallback([`analysis.intake_facts 不是合法 JSON: ${exc instanceof Error ? exc.message : String(exc)}`]);
    }
    const invalid = validateIntakeFacts(parsed);
    if (invalid.length > 0) return fallback([`analysis.intake_facts 字段非法: ${invalid.join("; ")}`]);
    const pkg = normalizeIntakeFacts(parsed);
    let rootRepo: string;
    try {
      rootRepo = resolveReadRootRepo(args, runtime, before);
    } catch (exc) {
      return fallback([`无法定位根仓/仓库映射: ${exc instanceof Error ? exc.message : String(exc)}`], pkg);
    }
    let verdict: { usable: boolean; reasons: string[] };
    try {
      verdict = verifyIntakePackage(pkg, rootRepo, priorMeta);
    } catch (exc) {
      verdict = { usable: false, reasons: [`核验异常（fail-closed 回退）: ${exc instanceof Error ? exc.message : String(exc)}`] };
    }
    process.stdout.write(JSON.stringify(buildIntakeReadPayload({
      issue: args.issue,
      metadataKey: INTAKE_FACTS_METADATA_KEY,
      pkg,
      verdict,
      metadataReasons: intakeMetadataReasons(pkg, priorMeta),
    }), null, 2) + "\n");
    return 0;
  } catch (exc) {
    if (exc instanceof PreconditionError || exc instanceof FailError) {
      process.stdout.write(JSON.stringify({ result: "FAIL", reason: exc.message }, null, 2) + "\n");
      return 2;
    }
    if (exc instanceof UnknownError) {
      log(`UNKNOWN: ${exc.message}`);
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }, null, 2) + "\n");
      return 3;
    }
    throw exc;
  }
}

export function registerAnalysisIntake(group: Command): void {
  group
    .command("intake")
    .description("准入事实包落账与新鲜度核验（analysis.intake_facts；过期回退完整探索）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
