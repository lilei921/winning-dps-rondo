/**
 * analysis preflight —— 正式分析只读一次性预检（MULT-5 M5-2/M5-3/M5-4）。
 *
 * 用法:
 *   rondo analysis preflight --issue <KEY> --workspace-id <id> --openspec-root <path>
 *     [--registry-config <repo-registry.json>] [--root-repo <path>] [--module <module>]
 *     [--tfs-id <id>] [--change-kind corrective|intentional] [--change-ref <ref>]
 *     [--multica <cli>] [--profile <p>] [--help]
 *
 * 只读零写入：读取 Issue + metadata（平台读取不确定 → UNKNOWN exit 3）、只读核验 intake 事实包、
 * 计算 Change 建议/身份、输出完整 facts/工件模板、schema 摘要、canonical 路径、确定性命令与纪律。
 * 不写 metadata、不写盘、不 checkout、不发评论、不 commit。
 *
 * 退出码：0 PASS（可选增强失败仅入 warnings）/ 2 FAIL（参数非法、registry 配置非法/缺失）/
 *         3 UNKNOWN（平台读取不确定）/ 64 用法错误。stdout 仅 JSON；日志走 stderr。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { UnknownError } from "../../cli/errors.js";
import { TOOL_VERSION } from "../../cli/version.js";
import { loadConfig, type BaseRegistryConfig, type RuntimeConfig } from "../../clients/config.js";
import { resolveRepoRegistryConfig, skillLayoutFields } from "../../clients/config-discovery.js";
import { MulticaClient } from "../../clients/multica.js";
import { resolveOpenspecRootDir } from "../../clients/runtime-paths.js";
import { CHANGE_KINDS, type ChangeKind } from "./change-schema.js";
import { resolveIdentity } from "../change/resolve-identity.js";
import { compactRepoIdentities } from "./repos.js";
import {
  analysisSchemaDocument,
  helpText,
  INTAKE_FACTS_METADATA_KEY,
  suggestChangeRef,
  templateArtifacts,
  templateCanonicalPaths,
  templateFacts,
  templateOpenSpecCommands,
  wantsHelp,
} from "./contract.js";
import {
  normalizeIntakeFacts,
  validateIntakeFacts,
  verifyIntakePackage,
  type IntakeFacts,
} from "./intake-facts.js";
import { INTAKE_FIRST_MISSING_REASON } from "./intake.js";
import { hasBotState, shadowNoopPayload } from "./guard.js";

export const PREFLIGHT_SCHEMA_VERSION = "analysis-preflight/v1";
export const PREFLIGHT_TARGET_BYTES = 12 * 1024;
export const PREFLIGHT_MAX_BYTES = 16 * 1024;

export const PREFLIGHT_DISCIPLINE: readonly string[] = [
  "只读零写入；失败即停（UNKNOWN exit 3 停手上报）；PAT/凭据不回显；技能/契约在当前工作区技能根（路径以 skill_root/contracts_root 输出为准），禁 find / 与搜 $HOME。",
  "预算 25/35 轮（模型请求轮次，非 Gate）：准入 ≤15、正式 ≤35；并行只读合并计 1 轮。",
  "并批 3–5 条只读/轮（或 Bash 并行/分段）；checkout 并行；跨命令绝对路径 cd <workdir>/<repo> && ...。",
  "输出 ≤80 行/≤4KB（rg -n -m 20 --max-columns 200/sed/head）；禁整文件 cat/ls -R。",
  "同线索 2 轮无新证据停手；写前目标 ≤18–20 轮；禁读历史 Change/templates 范本与 dist；常规不预读契约，异常按指针读；openspec 事实已合并于 openspec_facts，不再逐条探测 help/status/instructions/list。",
];
const USAGE = helpText("analysis preflight");

interface PreflightArgs {
  issue: string;
  workspaceId: string;
  openspecRoot: string;
  registryConfig: string | null;
  rootRepo: string | null;
  module: string | null;
  tfsId: string | null;
  changeKind: string | null;
  changeRef: string | null;
  multica: string | null;
  profile: string | null;
}

const VALUE_FLAGS: Record<string, keyof PreflightArgs> = {
  "--issue": "issue",
  "--workspace-id": "workspaceId",
  "--openspec-root": "openspecRoot",
  "--registry-config": "registryConfig",
  "--root-repo": "rootRepo",
  "--module": "module",
  "--tfs-id": "tfsId",
  "--change-kind": "changeKind",
  "--change-ref": "changeRef",
  "--multica": "multica",
  "--profile": "profile",
};

/** 严格参数解析：未知参数/缺值/缺必填返回错误文本（调用方 exit 64）。 */
export function parsePreflightArgs(argv: string[]): { ok: true; args: PreflightArgs } | { ok: false; message: string } {
  const values: Partial<Record<keyof PreflightArgs, string>> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const key = VALUE_FLAGS[flag];
    if (!key) return { ok: false, message: `未知参数: ${flag}` };
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) return { ok: false, message: `${flag} 缺值` };
    values[key] = value;
  }
  const missing = (["issue", "workspaceId", "openspecRoot"] as const).filter((k) => !values[k] || !values[k]!.trim());
  if (missing.length > 0) {
    const flags = missing.map((k) => Object.entries(VALUE_FLAGS).find(([, v]) => v === k)![0]);
    return { ok: false, message: `缺少必填参数: ${flags.join(" / ")}` };
  }
  return {
    ok: true,
    args: {
      issue: values.issue!.trim(),
      workspaceId: values.workspaceId!.trim(),
      openspecRoot: values.openspecRoot!.trim(),
      registryConfig: values.registryConfig ?? null,
      rootRepo: values.rootRepo ?? null,
      module: values.module ?? null,
      tfsId: values.tfsId ?? null,
      changeKind: values.changeKind ?? null,
      changeRef: values.changeRef ?? null,
      multica: values.multica ?? null,
      profile: values.profile ?? null,
    },
  };
}

function failPayload(code: string, reasons: string[]): Record<string, unknown> {
  return {
    result: "FAIL",
    read_only: true,
    schema_version: PREFLIGHT_SCHEMA_VERSION,
    tool_version: TOOL_VERSION,
    code,
    reasons,
  };
}

function unknownPayload(reason: string): Record<string, unknown> {
  return {
    result: "UNKNOWN",
    read_only: true,
    schema_version: PREFLIGHT_SCHEMA_VERSION,
    tool_version: TOOL_VERSION,
    reason,
  };
}

function emit(payload: unknown, exitCode: number): number {
  // 紧凑单行 JSON：控制 agent 读取体积（≤12KB 目标/16KB 硬上限）；stdout 仅 JSON。
  process.stdout.write(JSON.stringify(payload) + "\n");
  return exitCode;
}

function fail(code: string, reasons: string[]): number {
  return emit(failPayload(code, reasons), 2);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function compactMetaValue(value: unknown, max = 160): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return truncate(text ?? "", max);
}

/** 当前已有 analysis.* 状态的紧凑摘要（仅键名与截断值，避免凭据/大包外泄）。 */
export function compactAnalysisState(meta: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!key.startsWith("analysis.")) continue;
    out[key] = compactMetaValue(value);
  }
  return out;
}

/** 只读核验 analysis.intake_facts（与 analysis intake 回读分支同源语义；不写不落盘）。 */
export function readIntakeSummary(
  meta: Record<string, unknown>,
  rootRepo: string,
): Record<string, unknown> {
  const base = { metadata_key: INTAKE_FACTS_METADATA_KEY };
  const raw = meta[INTAKE_FACTS_METADATA_KEY];
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ...base,
      first_intake: true,
      usable: false,
      fallback_required: true,
      reasons: [INTAKE_FIRST_MISSING_REASON],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (exc) {
    return {
      ...base,
      first_intake: false,
      usable: false,
      fallback_required: true,
      reasons: [`analysis.intake_facts 不是合法 JSON: ${exc instanceof Error ? exc.message : String(exc)}`],
    };
  }
  const invalid = validateIntakeFacts(parsed);
  if (invalid.length > 0) {
    return {
      ...base,
      first_intake: false,
      usable: false,
      fallback_required: true,
      reasons: [`analysis.intake_facts 字段非法: ${invalid.join("; ")}`],
    };
  }
  const pkg = normalizeIntakeFacts(parsed);
  let verdict: { usable: boolean; reasons: string[] };
  try {
    verdict = verifyIntakePackage(pkg, rootRepo, meta);
  } catch (exc) {
    verdict = { usable: false, reasons: [`核验异常（fail-closed 回退）: ${exc instanceof Error ? exc.message : String(exc)}`] };
  }
  const packageSummary = (p: IntakeFacts) => ({
    tfs_id: p.tfs_id,
    source_revision: p.source_revision,
    candidates: p.candidates.map((c) => ({
      repo_id: c.repo_id,
      repo_path: c.repo_path,
      commit: c.commit,
      scope: c.scope,
    })),
  });
  return {
    ...base,
    ...packageSummary(pkg),
    first_intake: false,
    usable: verdict.usable,
    fallback_required: !verdict.usable,
    reasons: verdict.reasons,
  };
}

/** 只读读取与 basic 校验 registry 配置（缺失/损坏/registry 形状非法 → error）。 */
export function readRegistrySnapshot(path: string): { ok: true; cfg: BaseRegistryConfig; raw: unknown } | { ok: false; message: string } {
  try {
    const cfg = loadConfig<BaseRegistryConfig>(path, { requireRegistry: false });
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (exc) {
      return { ok: false, message: `无法读取配置 ${path}: ${exc instanceof Error ? exc.message : String(exc)}` };
    }
    return { ok: true, cfg, raw };
  } catch (exc) {
    return { ok: false, message: exc instanceof Error ? exc.message : String(exc) };
  }
}

/** 由 registry 原始对象产出紧凑仓清单；registry 缺失/非法返回 error 文本。 */
export function registryRepos(raw: unknown): { ok: true; repos: ReturnType<typeof compactRepoIdentities> } | { ok: false; message: string } {
  try {
    return { ok: true, repos: compactRepoIdentities(raw) };
  } catch (exc) {
    return { ok: false, message: exc instanceof Error ? exc.message : String(exc) };
  }
}

function chooseChangeRef(
  args: PreflightArgs,
  changeKind: ChangeKind,
  tfsId: string | null,
  warnings: string[],
): { ok: true; changeRef: string } | { ok: false; message: string } {
  if (args.changeRef !== null) {
    const ref = args.changeRef.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref) || ref === "." || ref === "..") {
      return { ok: false, message: "--change-ref 必须是稳定 Change ID（不含路径分隔符）" };
    }
    return { ok: true, changeRef: ref };
  }
  if (args.module && tfsId) {
    try {
      return { ok: true, changeRef: suggestChangeRef({ module: args.module, changeKind, tfsId }) };
    } catch (exc) {
      return { ok: false, message: exc instanceof Error ? exc.message : String(exc) };
    }
  }
  const placeholder = `change-${changeKind}-0000`;
  warnings.push(
    args.module
      ? "缺少 tfs-id（参数或 metadata tfs.id）：change_ref 为占位示例，写入前须按 report 规则确定/替换"
      : "未显式传 --change-ref/--module：change_ref 为占位示例，请按确定性命名规则确定",
  );
  return { ok: true, changeRef: placeholder };
}

/** 紧凑 schema 投影：剥离长 description 文本（结构/required/枚举保留），控制 preflight 体积。 */
export function stripSchemaDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSchemaDescriptions);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key === "description" || key === "$schema") continue;
    out[key] = stripSchemaDescriptions(val);
  }
  return out;
}

/** 组装预检输出（纯函数：所有外部读取由调用方注入结果；便于单测输出形状/大小/零写）。 */
export function assemblePreflight(opts: {
  args: PreflightArgs;
  issue: Record<string, unknown>;
  meta: Record<string, unknown>;
  openspecDir: string;
  rootRepo: string;
  registryConfigPath: string | null;
  repos: ReturnType<typeof compactRepoIdentities> | null;
  warnings: string[];
}): Record<string, unknown> {
  const { args, issue, meta, openspecDir, rootRepo, warnings } = opts;
  const inferredKind = meta["analysis.change_kind"];
  const changeKind: ChangeKind = args.changeKind
    ? (args.changeKind as ChangeKind)
    : inferredKind === "corrective" || inferredKind === "intentional"
      ? inferredKind
      : "corrective";
  const metaTfsId = meta["tfs.id"] !== undefined && meta["tfs.id"] !== null && /^\d+$/.test(String(meta["tfs.id"]).trim())
    ? String(meta["tfs.id"]).trim()
    : null;
  const tfsId = args.tfsId ?? metaTfsId;
  const refChoice = chooseChangeRef(args, changeKind, tfsId, warnings);
  if (!refChoice.ok) {
    throw new Error(refChoice.message);
  }
  const changeRef = refChoice.changeRef;
  const schemaName = `${changeKind}-change`;
  const identity = resolveIdentity({
    openspecRoot: args.openspecRoot,
    changeRef,
    tfsId: args.changeRef ? null : tfsId,
    expectSchema: schemaName,
  });
  if (identity.exitCode !== 0) {
    warnings.push(`change identity: ${identity.answer.result} — ${identity.answer.detail ?? "无法解析"}`);
  }
  const artifacts = templateArtifacts(changeKind, changeRef);
  const canonical = templateCanonicalPaths(changeRef);
  const factsPath = canonical.facts_path;
  const commands = {
    analysis_run: "rondo analysis run --issue <issue> --facts <canonical.facts_path> --workspace-id <workspace_id> --openspec-root <root> [--registry-config <file>] [--summary-parent <评论ID>] [--dry-run] [--no-summary]",
    preview_and_summary: "--dry-run 零写入：validate 以 --preview-facts 投影预览（preview:true，无 --out），不发布摘要；--summary-parent 与 --no-summary 互斥；comment-triggered Run 传平台每轮提示的 --parent",
    template: `rondo analysis template --change-kind ${changeKind} --change-ref ${changeRef}${args.module ? ` --module ${args.module}` : ""}${tfsId ? ` --tfs-id ${tfsId}` : ""}`,
  };
  const doc = analysisSchemaDocument() as Record<string, unknown>;
  const factsSchema = doc.facts_schema as { properties?: Record<string, unknown> } | undefined;
  const compactFactsSchema = factsSchema?.properties
    ? {
        ...factsSchema,
        properties: {
          ...factsSchema.properties,
          approval_scope: {
            type: "object",
            description: "审批范围字段详见 approval_scope_schema（顶层同义节）",
          },
        },
      }
    : factsSchema;
  const rawNaming = doc.naming as { rule?: unknown; pattern?: unknown } | undefined;
  const rawGate = stripSchemaDescriptions(doc.gate_facts) as Record<string, unknown> | undefined;
  const schema = {
    facts_schema: stripSchemaDescriptions(compactFactsSchema),
    field_notes: doc.field_notes,
    optional_fields: doc.optional_fields,
    gate_facts: rawGate
      ? { ...rawGate, note: "draft facts 禁止含 gate 段；gate 仅由 analysis run 注入 complete 输入。" }
      : rawGate,
    naming: {
      rule: rawNaming?.rule,
      pattern: rawNaming?.pattern,
      helper: "见 commands.template / rondo analysis template --module <m> --tfs-id <id>",
    },
    soft_tool_budget: doc.soft_tool_budget,
    read_discipline: doc.read_discipline,
    approval_scope_schema: stripSchemaDescriptions(doc.approval_scope_schema),
    tool_output_limit: doc.tool_output_limit,
  };
  const state = compactAnalysisState(meta);
  const tfs = {
    id: meta["tfs.id"] ?? null,
    type: meta["tfs.type"] ?? null,
    changed_at: meta["tfs.changed_at"] ?? null,
  };
  const payload: Record<string, unknown> = {
    result: "PASS",
    read_only: true,
    schema_version: PREFLIGHT_SCHEMA_VERSION,
    tool_version: TOOL_VERSION,
    issue: {
      id: issue.id ?? null,
      identifier: issue.identifier ?? null,
      title: typeof issue.title === "string" ? truncate(issue.title, 120) : null,
      status: issue.status ?? null,
    },
    workspace_id: args.workspaceId,
    tfs,
    state: { metadata: state },
    change: {
      change_ref: changeRef,
      change_kind: changeKind,
      schema: schemaName,
      change_dir: join(openspecDir, "changes", changeRef),
      ...(args.changeRef ? { explicit: true } : {}),
      identity: {
        result: identity.answer.result,
        path: identity.answer.path,
        archived: identity.answer.archived,
        schema: identity.answer.schema,
        ...(identity.answer.detail ? { detail: identity.answer.detail } : {}),
      },
    },
    intake: readIntakeSummary(meta, rootRepo),
    templates: {
      change_kind: changeKind,
      facts: templateFacts(changeKind, changeRef),
      artifacts,
    },
    canonical,
    openspec_commands: templateOpenSpecCommands(changeKind, changeRef),
    openspec_facts: {
      authority: "openspec CLI（本段为一次合并事实；仅缺失/矛盾时按 CLI 原文单次核对，不循环探测 help/status/instructions/list）",
      change_ref: changeRef,
      schema: schemaName,
      change_dir: join(openspecDir, "changes", changeRef),
      existing: identity.answer.result === "ACTIVE_FOUND",
      identity_result: identity.answer.result,
      archived: identity.answer.archived ?? false,
      required_artifacts: Object.keys(artifacts),
      canonical_paths: canonical,
      scaffold_commands: templateOpenSpecCommands(changeKind, changeRef),
      validate_command: `openspec validate ${changeRef} --strict`,
      guidance: [
        "要写文件清单/骨架已在本输出 templates.artifacts 与 required_artifacts；字段以 templates.facts/schema 为准",
        "existing=true（ACTIVE_FOUND）时沿用既有 Change 的 schema/文件名，勿重建；NOT_FOUND 才新建",
        "不再探测 openspec --help/status/instructions/list；校验/新建命令以 scaffold_commands/validate_command 为准",
      ],
    },
    commands,
    schema,
    discipline: [...PREFLIGHT_DISCIPLINE],
    ...(opts.repos ? { repos: opts.repos } : {}),
    warnings,
    root_repo: resolve(rootRepo),
  };
  return payload;
}

function main(argv: string[]): number {
  if (wantsHelp(argv)) {
    process.stdout.write(USAGE);
    return 0;
  }
  const parsed = parsePreflightArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.message}\n${USAGE}`);
    return 64;
  }
  const args = parsed.args;
  if (args.changeKind !== null && !(CHANGE_KINDS as readonly string[]).includes(args.changeKind)) {
    return fail("invalid_change_kind", [`--change-kind 仅支持 ${CHANGE_KINDS.join("|")}`]);
  }
  if (args.tfsId !== null && !/^\d+$/.test(args.tfsId.trim())) {
    return fail("invalid_tfs_id", ["--tfs-id 必须是数字"]);
  }
  if (args.changeRef !== null) {
    const ref = args.changeRef.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref) || ref === "." || ref === "..") {
      return fail("invalid_change_ref", ["--change-ref 必须是稳定 Change ID（不含路径分隔符）"]);
    }
  }

  let cfg: BaseRegistryConfig;
  let rawConfig: unknown;
  let registryConfigPath: string;
  let configSource: "arg" | "discovered" | null = null;
  let skillLayout: Record<string, string> = {};
  {
    const resolved = resolveRepoRegistryConfig(args.registryConfig ?? undefined);
    if (!resolved.ok || !resolved.cfg || !resolved.configPath) {
      const code = resolved.code === "config_missing" ? "config_missing" : "invalid_registry_config";
      const payload: Record<string, unknown> = {
        ...failPayload(code, [resolved.reason ?? "配置不可用"]),
        config_source: resolved.source,
        ...(code === "config_missing"
          ? { hint: "Windows Git Bash 路径先用 cygpath -w 转换，或省略 --registry-config 走自动发现（固定候选 <agent-root>/skills/{engineering,delivery,analysis}/config/repo-registry.json）" }
          : {}),
      };
      if (resolved.configPath) payload.config_path = resolved.configPath;
      if (resolved.configPath) Object.assign(payload, skillLayoutFields(resolved.configPath, "analysis"));
      if (resolved.probes) payload.probes = resolved.probes.slice(0, 8);
      return emit(payload, 2);
    }
    cfg = resolved.cfg;
    rawConfig = resolved.cfg;
    registryConfigPath = resolved.configPath;
    configSource = resolved.source;
    skillLayout = skillLayoutFields(registryConfigPath, "analysis");
    if (cfg.runtime.workspace_id && cfg.runtime.workspace_id !== args.workspaceId) {
      return fail("workspace_mismatch", ["Registry 与 --workspace-id 不一致"]);
    }
    if (args.profile && cfg.runtime.multica_profile && args.profile !== cfg.runtime.multica_profile) {
      return fail("profile_mismatch", ["--profile 与 Registry 环境不一致"]);
    }
  }
  let repos: ReturnType<typeof compactRepoIdentities> | null = null;
  {
    const r = registryRepos(rawConfig);
    if (!r.ok) return fail("invalid_registry_config", [r.message]);
    repos = r.repos;
  }

  let openspecDir: string;
  try {
    openspecDir = resolveOpenspecRootDir(args.openspecRoot);
  } catch (exc) {
    // 与 change resolve-identity 对齐：openspec/ 已存在但尚无 changes/（全新根仓）时
    // 采用该 openspec 目录继续只读预检（identity 将返回 NOT_FOUND），不误判为配置非法。
    const inputResolved = resolve(args.openspecRoot);
    const repoOpenspec = join(inputResolved, "openspec");
    if (existsSync(repoOpenspec) && statSync(repoOpenspec).isDirectory()) {
      openspecDir = repoOpenspec;
    } else if (existsSync(inputResolved) && statSync(inputResolved).isDirectory() &&
               inputResolved.replace(/[\/]+$/, "").endsWith("openspec")) {
      openspecDir = inputResolved;
    } else {
      return fail("invalid_openspec_root", [exc instanceof Error ? exc.message : String(exc)]);
    }
  }

  const warnings: string[] = [];
  let rootRepo = dirname(openspecDir);
  if (args.rootRepo) {
    const candidate = resolve(args.rootRepo);
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        rootRepo = candidate;
      } else {
        warnings.push(`--root-repo 不存在或不是目录（${candidate}）：改用 openspec 推断根仓 ${rootRepo}`);
      }
    } catch (exc) {
      warnings.push(`--root-repo 无法读取（${exc instanceof Error ? exc.message : String(exc)}）：改用 openspec 推断根仓 ${rootRepo}`);
    }
  }

  const runtime: RuntimeConfig = {
    ...(cfg?.runtime ?? {}),
    multica_cli: args.multica ?? cfg?.runtime?.multica_cli ?? "multica",
    workspace_id: args.workspaceId,
    ...(args.profile ?? cfg?.runtime?.multica_profile ? { multica_profile: args.profile ?? cfg?.runtime?.multica_profile } : {}),
  };
  let issue: Record<string, unknown>;
  let meta: Record<string, unknown>;
  try {
    const client = new MulticaClient(runtime);
    const rawIssue = client.getIssue(args.issue) as unknown as Record<string, unknown>;
    issue = rawIssue;
    meta = client.listMetadata(String(rawIssue.id)) as Record<string, unknown>;
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    if (exc instanceof UnknownError) {
      process.stderr.write(`UNKNOWN: ${message}\n`);
    }
    return emit(unknownPayload(message), 3);
  }

  if (hasBotState(meta)) {
    return emit(shadowNoopPayload(args.issue, meta, {
      read_only: true,
      schema_version: PREFLIGHT_SCHEMA_VERSION,
      tool_version: TOOL_VERSION,
      workspace_id: args.workspaceId,
      config_path: registryConfigPath,
      config_source: configSource,
      ...skillLayout,
    }), 0);
  }

  if (meta["analysis.change_kind"] !== undefined &&
      meta["analysis.change_kind"] !== "corrective" &&
      meta["analysis.change_kind"] !== "intentional" &&
      args.changeKind === null) {
    warnings.push(`metadata analysis.change_kind 非法（${String(meta["analysis.change_kind"])}）：按 corrective 生成模板，写前须核实`);
  }

  let payload: Record<string, unknown>;
  try {
    payload = assemblePreflight({
      args,
      issue,
      meta,
      openspecDir,
      rootRepo,
      registryConfigPath,
      repos,
      warnings,
    });
  } catch (exc) {
    return fail("preflight_error", [exc instanceof Error ? exc.message : String(exc)]);
  }
  payload.config_path = registryConfigPath;
  payload.config_source = configSource;
  Object.assign(payload, skillLayout);
  return emit(payload, 0);
}

export function registerAnalysisPreflight(group: Command): void {
  group
    .command("preflight")
    .description("正式分析只读一次性预检：intake 核验/仓清单/Change 身份/完整模板/schema 摘要/命令与纪律")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
