import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

export const USAGE_FIELDS = ["input", "cache_read", "cache_write", "output"] as const;
type UsageField = typeof USAGE_FIELDS[number];
export type Reconciliation = "PASS" | "MISMATCH" | "UNAVAILABLE" | "INVALID" | "UNKNOWN";

export interface UsageTokens {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
}

interface PlatformUsage extends UsageTokens {
  provider: string;
  model: string;
}

export interface UsageRunInput {
  id: string;
  workspace_id: string | null;
  issue_id: string | null;
  root_issue_id: string | null;
  agent_id: string | null;
  runtime_id: string | null;
  session_id: string | null;
  usage: PlatformUsage[] | null;
  invalid: boolean;
}

export interface SystemSectionProjection {
  name: string;
  char_count: number;
  sha256: string;
}

export interface SessionVisiblePosition {
  preceding_message_count: number;
  preceding_assistant_message_count: number;
  preceding_tool_result_count: number;
  preceding_visible_char_count: number;
  preceding_tool_result_char_count: number;
}

export interface ModelCallUsage {
  schema_version: "model-call-usage/v1";
  run_id: string;
  call_index: number;
  message_ref_sha256: string;
  timestamp?: string;
  provider: string;
  model: string;
  usage: UsageTokens;
  zero_usage: boolean;
  session_visible_position: SessionVisiblePosition;
  parse_warnings: string[];
}

export interface UsageGroup {
  platform_provider: string | null;
  session_provider: string | null;
  model: string;
  platform_usage: UsageTokens;
  projected_usage: UsageTokens;
  delta: UsageTokens;
}

export interface ModelRunUsage {
  schema_version: "model-run-usage/v1";
  workspace_id: string | null;
  run_id: string;
  issue_id: string | null;
  root_issue_id: string | null;
  agent_id: string | null;
  runtime_id: string | null;
  session_file_sha256: string | null;
  system_sections: SystemSectionProjection[];
  call_count: number;
  zero_usage_call_count: number;
  parse_warning_count: number;
  session_visible_totals: {
    message_count: number;
    assistant_message_count: number;
    tool_result_count: number;
    tool_result_char_count: number;
  };
  usage_groups: UsageGroup[];
  reconciliation: Reconciliation;
  coverage_warnings: string[];
  calls?: ModelCallUsage[];
}

export interface UsageReconciliationBatch {
  schema_version: "usage-reconciliation/v1";
  result: Reconciliation;
  run_count: number;
  call_count: number;
  zero_usage_call_count: number;
  runs: ModelRunUsage[];
}

export interface SessionMapInput {
  entries: Map<string, string | null>;
  duplicateRunIds: Set<string>;
}

export class UsageInputError extends Error {
  readonly result: "INVALID" | "UNAVAILABLE";
  readonly reason: string;

  constructor(result: "INVALID" | "UNAVAILABLE", reason: string) {
    super(reason);
    this.result = result;
    this.reason = reason;
  }
}

interface SessionProjection {
  fileSha256: string;
  sections: SystemSectionProjection[];
  calls: ModelCallUsage[];
  warnings: string[];
  invalid: boolean;
  excludedControlUsageCount: number;
  totals: ModelRunUsage["session_visible_totals"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function zeroUsage(): UsageTokens {
  return { input: 0, cache_read: 0, cache_write: 0, output: 0 };
}

function addUsage(target: UsageTokens, value: UsageTokens): void {
  for (const field of USAGE_FIELDS) target[field] += value[field];
}

function subtractUsage(left: UsageTokens, right: UsageTokens): UsageTokens {
  return {
    input: left.input - right.input,
    cache_read: left.cache_read - right.cache_read,
    cache_write: left.cache_write - right.cache_write,
    output: left.output - right.output,
  };
}

function sameUsage(left: UsageTokens, right: UsageTokens): boolean {
  return USAGE_FIELDS.every(field => left[field] === right[field]);
}

function usageIsZero(value: UsageTokens): boolean {
  return USAGE_FIELDS.every(field => value[field] === 0);
}

function tokenNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sessionUsage(value: unknown): UsageTokens | null {
  if (!isRecord(value)) return null;
  const input = tokenNumber(value.input);
  const cacheRead = tokenNumber(value.cacheRead);
  const cacheWrite = tokenNumber(value.cacheWrite);
  const output = tokenNumber(value.output);
  if (input === null || cacheRead === null || cacheWrite === null || output === null) return null;
  return { input, cache_read: cacheRead, cache_write: cacheWrite, output };
}

function platformUsage(value: unknown): UsageTokens | null {
  if (!isRecord(value)) return null;
  const input = tokenNumber(value.input_tokens);
  const cacheRead = tokenNumber(value.cache_read_tokens);
  const cacheWrite = tokenNumber(value.cache_write_tokens);
  const output = tokenNumber(value.output_tokens);
  if (input === null || cacheRead === null || cacheWrite === null || output === null) return null;
  return { input, cache_read: cacheRead, cache_write: cacheWrite, output };
}

function contentChars(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + contentChars(item), 0);
  if (isRecord(value)) return Object.entries(value).reduce<number>(
    (sum, [key, item]) => sum + (key === "type" ? 0 : contentChars(item)), 0);
  return 0;
}

function timestamp(row: Record<string, unknown>, message: Record<string, unknown>): string | undefined {
  if (typeof row.timestamp === "string") return row.timestamp;
  if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
    return new Date(message.timestamp).toISOString();
  }
  return undefined;
}

function systemSections(message: Record<string, unknown>): SystemSectionProjection[] {
  if (isRecord(message.sections)) {
    return Object.entries(message.sections)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([name, value]) => ({ name, char_count: value.length, sha256: sha256(value) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  if (typeof message.content === "string") {
    return [{ name: "content", char_count: message.content.length, sha256: sha256(message.content) }];
  }
  return [];
}

/** Stream one existing pi-session JSONL. Control-record usage is deliberately not a model call. */
export async function projectPiSession(sessionPath: string, runId: string): Promise<SessionProjection> {
  const input = createReadStream(sessionPath, { encoding: "utf8" });
  const fileHash = createHash("sha256");
  input.on("data", chunk => fileHash.update(chunk));
  const lines = createInterface({ input, crlfDelay: Infinity });
  const calls: ModelCallUsage[] = [];
  const warnings: string[] = [];
  const totals: ModelRunUsage["session_visible_totals"] = {
    message_count: 0,
    assistant_message_count: 0,
    tool_result_count: 0,
    tool_result_char_count: 0,
  };
  let invalid = false;
  let lineNumber = 0;
  let precedingVisibleChars = 0;
  let sections: SystemSectionProjection[] = [];
  let excludedControlUsageCount = 0;

  for await (const line of lines) {
    lineNumber++;
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      warnings.push(`jsonl_parse_error@${lineNumber}`);
      invalid = true;
      continue;
    }
    if (!isRecord(raw)) {
      warnings.push(`jsonl_record_invalid@${lineNumber}`);
      invalid = true;
      continue;
    }
    if (raw.type !== "message") {
      if (raw.usage !== undefined) excludedControlUsageCount++;
      continue;
    }
    if (!isRecord(raw.message)) {
      warnings.push(`message_invalid@${lineNumber}`);
      invalid = true;
      continue;
    }
    const message = raw.message;
    const role = message.role;
    totals.message_count++;
    const chars = contentChars(message.content);
    precedingVisibleChars += chars;
    if (role === "toolResult") {
      totals.tool_result_count++;
      totals.tool_result_char_count += chars;
    }
    if (role === "system") {
      const nextSections = systemSections(message);
      if (sections.length > 0 && JSON.stringify(sections) !== JSON.stringify(nextSections)) {
        warnings.push(`conflicting_system_sections@${lineNumber}`);
        invalid = true;
      } else if (nextSections.length > 0) {
        sections = nextSections;
      }
    }
    if (role !== "assistant") continue;
    totals.assistant_message_count++;
    const callIndex = totals.assistant_message_count;
    const usage = sessionUsage(message.usage);
    if (!usage) {
      warnings.push(`${message.usage === undefined ? "assistant_usage_missing" : "assistant_usage_invalid"}@${lineNumber}`);
      invalid = true;
      continue;
    }
    const call: ModelCallUsage = {
      schema_version: "model-call-usage/v1",
      run_id: runId,
      call_index: callIndex,
      message_ref_sha256: sha256(optionalString(raw.id) ?? line),
      provider: optionalString(message.provider) ?? "unknown",
      model: optionalString(message.model) ?? "unknown",
      usage,
      zero_usage: usageIsZero(usage),
      session_visible_position: {
        preceding_message_count: totals.message_count - 1,
        preceding_assistant_message_count: totals.assistant_message_count - 1,
        preceding_tool_result_count: totals.tool_result_count,
        preceding_visible_char_count: precedingVisibleChars - chars,
        preceding_tool_result_char_count: totals.tool_result_char_count,
      },
      parse_warnings: [],
    };
    const at = timestamp(raw, message);
    if (at) call.timestamp = at;
    if (call.provider === "unknown") warnings.push(`assistant_provider_missing@${lineNumber}`);
    if (call.model === "unknown") warnings.push(`assistant_model_missing@${lineNumber}`);
    calls.push(call);
  }

  return {
    fileSha256: fileHash.digest("hex"),
    sections,
    calls,
    warnings,
    invalid,
    excludedControlUsageCount,
    totals,
  };
}

/** Keep only the offline meter's input whitelist; never retain result.output or attribution. */
export function parseRunExport(value: unknown): UsageRunInput[] {
  const records = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.runs)
      ? value.runs
      : isRecord(value) && Array.isArray(value.items)
        ? value.items
        : null;
  if (!records) throw new UsageInputError("INVALID", "runs_export_invalid");
  return records.map(record => {
    const raw = isRecord(record) ? record : {};
    const result = isRecord(raw.result) ? raw.result : {};
    let usage: PlatformUsage[] | null = null;
    let invalid = !isRecord(record) || !optionalString(raw.id);
    if (Array.isArray(raw.usage)) {
      usage = raw.usage.map(item => {
        const tokens = platformUsage(item);
        const source = isRecord(item) ? item : {};
        if (!tokens) invalid = true;
        return {
          provider: optionalString(source.provider) ?? "unknown",
          model: optionalString(source.model) ?? "unknown",
          ...(tokens ?? zeroUsage()),
        };
      });
    } else {
      invalid = true;
    }
    return {
      id: optionalString(raw.id) ?? "",
      workspace_id: optionalString(raw.workspace_id),
      issue_id: optionalString(raw.issue_id),
      root_issue_id: optionalString(raw.root_issue_id),
      agent_id: optionalString(raw.agent_id),
      runtime_id: optionalString(raw.runtime_id),
      session_id: optionalString(result.session_id),
      usage,
      invalid,
    };
  });
}

export function parseSessionMap(value: unknown): SessionMapInput {
  const entries = new Map<string, string | null>();
  const duplicateRunIds = new Set<string>();
  const add = (runId: unknown, sessionPath: unknown): void => {
    const id = optionalString(runId) ?? "";
    if (entries.has(id)) duplicateRunIds.add(id);
    entries.set(id, optionalString(sessionPath));
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      add(isRecord(item) ? item.run_id : null, isRecord(item) ? item.session_file : null);
    }
  } else if (isRecord(value)) {
    for (const [runId, sessionPath] of Object.entries(value)) add(runId, sessionPath);
  } else {
    throw new UsageInputError("INVALID", "session_map_invalid");
  }
  return { entries, duplicateRunIds };
}

function baseSummary(run: UsageRunInput): ModelRunUsage {
  return {
    schema_version: "model-run-usage/v1",
    workspace_id: run.workspace_id,
    run_id: run.id,
    issue_id: run.issue_id,
    root_issue_id: run.root_issue_id,
    agent_id: run.agent_id,
    runtime_id: run.runtime_id,
    session_file_sha256: null,
    system_sections: [],
    call_count: 0,
    zero_usage_call_count: 0,
    parse_warning_count: 0,
    session_visible_totals: {
      message_count: 0,
      assistant_message_count: 0,
      tool_result_count: 0,
      tool_result_char_count: 0,
    },
    usage_groups: [],
    reconciliation: "INVALID",
    coverage_warnings: [],
  };
}

function aggregatePlatform(records: PlatformUsage[] | null): Map<string, { provider: string; model: string; usage: UsageTokens }> {
  const groups = new Map<string, { provider: string; model: string; usage: UsageTokens }>();
  for (const record of records ?? []) {
    const key = JSON.stringify([record.model, record.provider]);
    const group = groups.get(key) ?? { provider: record.provider, model: record.model, usage: zeroUsage() };
    addUsage(group.usage, record);
    groups.set(key, group);
  }
  return groups;
}

function aggregateSession(calls: ModelCallUsage[]): Map<string, { provider: string; model: string; usage: UsageTokens }> {
  const groups = new Map<string, { provider: string; model: string; usage: UsageTokens }>();
  for (const call of calls) {
    const key = JSON.stringify([call.model, call.provider]);
    const group = groups.get(key) ?? { provider: call.provider, model: call.model, usage: zeroUsage() };
    addUsage(group.usage, call.usage);
    groups.set(key, group);
  }
  return groups;
}

function usageGroup(
  model: string,
  platform: { provider: string; usage: UsageTokens } | null,
  session: { provider: string; usage: UsageTokens } | null,
): UsageGroup {
  const platformTokens = platform?.usage ?? zeroUsage();
  const sessionTokens = session?.usage ?? zeroUsage();
  return {
    platform_provider: platform?.provider ?? null,
    session_provider: session?.provider ?? null,
    model,
    platform_usage: platformTokens,
    projected_usage: sessionTokens,
    delta: subtractUsage(sessionTokens, platformTokens),
  };
}

function reconcileGroups(run: UsageRunInput, calls: ModelCallUsage[]): {
  groups: UsageGroup[];
  mismatch: boolean;
  ambiguous: boolean;
  warnings: string[];
} {
  const platform = aggregatePlatform(run.usage);
  const session = aggregateSession(calls);
  const models = [...new Set([...platform.values(), ...session.values()].map(group => group.model))].sort();
  const groups: UsageGroup[] = [];
  const warnings: string[] = [];
  let mismatch = false;
  let ambiguous = false;

  for (const model of models) {
    const p = [...platform.values()].filter(group => group.model === model);
    const s = [...session.values()].filter(group => group.model === model);
    if (p.length === 1 && s.length === 1) {
      groups.push(usageGroup(model, p[0], s[0]));
      if (!sameUsage(p[0].usage, s[0].usage)) mismatch = true;
      if (p[0].provider !== s[0].provider) warnings.push("provider_values_differ");
      continue;
    }
    const remainingP = new Map(p.map(group => [group.provider, group]));
    const remainingS = new Map(s.map(group => [group.provider, group]));
    for (const provider of [...remainingP.keys()].filter(key => remainingS.has(key)).sort()) {
      const left = remainingP.get(provider)!;
      const right = remainingS.get(provider)!;
      groups.push(usageGroup(model, left, right));
      if (!sameUsage(left.usage, right.usage)) mismatch = true;
      remainingP.delete(provider);
      remainingS.delete(provider);
    }
    const hasAmbiguousRemainder = remainingP.size > 0 && remainingS.size > 0;
    if (hasAmbiguousRemainder) ambiguous = true;
    for (const left of remainingP.values()) {
      groups.push(usageGroup(model, left, null));
      if (!hasAmbiguousRemainder && !usageIsZero(left.usage)) mismatch = true;
    }
    for (const right of remainingS.values()) {
      groups.push(usageGroup(model, null, right));
      if (!hasAmbiguousRemainder && !usageIsZero(right.usage)) mismatch = true;
    }
    if (remainingP.size > 0 || remainingS.size > 0) warnings.push("provider_groups_unpaired");
  }
  groups.sort((a, b) => a.model.localeCompare(b.model)
    || (a.platform_provider ?? "").localeCompare(b.platform_provider ?? "")
    || (a.session_provider ?? "").localeCompare(b.session_provider ?? ""));
  return { groups, mismatch, ambiguous, warnings };
}

function uniqueWarnings(values: string[]): string[] {
  return [...new Set(values)].sort();
}

async function reconcileOne(
  run: UsageRunInput,
  mappedPath: string | null | undefined,
  shared: boolean,
  duplicate: boolean,
  includeCalls: boolean,
): Promise<ModelRunUsage> {
  const summary = baseSummary(run);
  const warnings: string[] = [];
  if (run.invalid) warnings.push("run_record_invalid");
  if (duplicate) warnings.push("duplicate_run_or_mapping");
  if (!run.session_id) warnings.push("run_session_reference_missing");
  if (mappedPath === undefined || mappedPath === null || mappedPath === "") warnings.push("session_mapping_missing");
  if (run.usage === null || run.usage.length === 0) warnings.push("platform_usage_missing");
  if (mappedPath && run.session_id && resolve(mappedPath) !== resolve(run.session_id)) {
    warnings.push("session_mapping_mismatch");
  }
  if (shared) warnings.push("shared_session_boundary_unknown");

  const unavailable = !run.usage || run.usage.length === 0
    ? "UNAVAILABLE"
    : mappedPath === undefined
      ? "UNAVAILABLE"
      : null;
  if (warnings.length > 0) {
    summary.reconciliation = shared && !duplicate ? "UNKNOWN" : unavailable ?? "INVALID";
    summary.coverage_warnings = uniqueWarnings(warnings);
    summary.usage_groups = reconcileGroups(run, []).groups;
    return summary;
  }

  let projection: SessionProjection;
  if (!mappedPath) throw new Error("session mapping narrowed by validation");
  try {
    projection = await projectPiSession(mappedPath, run.id);
  } catch {
    summary.reconciliation = "UNAVAILABLE";
    summary.coverage_warnings = ["session_file_unavailable"];
    summary.usage_groups = reconcileGroups(run, []).groups;
    return summary;
  }

  summary.session_file_sha256 = projection.fileSha256;
  summary.system_sections = projection.sections;
  summary.call_count = projection.calls.length;
  summary.zero_usage_call_count = projection.calls.filter(call => call.zero_usage).length;
  summary.parse_warning_count = projection.warnings.length;
  summary.session_visible_totals = projection.totals;
  if (includeCalls) summary.calls = projection.calls;
  warnings.push(...projection.warnings);
  if (projection.excludedControlUsageCount > 0) warnings.push("control_usage_excluded");
  if (projection.calls.some(call => call.provider === "unknown")) warnings.push("session_provider_missing");
  if (projection.calls.some(call => call.model === "unknown")) warnings.push("session_model_missing");
  if ((run.usage ?? []).some(item => item.provider === "unknown")) warnings.push("platform_provider_missing");
  if ((run.usage ?? []).some(item => item.model === "unknown")) warnings.push("platform_model_missing");

  const compared = reconcileGroups(run, projection.calls);
  summary.usage_groups = compared.groups;
  warnings.push(...compared.warnings);
  summary.coverage_warnings = uniqueWarnings(warnings);
  summary.reconciliation = projection.invalid || run.invalid
    ? "INVALID"
    : compared.mismatch
      ? "MISMATCH"
      : compared.ambiguous
        ? "UNKNOWN"
        : "PASS";
  return summary;
}

export async function reconcileRuns(
  inputRuns: UsageRunInput[],
  sessionMap: SessionMapInput,
  options: { runId?: string; includeCalls?: boolean } = {},
): Promise<UsageReconciliationBatch> {
  const duplicateRunIds = new Set<string>();
  const seenRunIds = new Set<string>();
  const sessionReferences = new Map<string, number>();
  for (const run of inputRuns) {
    if (seenRunIds.has(run.id)) duplicateRunIds.add(run.id);
    seenRunIds.add(run.id);
    if (run.session_id) {
      const key = resolve(run.session_id);
      sessionReferences.set(key, (sessionReferences.get(key) ?? 0) + 1);
    }
  }
  for (const [runId, sessionPath] of sessionMap.entries) {
    if (sessionPath && inputRuns.some(run => run.id === runId)) {
      const key = resolve(sessionPath);
      // The map is an explicit boundary assertion; duplicate paths across Run IDs are ambiguous.
      const count = [...sessionMap.entries].filter(([, other]) => other && resolve(other) === key).length;
      if (count > 1) sessionReferences.set(key, Math.max(sessionReferences.get(key) ?? 0, count));
    }
  }
  for (const runId of sessionMap.duplicateRunIds) duplicateRunIds.add(runId);

  const selected = inputRuns.filter(run => !options.runId || run.id === options.runId);
  if (options.runId && selected.length === 0) throw new UsageInputError("INVALID", "run_id_not_found");
  const emitted = new Set<string>();
  const runs: ModelRunUsage[] = [];
  for (const run of selected) {
    if (emitted.has(run.id)) continue;
    emitted.add(run.id);
    const mappedPath = sessionMap.entries.get(run.id);
    const referenceCount = run.session_id ? sessionReferences.get(resolve(run.session_id)) ?? 0 : 0;
    const mappedCount = mappedPath ? sessionReferences.get(resolve(mappedPath)) ?? 0 : 0;
    const shared = referenceCount > 1 || mappedCount > 1;
    const duplicate = duplicateRunIds.has(run.id);
    runs.push(await reconcileOne(run, mappedPath, shared, duplicate, options.includeCalls ?? false));
  }
  runs.sort((a, b) => a.run_id.localeCompare(b.run_id));

  const result: Reconciliation = runs.some(run => run.reconciliation === "INVALID")
    ? "INVALID"
    : runs.some(run => run.reconciliation === "MISMATCH")
      ? "MISMATCH"
      : runs.some(run => run.reconciliation === "UNKNOWN")
        ? "UNKNOWN"
        : runs.some(run => run.reconciliation === "UNAVAILABLE")
          ? "UNAVAILABLE"
          : runs.length > 0 ? "PASS" : "INVALID";
  return {
    schema_version: "usage-reconciliation/v1",
    result,
    run_count: runs.length,
    call_count: runs.reduce((sum, run) => sum + run.call_count, 0),
    zero_usage_call_count: runs.reduce((sum, run) => sum + run.zero_usage_call_count, 0),
    runs,
  };
}

async function readJson(path: string, kind: "runs" | "session_map"): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageInputError("UNAVAILABLE", `${kind}_file_unavailable`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageInputError("INVALID", `${kind}_json_invalid`);
  }
}

export async function reconcileUsageFiles(options: {
  runsPath: string;
  sessionMapPath: string;
  runId?: string;
  includeCalls?: boolean;
}): Promise<UsageReconciliationBatch> {
  const [runsValue, mapValue] = await Promise.all([
    readJson(options.runsPath, "runs"),
    readJson(options.sessionMapPath, "session_map"),
  ]);
  return reconcileRuns(parseRunExport(runsValue), parseSessionMap(mapValue), {
    runId: options.runId,
    includeCalls: options.includeCalls,
  });
}
