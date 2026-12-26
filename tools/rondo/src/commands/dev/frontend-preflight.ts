/**
 * 前端仓只读预检。文件事实、子进程探测与状态判定分离；不安装、不执行包脚本、不写文件。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, win32, posix } from "node:path";
import { parse, parseAllDocuments } from "yaml";
import { runCommand, type CmdResult, type RunCommandOptions } from "../../clients/spawn.js";
import { TOOL_VERSION } from "../../cli/version.js";

export const FRONTEND_PREFLIGHT_SCHEMA_VERSION = "dev-preflight-frontend/v1";
export const FRONTEND_STATUSES = [
  "ready", "install_required", "needs_online", "missing_env", "repo_not_checked_out",
  "environment_not_ready", "unknown",
] as const;
export type FrontendPreflightStatus = typeof FRONTEND_STATUSES[number];
export type FrontendIssueCode =
  | "node_version_mismatch" | "pnpm_shim_broken" | "pnpm_version_mismatch" | "pnpm_not_prewarmed"
  | "lockfile_missing" | "lockfile_mismatch" | "node_linker_mismatch" | "install_state_unknown"
  | "store_unavailable" | "store_cross_volume" | "ignored_builds_unresolved" | "command_timeout"
  | "node_unavailable" | "corepack_unavailable" | "package_json_missing" | "package_manager_missing"
  | "manifest_unparseable" | "lockfile_unparseable" | "workspace_config_unparseable"
  | "tool_output_unparseable" | "node_engine_unknown" | "root_repo_unresolved";

export const FRONTEND_PROBE_ENV = Object.freeze({
  COREPACK_ENABLE_NETWORK: "0",
  COREPACK_ENABLE_AUTO_PIN: "0",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  NO_UPDATE_NOTIFIER: "1",
  PNPM_DISABLE_SELF_UPDATE_CHECK: "1",
});

type IssueSeverity = "missing" | "environment" | "unknown";
interface Issue { code: FrontendIssueCode; severity: IssueSeverity; summary: string; }
interface Facts { checkoutPresent: boolean; installRequired: boolean; issues: Issue[]; }
interface PackageJson extends Record<string, unknown> { packageManager?: unknown; engines?: unknown; pnpm?: unknown; }
interface Manifest { importer: string; data: PackageJson; }
type Runner = (cmd: string[], cwd?: string, opts?: RunCommandOptions) => CmdResult;
type Stat = typeof statSync;

export interface FrontendPreflightRequest {
  issue: string | null;
  configPath: string;
  repoKey: string | null;
  checkoutPath: string | null;
  rootRepo: string | null;
  rootSource: string | null;
  rootError?: { code: string; recoverable: boolean } | null;
}
export interface FrontendPreflightResult { payload: Record<string, unknown>; exitCode: number; }
interface InspectOptions { runner?: Runner; platform?: NodeJS.Platform; stat?: Stat; }

/** 状态只由已分类事实决定；needs_online 保留在契约枚举中，本版没有安全判据，绝不发射。 */
export function classifyFrontendPreflight(facts: Facts): FrontendPreflightStatus {
  if (!facts.checkoutPresent) return "repo_not_checked_out";
  if (facts.issues.some((i) => i.severity === "unknown")) return "unknown";
  if (facts.issues.some((i) => i.severity === "missing")) return "missing_env";
  if (facts.issues.some((i) => i.severity === "environment")) return "environment_not_ready";
  return facts.installRequired ? "install_required" : "ready";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseVersion(value: string): string | null {
  const text = value.trim();
  const match = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(text);
  return match?.[1] ?? null;
}

function versionParts(value: string): [number, number, number] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null;
}

function compareVersions(left: string, right: string): number | null {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
}

/** 窄解析：仅支持 *、精确版本及空白连接的比较器（含 || 分支）；其他表达式返回 null。 */
export function evaluateNodeEngine(range: string, actual: string): boolean | null {
  const arms = range.trim().split(/\s*\|\|\s*/);
  if (!arms.length || arms.some((arm) => !arm)) return null;
  let unsupported = false;
  const results = arms.map((arm) => {
    if (arm === "*" || arm.toLowerCase() === "x") return true;
    const comparators = arm.trim().match(/(?:<=|>=|<|>|=)?\s*v?\d+(?:\.\d+)?(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/g) ?? [];
    const consumed = comparators.join(" ").replace(/\s+/g, "");
    if (arm.replace(/\s+/g, "") !== consumed) { unsupported = true; return false; }
    return comparators.every((token) => {
      const match = /^(<=|>=|<|>|=)?\s*(.+)$/.exec(token)!;
      const operator = match[1] ?? "=";
      if (!/[0-9]+\.[0-9]+\.[0-9]+/.test(match[2]!) && operator !== ">=" && operator !== "<") {
        unsupported = true;
        return false;
      }
      const cmp = compareVersions(actual, match[2]!);
      if (cmp === null) { unsupported = true; return false; }
      switch (operator) {
        case ">=": return cmp >= 0;
        case "<=": return cmp <= 0;
        case ">": return cmp > 0;
        case "<": return cmp < 0;
        default: return cmp === 0;
      }
    });
  });
  return unsupported ? null : results.some(Boolean);
}

function declaredSpecifiers(pkg: PackageJson): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
    const group = pkg[field];
    if (group === undefined) continue;
    if (!isRecord(group)) return null;
    for (const [name, specifier] of Object.entries(group)) {
      if (typeof specifier !== "string") return null;
      out[name] = specifier;
    }
  }
  return out;
}

/** frozen-lockfile 所需的 importer specifier 真实比较；不使用 mtime。 */
export function lockfileSpecifiersMatch(manifests: Manifest[], importers: unknown): boolean | null {
  if (!isRecord(importers)) return null;
  const lockKeys = Object.keys(importers).sort();
  const manifestKeys = manifests.map((m) => m.importer).sort();
  if (JSON.stringify(lockKeys) !== JSON.stringify(manifestKeys)) return false;
  for (const manifest of manifests) {
    const expected = declaredSpecifiers(manifest.data);
    const locked = importers[manifest.importer];
    if (!expected || !isRecord(locked)) return expected ? false : null;
    const actual: Record<string, string> = {};
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
      const group = locked[field];
      if (group === undefined) continue;
      if (!isRecord(group)) return null;
      for (const [name, entry] of Object.entries(group)) {
        if (!isRecord(entry) || typeof entry.specifier !== "string") return null;
        actual[name] = entry.specifier;
      }
    }
    const names = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const name of names) if (expected[name] !== actual[name]) return false;
  }
  return true;
}

function globRegex(glob: string): RegExp | null {
  if (/^[\\/]|[?{}[\]]/.test(glob) || glob.split("/").includes("..")) return null;
  const escaped = glob.replace(/[.+^$()|\\]/g, "\\$&")
    .replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** 仅读 workspace glob 指向的 package.json；遍历有目录数/深度上限，不进入 node_modules/.git。 */
function workspaceManifests(checkout: string, patterns: string[]): Manifest[] | null {
  const positives = patterns.filter((p) => !p.startsWith("!"));
  const negatives = patterns.filter((p) => p.startsWith("!")).map((p) => globRegex(p.slice(1)));
  if (negatives.some((r) => r === null)) return null;
  const dirs = new Set<string>();
  let visited = 0;
  for (const pattern of positives) {
    const regex = globRegex(pattern);
    if (!regex) return null;
    const segments = pattern.split("/");
    const wildcard = segments.findIndex((s) => s.includes("*"));
    if (wildcard === -1) {
      if (regex.test(pattern)) dirs.add(pattern.replace(/\/$/, ""));
      continue;
    }
    const baseRel = segments.slice(0, wildcard).join("/");
    const base = join(checkout, ...baseRel.split("/").filter(Boolean));
    const recursive = pattern.includes("**");
    const walk = (dir: string, depth: number): void => {
      if (++visited > 512 || depth > 16) return;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".git") continue;
        const abs = join(dir, entry.name);
        const rel = relative(checkout, abs).split("\\").join("/");
        if (regex.test(rel)) dirs.add(rel);
        if (recursive) walk(abs, depth + 1);
      }
    };
    walk(base, 0);
    if (visited > 512) return null;
  }
  const selected = [...dirs].filter((dir) => !negatives.some((r) => r!.test(dir))).sort();
  if (selected.length > 256) return null;
  const out: Manifest[] = [];
  for (const importer of selected) {
    try {
      const data: unknown = JSON.parse(readFileSync(join(checkout, ...importer.split("/"), "package.json"), "utf8"));
      if (!isRecord(data)) return null;
      out.push({ importer, data: data as PackageJson });
    } catch (exc) {
      if ((exc as NodeJS.ErrnoException).code === "ENOENT") continue;
      return null;
    }
  }
  return out;
}

function parsePackageManager(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+sha(?:256|384|512)\.[A-Za-z0-9_-]+)?$/.exec(value)?.[1] ?? null;
}

function probeVersion(
  cmd: string[], runner: Runner, cwd: string, timeoutMs: number,
): { version: string | null; failure: "missing" | "timeout" | "failed" | "unparseable" | "not_prewarmed" | null } {
  try {
    const result = runner(cmd, cwd, { timeoutMs, envOverrides: FRONTEND_PROBE_ENV });
    if (result.status !== 0) {
      const output = `${result.stdout}\n${result.stderr}`;
      const notPrewarmed = cmd[0] === "pnpm" && /download|fetch|network|cache|COREPACK_ENABLE_NETWORK/i.test(output);
      return { version: null, failure: notPrewarmed ? "not_prewarmed" : "failed" };
    }
    const version = parseVersion(result.stdout);
    return { version, failure: version ? null : "unparseable" };
  } catch (exc) {
    return { version: null, failure: /命令超时/.test(String(exc)) ? "timeout" : "missing" };
  }
}

function windowsVolumeRoot(path: string): string | null {
  if (!win32.isAbsolute(path)) return null;
  return win32.parse(win32.normalize(path)).root.toUpperCase();
}

function nearestDevice(path: string, stat: Stat): number | bigint | null {
  let current = posix.resolve(path);
  for (;;) {
    try { return stat(current).dev; } catch (exc) {
      if (!["ENOENT", "ENOTDIR"].includes((exc as NodeJS.ErrnoException).code ?? "")) return null;
    }
    const parent = posix.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Windows 比规范化卷根；POSIX 比两侧最近既有祖先的 stat.dev，不以路径前缀推断。 */
export function sameStoreVolume(
  checkout: string, store: string, platform: NodeJS.Platform = process.platform, stat: Stat = statSync,
): boolean | null {
  if (platform === "win32") {
    const left = windowsVolumeRoot(checkout);
    const right = windowsVolumeRoot(store);
    return left && right ? left === right : null;
  }
  if (!posix.isAbsolute(checkout) || !posix.isAbsolute(store)) return null;
  const left = nearestDevice(checkout, stat);
  const right = nearestDevice(store, stat);
  return left === null || right === null ? null : left === right;
}

function nodeLinkerFromNpmrc(content: string): string | null {
  let value: string | null = null;
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*node-linker\s*=\s*(.*?)\s*$/.exec(line);
    if (match) value = match[1] ?? "";
  }
  return value;
}

function addIssue(issues: Issue[], code: FrontendIssueCode, severity: IssueSeverity, summary: string): void {
  if (!issues.some((i) => i.code === code)) issues.push({ code, severity, summary });
}

function readYaml(path: string): unknown {
  return parse(readFileSync(path, "utf8"));
}

function readYamlDocuments(path: string): Record<string, unknown>[] {
  const documents = parseAllDocuments(readFileSync(path, "utf8"));
  if (documents.length === 0) throw new Error("empty YAML");
  return documents.map((document) => {
    if (document.errors.length > 0) throw document.errors[0];
    const data: unknown = document.toJS();
    if (!isRecord(data)) throw new Error("YAML document is not an object");
    return data;
  });
}

function yamlErrorSummary(exc: unknown): string {
  const pos = (exc as { linePos?: Array<{ line: number; col: number }> }).linePos?.[0];
  return pos ? `pnpm-lock.yaml 无法解析（第 ${pos.line} 行，第 ${pos.col} 列）` : "pnpm-lock.yaml 无法解析";
}

export function inspectFrontendPreflight(
  request: FrontendPreflightRequest, options: InspectOptions = {},
): FrontendPreflightResult {
  const runner = options.runner ?? runCommand;
  const platform = options.platform ?? process.platform;
  const stat = options.stat ?? statSync;
  const issues: Issue[] = [];
  let installRequired = false;
  const checkoutPath = request.checkoutPath ? resolve(request.checkoutPath) : null;
  let checkoutPresent = false;
  if (checkoutPath) {
    try { checkoutPresent = stat(checkoutPath).isDirectory(); } catch { /* 未检出 */ }
  }
  const toolchain: Record<string, unknown> = {
    node: { version: null }, corepack: { version: null }, pnpm: { version: null, expected: null },
  };
  const lockInfo: Record<string, unknown> = { path: checkoutPath ? join(checkoutPath, "pnpm-lock.yaml") : null, importers_checked: 0 };
  const installInfo: Record<string, unknown> = {
    path: checkoutPath ? join(checkoutPath, "node_modules") : null,
    state: checkoutPresent ? "not_checked" : "not_checked_out", node_linker: null,
  };
  const storeInfo: Record<string, unknown> = { path: null, same_volume: null };
  const buildInfo: Record<string, unknown> = { sources: [], state: "not_declared" };

  const finish = (): FrontendPreflightResult => {
    let status = classifyFrontendPreflight({ checkoutPresent, installRequired, issues });
    if (!checkoutPresent && request.rootError && !request.rootError.recoverable) {
      status = "unknown";
      addIssue(issues, "root_repo_unresolved", "unknown", `根仓路径无法确认（${request.rootError.code}）`);
    }
    const payload: Record<string, unknown> = {
      result: status === "unknown" ? "UNKNOWN" : "PASS",
      read_only: true,
      tool_version: TOOL_VERSION,
      schema_version: FRONTEND_PREFLIGHT_SCHEMA_VERSION,
      issue: request.issue,
      config_path: request.configPath,
      repo_key: request.repoKey,
      status,
      checkout: {
        root_repo: request.rootRepo, root_source: request.rootSource,
        path: checkoutPath, exists: checkoutPresent,
      },
      toolchain,
      lockfile: lockInfo,
      install: installInfo,
      store: storeInfo,
      build_scripts: buildInfo,
      errors: issues.map(({ code, summary }) => ({ code, summary: summary.slice(0, 240) })),
      recommended_command: status === "install_required" ? "pnpm install --frozen-lockfile --prefer-offline" : null,
      notes: [
        "本命令只读：不 install/exec/prepare/config set/prune，不扫描 Store，不写文件。",
        "Store 同卷不等于已证明硬链接写权限；链接权限仍属独立维护窗口冒烟。",
        "needs_online 仅保留为契约枚举；本版不从安装缺失或 Store 状态猜测联网需求。",
      ],
    };
    return { payload, exitCode: status === "unknown" ? 3 : 0 };
  };

  if (!checkoutPresent || !checkoutPath) return finish();
  const packagePath = join(checkoutPath, "package.json");
  let rootPackage: PackageJson;
  try {
    const data: unknown = JSON.parse(readFileSync(packagePath, "utf8"));
    if (!isRecord(data)) throw new Error("not an object");
    rootPackage = data as PackageJson;
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code === "ENOENT") {
      addIssue(issues, "package_json_missing", "missing", "checkout 缺少 package.json");
    } else addIssue(issues, "manifest_unparseable", "unknown", "package.json 无法解析");
    return finish();
  }

  const expectedPnpm = parsePackageManager(rootPackage.packageManager);
  (toolchain.pnpm as Record<string, unknown>).expected = expectedPnpm;
  if (rootPackage.packageManager === undefined) {
    addIssue(issues, "package_manager_missing", "missing", "package.json 缺少 packageManager");
  } else if (!expectedPnpm) {
    addIssue(issues, "pnpm_version_mismatch", "environment", "packageManager 不是可识别的 pnpm 钉版声明");
  }

  let locks: Record<string, unknown>[];
  try {
    locks = readYamlDocuments(lockInfo.path as string);
    lockInfo.documents_checked = locks.length;
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code === "ENOENT") {
      addIssue(issues, "lockfile_missing", "missing", "checkout 缺少 pnpm-lock.yaml");
    } else addIssue(issues, "lockfile_unparseable", "unknown", yamlErrorSummary(exc));
    return finish();
  }

  let workspace: Record<string, unknown> = {};
  const workspacePath = join(checkoutPath, "pnpm-workspace.yaml");
  try { workspace = (readYaml(workspacePath) ?? {}) as Record<string, unknown>; }
  catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "ENOENT") {
      addIssue(issues, "workspace_config_unparseable", "unknown", "pnpm-workspace.yaml 无法解析");
      return finish();
    }
  }
  if (!isRecord(workspace)) {
    addIssue(issues, "workspace_config_unparseable", "unknown", "pnpm-workspace.yaml 顶层不是映射");
    return finish();
  }

  const manifests: Manifest[] = [{ importer: ".", data: rootPackage }];
  if (workspace.packages !== undefined) {
    if (!Array.isArray(workspace.packages) || workspace.packages.some((p) => typeof p !== "string" || !p)) {
      addIssue(issues, "workspace_config_unparseable", "unknown", "workspace packages 声明不可解析");
      return finish();
    }
    const nested = workspaceManifests(checkoutPath, workspace.packages as string[]);
    if (!nested) {
      addIssue(issues, "workspace_config_unparseable", "unknown", "workspace packages 超出窄解析能力或读取上限");
      return finish();
    }
    manifests.push(...nested.filter((m) => m.importer !== "."));
  }
  const lockMatches = locks.map((lock, index) => ({
    document: index + 1,
    match: lockfileSpecifiersMatch(manifests, lock.importers),
  }));
  lockInfo.importers_checked = manifests.length;
  const matched = lockMatches.filter(item => item.match === true);
  if (matched.length === 1) {
    lockInfo.selected_document = matched[0]!.document;
  } else if (matched.length > 1) {
    addIssue(issues, "lockfile_unparseable", "unknown", "多个 lockfile document 匹配项目依赖，无法唯一选择");
    return finish();
  } else if (lockMatches.some(item => item.match === null)) {
    addIssue(issues, "lockfile_unparseable", "unknown", "lockfile importer 结构无法确认");
    return finish();
  } else {
    addIssue(issues, "lockfile_mismatch", "environment", "package 依赖 specifier 与 lockfile importer 不一致");
  }

  const buildSources = buildInfo.sources as string[];
  let allowBuilds: Record<string, unknown> | null = null;
  if (workspace.allowBuilds !== undefined) {
    buildSources.push("pnpm-workspace.yaml#allowBuilds");
    if (!isRecord(workspace.allowBuilds)) {
      addIssue(issues, "ignored_builds_unresolved", "environment", "allowBuilds 不是逐包布尔映射");
    } else {
      allowBuilds = workspace.allowBuilds;
      if (Object.values(allowBuilds).some((value) => typeof value !== "boolean")) {
        addIssue(issues, "ignored_builds_unresolved", "environment", "allowBuilds 存在占位或非布尔值");
      }
    }
  }
  const pnpmConfig = rootPackage.pnpm;
  if (pnpmConfig !== undefined && !isRecord(pnpmConfig)) {
    addIssue(issues, "manifest_unparseable", "unknown", "package.json pnpm 配置无法解析");
  } else if (isRecord(pnpmConfig) && pnpmConfig.onlyBuiltDependencies !== undefined) {
    buildSources.push("package.json#pnpm.onlyBuiltDependencies");
    const only = pnpmConfig.onlyBuiltDependencies;
    if (!Array.isArray(only) || only.some((name) => typeof name !== "string")) {
      addIssue(issues, "ignored_builds_unresolved", "environment", "onlyBuiltDependencies 声明不可解析");
    } else if (allowBuilds && only.some((name) => allowBuilds[name] === false)) {
      addIssue(issues, "ignored_builds_unresolved", "environment", "allowBuilds 与 onlyBuiltDependencies 对同一包明确冲突");
    }
  }
  buildInfo.state = issues.some((i) => i.code === "ignored_builds_unresolved")
    ? "unresolved" : buildSources.length ? "declared" : "not_declared";

  try {
    const linker = nodeLinkerFromNpmrc(readFileSync(join(checkoutPath, ".npmrc"), "utf8"));
    if (linker !== null) {
      installInfo.node_linker = linker === "isolated" ? "isolated" : linker === "hoisted" ? "hoisted" : "other";
      if (linker !== "isolated") addIssue(issues, "node_linker_mismatch", "environment", ".npmrc node-linker 不是 isolated");
    }
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "ENOENT") {
      addIssue(issues, "install_state_unknown", "unknown", ".npmrc node-linker 无法读取");
    }
  }

  const node = probeVersion(["node", "--version"], runner, checkoutPath, 8000);
  const corepack = probeVersion(["corepack", "--version"], runner, checkoutPath, 8000);
  const pnpm = probeVersion(["pnpm", "--version"], runner, checkoutPath, 12_000);
  (toolchain.node as Record<string, unknown>).version = node.version;
  (toolchain.corepack as Record<string, unknown>).version = corepack.version;
  (toolchain.pnpm as Record<string, unknown>).version = pnpm.version;
  for (const [name, probe] of Object.entries({ node, corepack, pnpm })) {
    if (probe.failure === "timeout") addIssue(issues, "command_timeout", "unknown", `${name} --version 探测超时`);
    if (probe.failure === "unparseable") addIssue(issues, "tool_output_unparseable", "unknown", `${name} --version 输出不可解析`);
  }
  if (node.failure === "missing" || node.failure === "failed") {
    addIssue(issues, "node_unavailable", "missing", "node 不可执行");
  }
  if (corepack.failure === "missing" || corepack.failure === "failed") {
    addIssue(issues, "corepack_unavailable", "missing", "corepack 不可执行");
  }
  if (pnpm.failure === "missing") addIssue(issues, "pnpm_shim_broken", "missing", "pnpm shim 不可执行");
  if (pnpm.failure === "failed") addIssue(issues, "pnpm_shim_broken", "environment", "pnpm shim 执行失败");
  if (pnpm.failure === "not_prewarmed") {
    addIssue(issues, "pnpm_not_prewarmed", "environment", "目标 pnpm 无法在禁网条件下解析，可能未预热");
  }
  if (pnpm.version && expectedPnpm && pnpm.version !== expectedPnpm) {
    addIssue(issues, "pnpm_version_mismatch", "environment", "实际 pnpm 版本与 packageManager 不一致");
  }
  if (node.version) {
    if (expectedPnpm?.startsWith("12.") && (compareVersions(node.version, "18.12.0") ?? -1) < 0) {
      addIssue(issues, "node_version_mismatch", "environment", "Node 低于 pnpm 12 所需的 18.12.0");
    }
    const engines = rootPackage.engines;
    if (engines !== undefined && !isRecord(engines)) {
      addIssue(issues, "node_engine_unknown", "unknown", "engines 配置无法解析");
    } else if (isRecord(engines) && engines.node !== undefined) {
      const compatible = typeof engines.node === "string" ? evaluateNodeEngine(engines.node, node.version) : null;
      if (compatible === false) addIssue(issues, "node_version_mismatch", "environment", "Node 不满足 engines.node");
      if (compatible === null) addIssue(issues, "node_engine_unknown", "unknown", "engines.node 超出可靠窄解析范围");
    }
  }

  if (pnpm.version) {
    try {
      const result = runner(["pnpm", "store", "path"], checkoutPath, { timeoutMs: 12_000, envOverrides: FRONTEND_PROBE_ENV });
      const storePath = result.status === 0 ? result.stdout.trim() : "";
      const absolute = platform === "win32" ? win32.isAbsolute(storePath) : posix.isAbsolute(storePath);
      if (result.status !== 0) addIssue(issues, "store_unavailable", "environment", "pnpm store path 执行失败");
      else if (!storePath || !absolute || /[\r\n]/.test(storePath)) {
        addIssue(issues, "store_unavailable", "unknown", "pnpm store path 输出不可确认");
      } else {
        storeInfo.path = storePath;
        const same = sameStoreVolume(checkoutPath, storePath, platform, stat);
        storeInfo.same_volume = same;
        if (same === false) addIssue(issues, "store_cross_volume", "environment", "checkout 与 pnpm Store 不同卷/文件系统");
        if (same === null) addIssue(issues, "store_unavailable", "unknown", "checkout 与 Store 同卷事实无法确认");
      }
    } catch (exc) {
      addIssue(issues, /命令超时/.test(String(exc)) ? "command_timeout" : "store_unavailable",
        /命令超时/.test(String(exc)) ? "unknown" : "environment", "pnpm store path 探测失败或超时");
    }
  }

  const modulesPath = join(checkoutPath, "node_modules", ".modules.yaml");
  let modulesPresent = false;
  try { modulesPresent = stat(join(checkoutPath, "node_modules")).isDirectory(); } catch { /* 冷 worktree */ }
  if (!modulesPresent) {
    installRequired = true;
    installInfo.state = "absent";
  } else {
    try {
      const modules: unknown = readYaml(modulesPath);
      if (!isRecord(modules) || typeof modules.nodeLinker !== "string") throw new Error("invalid modules");
      installInfo.node_linker = modules.nodeLinker === "isolated" ? "isolated" : modules.nodeLinker === "hoisted" ? "hoisted" : "other";
      if (modules.nodeLinker !== "isolated") {
        addIssue(issues, "node_linker_mismatch", "environment", ".modules.yaml 显示安装布局不是 isolated");
      }
      if (!Array.isArray(modules.pendingBuilds)) throw new Error("invalid pendingBuilds");
      if (modules.pendingBuilds.length > 0) {
        addIssue(issues, "ignored_builds_unresolved", "environment", "安装状态存在 pendingBuilds");
      }
      if (modules.packageManager !== rootPackage.packageManager) {
        installRequired = true;
        installInfo.state = "package_manager_changed";
      } else installInfo.state = "present";
    } catch (exc) {
      if ((exc as NodeJS.ErrnoException).code === "ENOENT") {
        addIssue(issues, "install_state_unknown", "unknown", "node_modules 存在但缺少 .modules.yaml");
      } else addIssue(issues, "install_state_unknown", "unknown", ".modules.yaml 无法解析或关键字段缺失");
      installInfo.state = "unknown";
    }
  }
  return finish();
}

export function runFrontendPreflight(request: FrontendPreflightRequest): number {
  const { payload, exitCode } = inspectFrontendPreflight(request);
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  if (exitCode === 3) process.stderr.write("UNKNOWN: 前端预检关键外部事实无法确认；详见 stdout errors。\n");
  return exitCode;
}
