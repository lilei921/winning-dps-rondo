/**
 * analysis validate — Analysis Gate 确定性检查（02 §5.4）。
 *
 * （裁决 D3 修订：自 rondo 收编起，实现位置为 @winning/skill-flow 包内
 * commands/analysis/validate.ts，原 projects/multica/workspace-skills/delivery-gate/scripts/validate-analysis.ts
 * 路径在迁移窗口期保持有效。）
 *
 * 用法: rondo analysis validate --issue <issue-id> --openspec-root <path> --workspace-id <id> [--out <path>] [--multica <cli>]
 *
 * 输入：Delivery Issue（metadata 已含 analysis.* 事实）+ OpenSpec Change 目录。
 * 输出：{ result: PASS | FAIL | UNKNOWN, checks: [...], reasons: [...] }
 * 退出码：0 = PASS，2 = FAIL，3 = UNKNOWN。
 *
 * 覆盖 02 §5.4 公共契约中当前可确定性检查的部分；
 * 依赖 05 Schema 细项（Artifact Graph / Schema Validate 细粒度规则）在 05 定稿后补充，
 * 当前以 OpenSpec 原生 validate（可用时）+ 结构存在性检查近似。
 *
 * D3-B：TFS 估算/管理不属于 Analysis Engineering Contract，Gate 不校验工时。
 *
 * 注意：Gate 只返回检查结果，不替代专业语义判断（02 §5.4 / §990）。
 *
 * 面向执行体的检查清单副本：projects/multica/workspace-skills/workitem-analysis/references/analysis-gate-checks.md；
 * 改动本文件检查时同步该文件。
 */

import { analysisRuntime } from "./runtime.js";
import type { RuntimeConfig } from "../../clients/config.js";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Command } from "commander";
import { FailError, UnknownError } from "../../cli/errors.js";
import { assertStableChangeRef, readChangeSchema, sourceSchemaViolation, nativeSourceSchemaViolation, changeKindSchemaViolation, type ChangeSchema } from "./change-schema.js";
import { markLeafExecuted } from "../../cli/output.js";
import { TOOL_VERSION } from "../../cli/version.js";
import { runCommand, runJson } from "../../clients/spawn.js";
import { MulticaClient } from "../../clients/multica.js";
import { commandExists } from "../../clients/which.js";
import { resolveOpenspecRootDir } from "../../clients/runtime-paths.js";
import { classifyTfsType, draftMetadataEntries, loadFactsFile, PreconditionError, validateDraftFields, type DraftFacts } from "./facts.js";
import { ANALYSIS_GATE_CHECKS, changeEvidenceDigest, metadataEvidenceDigest } from "./gate-evidence.js";
import { helpText, wantsHelp } from "./contract.js";

const USAGE = helpText("analysis validate");

type CheckResult = "PASS" | "FAIL" | "UNKNOWN";
interface Check { name: string; result: CheckResult; reasons: string[] }


function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function listMarkdown(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...listMarkdown(p));
    else if (e.endsWith(".md")) out.push(p);
  }
  return out;
}

interface Args { issue: string; openspecRoot: string; cli: string; workspaceId: string | null; out: string | null; previewFacts: string | null }

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i !== -1 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const issue = get("--issue");
  const openspecRoot = get("--openspec-root");
  if (!issue || !openspecRoot || !get("--workspace-id")) {
    process.stderr.write(USAGE);
    process.exit(64);
  }
  let previewFacts: string | null = null;
  const previewIdx = argv.indexOf("--preview-facts");
  if (previewIdx !== -1) {
    const value = argv[previewIdx + 1];
    if (!value || value.startsWith("--")) {
      process.stderr.write(`错误: --preview-facts 需要 draft facts 文件路径\n${USAGE}`);
      process.exit(64);
    }
    previewFacts = value;
    if (argv.includes("--out")) {
      process.stderr.write(`错误: --preview-facts 与 --out 不能同时使用（预览零写入）\n${USAGE}`);
      process.exit(64);
    }
  }
  return { issue, openspecRoot, cli: get("--multica") ?? "multica", workspaceId: get("--workspace-id"), out: get("--out"), previewFacts };
}

/** A Gate Result may only be saved under the validated Change; never rely on caller cwd. */
function gateOutputPath(openspecRoot: string, changeRef: unknown, requested: string | null): string | null {
  if (!requested) return null;
  assertStableChangeRef(changeRef);
  const expected = resolve(openspecRoot, "changes", changeRef, "logs", "analysis-gate-result.json");
  const supplied = isAbsolute(requested) ? resolve(requested) : resolve(dirname(openspecRoot), requested);
  if (supplied !== expected) {
    throw new FailError("Gate --out 必须指向当前 Change 的 logs/analysis-gate-result.json");
  }
  for (const dir of [resolve(openspecRoot, "changes"), resolve(openspecRoot, "changes", changeRef), dirname(expected)]) {
    if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
      throw new FailError("Gate --out 不允许经过符号链接目录: " + dir);
    }
  }
  return expected;
}

/**
 * 统一结果出口：stdout 契约不变（纯 JSON）；
 * --out 时同一 JSON 原子落盘（临时文件 + rename，目录不存在自动创建）——
 * 结果引用（facts gate.reasons_ref）据此获得确定性路径，无需刮取 stdout（P1-4）。
 */
export function emitResult(payload: unknown, exitCode: number, outPath: string | null): number {
  const text = JSON.stringify(payload, null, 2) + "\n";
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    const tmp = `${outPath}.tmp-${process.pid}`;
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, outPath);
  }
  process.stdout.write(text);
  return exitCode;
}

class Cli {
  private client: MulticaClient;

  constructor(runtime: RuntimeConfig) {
    this.client = new MulticaClient(runtime);
  }

  private ws(): string[] {
    return this.client.ws();
  }

  getIssue(issueId: string): Record<string, unknown> {
    // 特化形态（what 文案与缺失 id 的判定在调用方），用 run 透传而非 MulticaClient.getIssue
    // transient：读命令，空 stdout（传输层瞬态）由 spawn 层重试一次再判 UNKNOWN（P0）
    return this.client.run(["issue", "get", issueId, ...this.ws(), "--output", "json"], `读取 Issue(${issueId})`, { transient: true }) as Record<string, unknown>;
  }

  getMetadata(issueId: string): Record<string, unknown> {
    const out = this.client.run(["issue", "metadata", "list", issueId, ...this.ws(), "--output", "json"], `读取 metadata(issue=${issueId})`, { transient: true });
    if (out && typeof out === "object" && !Array.isArray(out)) return out as Record<string, unknown>;
    throw new UnknownError("metadata list 输出形状不可识别");
  }
}

export function checkIdentity(meta: Record<string, unknown>, schema: ChangeSchema | null): Check {
  const reasons: string[] = [];
  const tfsId = meta["tfs.id"];
  const tfsKind = classifyTfsType(meta["tfs.type"]);
  const hasTfs = !(tfsId === undefined || tfsId === null || String(tfsId) === "") || tfsKind !== null;
  if (hasTfs) {
    // TFS 来源：原有身份契约不变。
    if (tfsId === undefined || tfsId === null || String(tfsId) === "") reasons.push("缺少 metadata tfs.id");
    if (!tfsKind) reasons.push(`tfs.type 缺失或不支持: ${String(meta["tfs.type"])}`);
  } else {
    // Multica 原生 Issue：身份 = issue 自身 + analysis.change_kind，无 TFS 事实可查。
    if (meta["analysis.change_kind"] !== "corrective" && meta["analysis.change_kind"] !== "intentional") {
      reasons.push("analysis.change_kind 缺失或非法（corrective/intentional）——Multica 原生 Issue 的身份分类");
    }
  }
  if (schema) {
    const violation = hasTfs ? sourceSchemaViolation(tfsKind, schema) : nativeSourceSchemaViolation(meta, schema);
    if (violation) reasons.push(violation);
    const mismatch = changeKindSchemaViolation(meta["analysis.change_kind"], schema);
    if (mismatch) reasons.push(mismatch);
  } else if (meta["analysis.change_kind"] !== "corrective" && meta["analysis.change_kind"] !== "intentional") {
    if (hasTfs) reasons.push("analysis.change_kind 缺失或非法（corrective/intentional）");
  }
  return { name: "identity", result: reasons.length ? "FAIL" : "PASS", reasons };
}

export function checkChange(openspecRoot: string, meta: Record<string, unknown>): {
  check: Check; changeDir: string | null; schema: ChangeSchema | null;
} {
  const changeRef = meta["analysis.change_ref"];
  try {
    assertStableChangeRef(changeRef);
  } catch (exc) {
    return { check: { name: "change", result: "FAIL", reasons: [String((exc as Error).message)] }, changeDir: null, schema: null };
  }
  const changeDir = join(openspecRoot, "changes", changeRef);
  if (!existsSync(changeDir)) {
    return { check: { name: "change", result: "FAIL", reasons: [`Change 目录不存在: ${changeDir}`] }, changeDir: null, schema: null };
  }
  try {
    const schema = readChangeSchema(changeDir);
    return { check: { name: "change", result: "PASS", reasons: [] }, changeDir, schema };
  } catch (exc) {
    const kind: CheckResult = exc instanceof FailError ? "FAIL" : "UNKNOWN";
    return { check: { name: "change", result: kind, reasons: [(exc as Error).message] }, changeDir: null, schema: null };
  }
}

/**
 * 只有 OpenSpec 原生 status 在同一根仓、同一 Change、同一 Intentional Schema 下
 * 明确报告 specs=skipped，才能允许缺少 Delta Spec。不能仅凭 .openspec.yaml 的文字
 * 或另写一份 Artifact Graph 放行；无法读取权威状态即 UNKNOWN。
 */
function nativeSpecsSkipStatus(openspecRoot: string, changeDir: string): { result: CheckResult; reason: string } {
  if (!commandExists("openspec")) return { result: "UNKNOWN", reason: "OpenSpec CLI 不可用，无法核实 specs 的原生 skipped 状态" };
  const changeRef = basename(changeDir);
  let cp;
  try {
    cp = runCommand(["openspec", "status", "--change", changeRef, "--json"], openspecRoot);
  } catch (error) {
    return { result: "UNKNOWN", reason: `openspec status 无法执行: ${String(error)}` };
  }
  if (cp.status !== 0) {
    return { result: "UNKNOWN", reason: `openspec status 失败: ${(cp.stderr.trim() || cp.stdout.trim()).slice(0, 300)}` };
  }
  let status: any;
  try { status = JSON.parse(cp.stdout); }
  catch { return { result: "UNKNOWN", reason: "openspec status JSON 不可解析" }; }
  if (!status || typeof status !== "object"
    || typeof status.root?.path !== "string" || status.root.source === "implicit") {
    return { result: "UNKNOWN", reason: "openspec status 缺少可信根仓信息" };
  }
  try {
    if (realpathSync(status.root.path) !== realpathSync(dirname(openspecRoot))) {
      return { result: "UNKNOWN", reason: "openspec status 的 Root 与 Analysis 根仓不一致" };
    }
  } catch {
    return { result: "UNKNOWN", reason: "openspec status 的 Root 无法核实" };
  }
  if (status.changeName !== changeRef || status.schemaName !== "intentional-change") {
    return { result: "FAIL", reason: "Intentional Change 身份或 Schema 与 OpenSpec status 不一致" };
  }
  if (!Array.isArray(status.artifacts)) {
    return { result: "UNKNOWN", reason: "openspec status 缺少 artifacts 状态列表" };
  }
  const specs = status.artifacts.find((a: any) => a && a.id === "specs");
  if (!specs || typeof specs.status !== "string") {
    return { result: "UNKNOWN", reason: "openspec status 未返回 specs 的确定性状态" };
  }
  if (specs.status !== "skipped") {
    return { result: "FAIL", reason: `Intentional Change 缺少 specs/ Delta Specs；原生状态为 ${specs.status}` };
  }
  return { result: "PASS", reason: "" };
}

export function checkAcceptanceContract(schema: ChangeSchema | null, changeDir: string | null, openspecRoot: string): Check {
  const reasons: string[] = [];
  if (!schema || !changeDir) return { name: "acceptance_contract", result: "FAIL", reasons: ["前置检查未通过"] };
  const proposal = readText(join(changeDir, "proposal.md"));
  if (!proposal) reasons.push("缺少 proposal.md 或不可读");

  if (schema === "intentional-change") {
    // Intentional：Requirement + Scenario 构成验收契约
    const specFiles = listMarkdown(join(changeDir, "specs"));
    if (specFiles.length === 0) {
      const native = nativeSpecsSkipStatus(openspecRoot, changeDir);
      if (native.result === "UNKNOWN") {
        return { name: "acceptance_contract", result: "UNKNOWN", reasons: [...reasons, native.reason] };
      }
      if (native.result === "FAIL") reasons.push(native.reason);
    }
    const specText = specFiles.map((f) => readText(f) ?? "").join("\n");
    if (specText && !/Requirement/i.test(specText)) reasons.push("Specs 中未找到 Requirement");
    if (specText && !/Scenario/i.test(specText)) reasons.push("Specs 中未找到 Scenario");
  } else {
    // Corrective：Expected/Actual、Root Cause、Fix Strategy、Regression Scope
    const text = proposal ?? "";
    for (const [label, pattern] of [
      ["Expected Behavior", /expected/i],
      ["Root Cause", /root\s*cause/i],
      ["Fix Strategy", /fix\s*strategy/i],
      ["Regression Scope", /regression\s*scope/i],
    ] as const) {
      if (!pattern.test(text)) reasons.push(`proposal.md 缺少 ${label}`);
    }
  }
  return { name: "acceptance_contract", result: reasons.length ? "FAIL" : "PASS", reasons };
}

function checkTasks(changeDir: string | null): Check {
  const reasons: string[] = [];
  if (!changeDir) return { name: "tasks", result: "FAIL", reasons: ["前置检查未通过"] };
  const tasks = readText(join(changeDir, "tasks.md"));
  if (!tasks) return { name: "tasks", result: "FAIL", reasons: ["缺少 tasks.md"] };
  if (!/- \[[ x]\]/i.test(tasks)) reasons.push("tasks.md 未找到任何任务项");
  if (!/verification|验证/i.test(tasks)) reasons.push("tasks.md 未找到 Verification / 验证内容（每个 Implementation Task 必须有验证方式）");
  return { name: "tasks", result: reasons.length ? "FAIL" : "PASS", reasons };
}

function checkVerifyRecommendation(meta: Record<string, unknown>): Check {
  const reasons: string[] = [];
  const rec = meta["analysis.verify_agent.recommendation"];
  if (rec !== "required" && rec !== "not_required") reasons.push(`verify_agent.recommendation 缺失或非法: ${String(rec)}`);
  const reason = meta["analysis.verify_agent.reason"];
  if (typeof reason !== "string" || reason.trim() === "") reasons.push("verify_agent.reason 缺失");
  const focusRefs = meta["analysis.verify_agent.focus_refs"];
  if (typeof focusRefs !== "string" || focusRefs.trim() === "") {
    reasons.push("verify_agent.focus_refs 缺失");
  } else {
    try {
      const parsed = JSON.parse(focusRefs);
      if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((ref: unknown) => typeof ref !== "string" || !ref.trim())) {
        reasons.push("verify_agent.focus_refs 须为非空字符串引用数组");
      }
    } catch {
      reasons.push("verify_agent.focus_refs 不是合法 JSON 数组");
    }
  }
  return { name: "verify_recommendation", result: reasons.length ? "FAIL" : "PASS", reasons };
}

export function checkAiReview(schema: ChangeSchema | null, meta: Record<string, unknown>): Check {
  if (schema !== "intentional-change") return { name: "ai_review", result: schema ? "PASS" : "FAIL", reasons: schema ? ["Corrective 无强制 AI Review"] : ["Schema 未确认"] };
  const verdict = meta["analysis.ai_review.verdict"];
  const reasons: string[] = [];
  if (verdict === "NEEDS_REVISION") reasons.push("ai_review.verdict=NEEDS_REVISION");
  else if (verdict !== "APPROVED") reasons.push(`ai_review.verdict 缺失或非法: ${String(verdict)}`);
  if (typeof meta["analysis.ai_review.findings_ref"] !== "string" || !(meta["analysis.ai_review.findings_ref"] as string).trim()) reasons.push("ai_review.findings_ref 缺失或非法");
  return { name: "ai_review", result: reasons.length ? "FAIL" : "PASS", reasons };
}

function checkOpenSpecValidate(changeDir: string | null, meta: Record<string, unknown>, openspecRoot: string): Check {
  if (!changeDir) return { name: "openspec_validate", result: "FAIL", reasons: ["前置检查未通过"] };
  if (!commandExists("openspec")) {
    // openspec CLI 不可用：该检查项 UNKNOWN，Gate 整体 UNKNOWN（不得当放行）
    return { name: "openspec_validate", result: "UNKNOWN", reasons: ["openspec CLI 不可用（未安装或不在 PATH）"] };
  }
  const changeRef = String(meta["analysis.change_ref"]);
  // openspec 以 cwd 定位项目，必须在 OpenSpec 根仓下执行
  const cp = runCommand(["openspec", "validate", changeRef, "--strict"], openspecRoot);
  if (cp.status === 0) return { name: "openspec_validate", result: "PASS", reasons: [] };
  return { name: "openspec_validate", result: "FAIL", reasons: [`openspec validate --strict 失败: ${(cp.stderr.trim() || cp.stdout.trim()).slice(0, 500)}`] };
}

/**
 * 只读预览投影：校验 draft 字段并把「假想 stage 后」的 metadata 覆盖在平台现状上内存投影。
 * 不写任何 metadata/Gate 文件；返回投影后的 metadata 供既有 7 项检查复用。
 */
export function projectPreviewMetadata(
  platformMeta: Record<string, unknown>,
  draftRaw: unknown,
  factsPath: string,
): { metadata: Record<string, unknown>; draft: DraftFacts } {
  if (!draftRaw || typeof draftRaw !== "object" || Array.isArray(draftRaw)) {
    throw new PreconditionError("preview facts 文件不是 JSON 对象");
  }
  const raw = draftRaw as Partial<DraftFacts> & { gate?: unknown };
  if (raw.gate !== undefined) {
    throw new PreconditionError("draft facts 禁止含 gate 段（Gate 未跑即写 gate.result 属契约违规）");
  }
  const missing = validateDraftFields(raw);
  if (missing.length > 0) throw new PreconditionError(`facts 字段缺失或非法: ${missing.join("; ")}`);
  const draft = raw as DraftFacts;
  const entries = draftMetadataEntries(draft, { factsPath });
  return { metadata: { ...platformMeta, ...entries }, draft };
}

function main(rawArgs: string[]): number {
  if (wantsHelp(rawArgs)) {
    process.stdout.write(USAGE);
    return 0;
  }
  const args = parseArgs(rawArgs);
  const preview = args.previewFacts !== null;
  const checks: Check[] = [];
  let context: { issue_id: string; workspace_id: string; change_ref: string; change_kind: "corrective" | "intentional"; schema: ChangeSchema; change_dir: string; metadata_digest: string; metadata: Record<string, unknown> } | null = null;
  let checkedOut: string | null = null;
  let draftViolations: string[] = [];
  try {
    const cli = new Cli(analysisRuntime(rawArgs, args.cli, args.workspaceId));
    // 先确认 Issue 在当前工作区可读取（防止静默读错工作区）
    const issue = cli.getIssue(args.issue);
    if (!issue.id) throw new UnknownError(`Issue ${args.issue} 不可读取（不存在或不属于当前工作区）`);
    let meta = cli.getMetadata(args.issue);
    let draft: DraftFacts | null = null;
    if (args.previewFacts) {
      const draftRaw = loadFactsFile(args.previewFacts);
      const projected = projectPreviewMetadata(meta, draftRaw, args.previewFacts);
      meta = projected.metadata;
      draft = projected.draft;
    }
    // --openspec-root 语义统一：根仓路径自动归一到其 openspec/ 子目录
    const openspecRoot = resolveOpenspecRootDir(args.openspecRoot);
    checkedOut = gateOutputPath(openspecRoot, meta["analysis.change_ref"], args.out);
    const { check: change, changeDir, schema } = checkChange(openspecRoot, meta);
    if (draft) draftViolations = schema ? validateDraftFields(draft, schema) : validateDraftFields(draft);
    checks.push(checkIdentity(meta, schema));
    checks.push(change);
    checks.push(checkAcceptanceContract(schema, changeDir, openspecRoot));
    checks.push(checkTasks(changeDir));
    checks.push(checkVerifyRecommendation(meta));
    checks.push(checkAiReview(schema, meta));
    checks.push(checkOpenSpecValidate(changeDir, meta, openspecRoot));
    if (schema && changeDir && typeof meta["analysis.change_ref"] === "string" &&
        (meta["analysis.change_kind"] === "corrective" || meta["analysis.change_kind"] === "intentional")) {
      context = {
        issue_id: String(issue.id), workspace_id: args.workspaceId!,
        change_ref: meta["analysis.change_ref"], change_kind: meta["analysis.change_kind"],
        schema, change_dir: changeDir, metadata_digest: metadataEvidenceDigest(meta), metadata: meta,
      };
    }
  } catch (exc) {
    if (exc instanceof FailError || (preview && exc instanceof PreconditionError)) {
      return emitResult({ result: "FAIL", ...(preview ? { preview: true } : {}), checks, reasons: [exc.message] }, 2, null);
    }
    if (exc instanceof UnknownError) {
      const out = { result: "UNKNOWN", ...(preview ? { preview: true } : {}), checks, reasons: [exc.message] };
      return emitResult(out, 3, checkedOut);
    }
    throw exc;
  }

  let result: CheckResult = "PASS";
  if (checks.some((c) => c.result === "UNKNOWN")) result = "UNKNOWN";
  else if (checks.some((c) => c.result === "FAIL") || draftViolations.length > 0) result = "FAIL";
  const reasons = [
    ...checks.flatMap((c) => c.reasons.map((r) => `[${c.name}] ${r}`)),
    ...draftViolations.map((r) => `[draft] ${r}`),
  ];
  const code = result === "PASS" ? 0 : result === "FAIL" ? 2 : 3;
  if (preview) {
    return emitResult({ result, preview: true, checks, reasons }, code, null);
  }
  if (result === "PASS") {
    // 以同一份必需检查项契约约束 Gate 产出和 Complete 消费。
    const names = new Set(checks.map((check) => check.name));
    if (checks.length !== ANALYSIS_GATE_CHECKS.length || names.size !== ANALYSIS_GATE_CHECKS.length ||
        ANALYSIS_GATE_CHECKS.some((name) => !names.has(name))) {
      return emitResult({ result: "UNKNOWN", checks, reasons: ["Analysis Gate 必需检查项集合不完整"] }, 3, checkedOut);
    }
    if (!context) return emitResult({ result: "UNKNOWN", checks, reasons: ["Gate 缺少可核验的 Change 身份"] }, 3, checkedOut);
    try {
      const { change_dir, metadata, ...identity } = context;
      const change_digest = changeEvidenceDigest(change_dir, metadata);
      return emitResult({ result, tool_version: TOOL_VERSION, ...identity, change_digest, checks, reasons }, code, checkedOut);
    } catch (exc) {
      if (exc instanceof UnknownError) {
        return emitResult({ result: "UNKNOWN", checks, reasons: [exc.message] }, 3, checkedOut);
      }
      throw exc;
    }
  }
  return emitResult({ result, tool_version: TOOL_VERSION, checks, reasons }, code, checkedOut);
}

/** commander 注册：group=analysis；参数解析沿用原脚本实现以保证契约逐字节等价。 */
export function registerAnalysisValidate(group: Command): void {
  group
    .command("validate")
    .description("Analysis Gate 确定性检查（02 §5.4）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      process.exit(main(cmd.args));
    });
}
