/**
 * dev preflight —— 业务仓工具链只读预检（BE-0）。
 *
 *   rondo dev preflight --config <repo-registry.json> [--issue <KEY>] [--repo <repo_key>]
 *     [--root-repo <path>] [--online-timeout-ms <N>] [--help]
 *
 * 只读探测 Java/Maven 版本、~/.m2/settings.xml 与本地仓库、目标 POM 的 parent / 直接依赖
 * 是否已在本地仓库，给出 offline_ready / needs_online / missing_env / repo_not_checked_out
 * 状态与推荐命令（在线补依赖须有界超时：默认 120000ms，可配置）。不改机器环境、不写 metadata。
 *
 * 退出码：0 预检完成（含 needs_online/missing_env/repo_not_checked_out）/ 2 FAIL（输入配置缺失/非法）
 *         / 3 UNKNOWN（无法读取外部事实）。stdout 只出 JSON；日志走 stderr。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { TOOL_VERSION } from "../../cli/version.js";
import { loadConfig, type BaseRegistryConfig } from "../../clients/config.js";
import { runCommand } from "../../clients/spawn.js";
import {
  absInputPath,
  resolveRuntimePaths,
  rootRepoErrorFields,
} from "../../clients/runtime-paths.js";
import { devHelp, wantsHelp } from "./contract.js";
import { runFrontendPreflight } from "./frontend-preflight.js";

export const PREFLIGHT_SCHEMA_VERSION = "dev-preflight/v1";
export const DEFAULT_ONLINE_TIMEOUT_MS = 120_000;
export const MAX_ONLINE_TIMEOUT_MS = 600_000;

interface PreflightConfig extends BaseRegistryConfig {
  registry?: Record<string, { repo_path?: string; repo_type?: string }>;
}

export type PreflightKind = "backend" | "frontend";

/** 显式 --kind 优先；否则只有 registry.repo_type=frontend 进入前端，root/缺省/其他均保持后端。 */
export function resolvePreflightKind(
  explicit: PreflightKind | null, repoKey: string | null, repoType: string | undefined,
): PreflightKind {
  if (explicit) return explicit;
  return repoKey !== "root" && repoType === "frontend" ? "frontend" : "backend";
}

interface Args {
  config: string;
  issue: string | null;
  repo: string | null;
  rootRepo: string | null;
  onlineTimeoutMs: number;
  kind: PreflightKind | null;
}

export interface PomRequirement {
  kind: "parent" | "dependency";
  groupId: string;
  artifactId: string;
  version: string;
}

export interface MissingArtifact extends PomRequirement {
  expected_pom: string;
}

export interface PreflightStateInput {
  checkoutPresent: boolean;
  pomPresent: boolean;
  javaAvailable: boolean;
  mavenAvailable: boolean;
  localRepoPresent: boolean;
  missingCount: number;
}

export type PreflightStatus = "offline_ready" | "needs_online" | "missing_env" | "repo_not_checked_out";

/** 状态判定纯函数：先看检出，再看工具链/本地仓库，最后看缺失 parent/依赖。 */
export function classifyPreflight(input: PreflightStateInput): PreflightStatus {
  if (!input.checkoutPresent) return "repo_not_checked_out";
  if (!input.pomPresent) return "missing_env";
  if (!input.javaAvailable || !input.mavenAvailable || !input.localRepoPresent) return "missing_env";
  if (input.missingCount > 0) return "needs_online";
  return "offline_ready";
}

/** 推荐命令（不执行）：离线优先；需要在线时明确有界超时提示。 */
export function recommendCommand(status: PreflightStatus, onlineTimeoutMs: number): { command: string | null; note: string } {
  switch (status) {
    case "offline_ready":
      return {
        command: "mvn -o -DskipTests compile",
        note: `离线本地仓库已齐（parent/直接依赖在位）；优先 mvn -o；确需在线时不得超过 ${onlineTimeoutMs}ms 超时。`,
      };
    case "needs_online":
      return {
        command: "mvn -DskipTests compile",
        note: `本地仓库缺 parent/直接依赖；在线命令必须设置 ≤${onlineTimeoutMs}ms 超时，超时立即停止并排查（不得后台悬挂/轮询），补依赖后再跑 mvn -o。`,
      };
    case "repo_not_checked_out":
      return { command: null, note: "目标仓未检出；先在 Run 内 multica repo checkout（见 next_command）后重跑 dev preflight。" };
    case "missing_env":
    default:
      return { command: null, note: "Java/Maven/本地仓库或 pom.xml 缺失；交人工/运维处理环境前置，不由 Agent 临时修机器。" };
  }
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

function tag(block: string, name: string): string | null {
  const m = block.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`));
  return m ? m[1].trim() : null;
}

/** 从 pom.xml 提取 parent 与 <dependencies> 内可静态解析坐标（跳过 ${...} 属性值）。 */
export function parsePomRequirements(pomXml: string): PomRequirement[] {
  const xml = stripXmlComments(pomXml);
  const out: PomRequirement[] = [];
  const parentMatch = xml.match(/<parent>([\s\S]*?)<\/parent>/);
  if (parentMatch) {
    const groupId = tag(parentMatch[1], "groupId");
    const artifactId = tag(parentMatch[1], "artifactId");
    const version = tag(parentMatch[1], "version");
    if (groupId && artifactId && version && !version.includes("${")) {
      out.push({ kind: "parent", groupId, artifactId, version });
    }
  }
  // 直接依赖只取项目级 <dependencies>：先剥离 dependencyManagement（其内仅版本治理，非直接依赖）。
  const directXml = xml.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, "");
  const depsMatch = directXml.match(/<dependencies>([\s\S]*?)<\/dependencies>/);
  if (depsMatch) {
    for (const m of depsMatch[1].matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      const groupId = tag(m[1], "groupId");
      const artifactId = tag(m[1], "artifactId");
      const version = tag(m[1], "version");
      if (!groupId || !artifactId || !version) continue;
      if ([groupId, artifactId, version].some((v) => v.includes("${"))) continue;
      out.push({ kind: "dependency", groupId, artifactId, version });
    }
  }
  return out;
}

/** 本地仓库坐标路径：<repo>/<group path>/<artifact>/<version>/<artifact>-<version>.pom */
export function artifactPomPath(localRepo: string, r: PomRequirement): string {
  return join(localRepo, ...r.groupId.split("."), r.artifactId, r.version, `${r.artifactId}-${r.version}.pom`);
}

export function findMissingArtifacts(requirements: PomRequirement[], localRepo: string): MissingArtifact[] {
  return requirements
    .map((r) => ({ ...r, expected_pom: artifactPomPath(localRepo, r) }))
    .filter((r) => !existsSync(r.expected_pom));
}

/** settings.xml 的 <localRepository> 优先；缺省 ~/.m2/repository。展开 ${user.home}/~ 与相对 home 路径。 */
export function resolveLocalRepository(settingsXml: string | null, home: string): { path: string; fromSettings: boolean } {
  if (settingsXml) {
    const cleaned = stripXmlComments(settingsXml);
    const raw = tag(cleaned, "localRepository");
    if (raw) {
      let p = raw.replace(/\$\{user\.home\}/g, home).replace(/^~(?=$|[\\/])/, home);
      if (!isAbsolute(p)) p = resolve(home, p);
      return { path: resolve(p), fromSettings: true };
    }
  }
  return { path: join(home, ".m2", "repository"), fromSettings: false };
}

export function parseJavaVersion(output: string): string | null {
  const m = output.match(/(?:java|openjdk)\s+version\s+"([^"]+)"/i) ?? output.match(/version\s+"?([0-9][^\s"]*)/i);
  return m ? m[1] : null;
}

export function parseMavenVersion(output: string): string | null {
  const m = output.match(/(?:Apache\s+)?Maven\s+([0-9][^\s(]*)/i);
  return m ? m[1] : null;
}

function probe(cmd: string[], timeoutMs: number): { available: boolean; version: string | null; error?: string; raw?: string } {
  try {
    const r = runCommand(cmd, undefined, { timeoutMs });
    const text = `${r.stdout}\n${r.stderr}`.trim();
    if (r.status !== 0 && !text) return { available: false, version: null, error: `rc=${r.status}` };
    const version = cmd[0] === "java" ? parseJavaVersion(text) : parseMavenVersion(text);
    return { available: r.status === 0 || version !== null, version, ...(r.status !== 0 ? { error: `rc=${r.status}` } : {}) };
  } catch (exc) {
    return { available: false, version: null, error: exc instanceof Error ? exc.message : String(exc) };
  }
}

/** 向上探测 Run 清单，按 basename 匹配 URL（用于未检出时的 next_command；只读）。 */
function manifestRepoUrl(repoBasename: string): string | null {
  let dir = resolve(process.cwd());
  for (;;) {
    const p = join(dir, ".multica", "project", "resources.json");
    if (existsSync(p)) {
      try {
        const m = JSON.parse(readFileSync(p, "utf8")) as { resources?: Array<{ resource_type?: string; resource_ref?: { url?: string } }> };
        const hit = (m.resources ?? []).find((r) => r.resource_type === "github_repo" &&
          typeof r.resource_ref?.url === "string" &&
          r.resource_ref.url.replace(/[?#].*$/, "").replace(/[\\/]+$/, "").replace(/\.git$/i, "").split(/[\\/]/).pop() === repoBasename);
        if (hit?.resource_ref?.url) return hit.resource_ref.url;
      } catch { /* 清单不可解析 → 回落无 URL */ }
      return null;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const USAGE =
  "用法: rondo dev preflight --config <repo-registry.json> [--issue <KEY>] [--repo <repo_key>]\n" +
  "  [--root-repo <path>] [--kind backend|frontend] [--online-timeout-ms <N>] [--help]\n" +
  "只读预检：backend 检查 Java/Maven/settings.xml/本地仓库与 POM；frontend 检查 Node/Corepack/pnpm、lockfile、isolated 与 Store。\n" +
  "退出码 0 预检完成 / 2 输入配置缺失/非法 / 3 UNKNOWN。\n";

function fail(code: string, reasons: string[]): number {
  process.stdout.write(JSON.stringify({
    result: "FAIL", read_only: true, tool_version: TOOL_VERSION,
    schema_version: PREFLIGHT_SCHEMA_VERSION, code, reasons,
  }, null, 2) + "\n");
  return 2;
}

function parseArgs(argv: string[]): Args | number {
  if (wantsHelp(argv)) {
    process.stdout.write(devHelp("dev preflight"));
    return 0;
  }
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i !== -1 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const config = get("--config");
  if (!config) {
    process.stderr.write(USAGE);
    return 64;
  }
  const rawKind = get("--kind");
  if ((argv.includes("--kind") && rawKind === null) || (rawKind !== null && rawKind !== "backend" && rawKind !== "frontend")) {
    process.stderr.write(USAGE);
    return 64;
  }
  const kind = rawKind as PreflightKind | null;
  let onlineTimeoutMs = DEFAULT_ONLINE_TIMEOUT_MS;
  const rawTimeout = get("--online-timeout-ms");
  if (rawTimeout !== null) {
    const n = Number(rawTimeout);
    if (!Number.isInteger(n) || n < 1000 || n > MAX_ONLINE_TIMEOUT_MS) {
      process.stderr.write(USAGE);
      return 64;
    }
    onlineTimeoutMs = n;
  }
  return {
    config,
    issue: get("--issue"),
    repo: get("--repo"),
    rootRepo: get("--root-repo"),
    onlineTimeoutMs,
    kind,
  };
}

function main(argv: string[]): number {
  const parsed = parseArgs(argv);
  if (typeof parsed === "number") return parsed;
  const args = parsed;
  const configAbs = absInputPath(args.config);
  if (!existsSync(configAbs)) return fail("config_missing", [`--config 指定的配置文件不存在: ${configAbs}`]);

  let cfg: PreflightConfig;
  try {
    cfg = loadConfig<PreflightConfig>(configAbs, { requireRegistry: false, requireTfs: false });
  } catch (exc) {
    return fail("config_invalid", [exc instanceof Error ? exc.message : String(exc)]);
  }

  let repoKey: string | null = args.repo;
  let repoPath: string | null = null;
  let repoType: string | undefined;
  if (repoKey) {
    if (repoKey === "root") {
      repoKey = "root";
    } else {
      const entry = cfg.registry?.[repoKey];
      if (!entry?.repo_path) {
        return fail("repo_key_not_in_registry", [
          `repo_key ${repoKey} 不在 ${configAbs} 的 registry 中（或缺少 repo_path；根仓用 --repo root）`,
        ]);
      }
      repoPath = entry.repo_path;
      repoType = entry.repo_type;
    }
  }

  const kind = resolvePreflightKind(args.kind, repoKey, repoType);

  // 根仓路径解析（只读；失败不阻断工具链探测，产出结构化 code/next_command）。
  let rootRepo: string | null = null;
  let rootSource: string | null = null;
  let rootError: Record<string, unknown> | null = null;
  let checkoutPath: string | null = null;
  try {
    const paths = resolveRuntimePaths(cfg, { rootRepoArg: args.rootRepo ?? undefined, need: [] });
    rootRepo = paths.rootRepo;
    rootSource = paths.source;
    checkoutPath = repoKey === "root" || !repoPath ? rootRepo : join(dirname(paths.rootRepo), repoPath);
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    const fields = rootRepoErrorFields(exc);
    rootError = { code: fields.code ?? "root_repo_unresolved", reason: message, ...(fields.next_command ? { next_command: fields.next_command } : {}) };
    if (args.rootRepo) checkoutPath = resolve(args.rootRepo);
  }

  if (kind === "frontend") {
    if (rootError && args.rootRepo && repoPath) checkoutPath = join(dirname(resolve(args.rootRepo)), repoPath);
    return runFrontendPreflight({
      issue: args.issue,
      configPath: configAbs,
      repoKey,
      checkoutPath,
      rootRepo,
      rootSource,
      rootError: rootError ? {
        code: typeof rootError.code === "string" ? rootError.code : "root_repo_unresolved",
        recoverable: typeof rootError.next_command === "string",
      } : null,
    });
  }

  const checkoutPresent = checkoutPath !== null && existsSync(checkoutPath);
  const pomPath = checkoutPath ? join(checkoutPath, "pom.xml") : null;
  const pomPresent = pomPath !== null && existsSync(pomPath) && statSync(pomPath).isFile();

  const java = probe(["java", "-version"], 8000);
  const maven = probe(["mvn", "-version"], 10_000);

  const home = homedir();
  const settingsPath = join(home, ".m2", "settings.xml");
  const settingsExists = existsSync(settingsPath);
  const settingsXml = settingsExists ? readFileSync(settingsPath, "utf8") : null;
  const localRepo = resolveLocalRepository(settingsXml, home);
  const localRepoExists = existsSync(localRepo.path);

  const requirements = pomPresent ? parsePomRequirements(readFileSync(pomPath!, "utf8")) : [];
  const missing = pomPresent && localRepoExists ? findMissingArtifacts(requirements, localRepo.path) : [];

  const hasInvalidRoot = rootError !== null && !existsSync(checkoutPath ?? "");
  let status: PreflightStatus;
  if (!checkoutPresent) {
    status = "repo_not_checked_out";
  } else {
    status = classifyPreflight({
      checkoutPresent,
      pomPresent,
      javaAvailable: java.available,
      mavenAvailable: maven.available,
      localRepoPresent: localRepoExists,
      missingCount: missing.length,
    });
  }
  if (!checkoutPresent && hasInvalidRoot && rootError && !rootError.next_command) {
    // 根仓/清单不可解析本身不是「单纯未检出」：按 UNKNOWN 返回，保留 code/reason 交人工。
    process.stdout.write(JSON.stringify({
      result: "UNKNOWN", read_only: true, tool_version: TOOL_VERSION, schema_version: PREFLIGHT_SCHEMA_VERSION,
      issue: args.issue, repo_key: repoKey, config_path: configAbs,
      code: rootError.code, reason: rootError.reason,
      ...(rootError.next_command ? { next_command: rootError.next_command } : {}),
    }, null, 2) + "\n");
    process.stderr.write(`UNKNOWN: ${String(rootError.reason)}\n`);
    return 3;
  }

  const rec = recommendCommand(status, args.onlineTimeoutMs);
  const missingRepoBasename = repoKey && repoKey !== "root" && repoPath ? repoPath : null;
  let nextCommand: string | null = typeof rootError?.next_command === "string" ? rootError.next_command : null;
  if (!nextCommand && status === "repo_not_checked_out" && missingRepoBasename) {
    const url = manifestRepoUrl(missingRepoBasename);
    nextCommand = url ? `multica repo checkout ${url} --ref <ref>` : null;
  }
  if (!nextCommand && status === "repo_not_checked_out") {
    nextCommand = "multica repo checkout <repo_url> --ref <ref>";
  }

  const missingEnv: string[] = [];
  if (!java.available) missingEnv.push("java");
  if (!maven.available) missingEnv.push("maven");
  if (!localRepoExists) missingEnv.push("local_repository");
  if (checkoutPresent && !pomPresent) missingEnv.push("pom.xml");

  const payload = {
    result: "PASS",
    read_only: true,
    tool_version: TOOL_VERSION,
    schema_version: PREFLIGHT_SCHEMA_VERSION,
    issue: args.issue,
    config_path: configAbs,
    repo_key: repoKey,
    status,
    offline_ready: status === "offline_ready",
    online_timeout_ms: args.onlineTimeoutMs,
    toolchain: {
      java: { available: java.available, version: java.version, ...(java.error ? { error: java.error } : {}) },
      maven: { available: maven.available, version: maven.version, ...(maven.error ? { error: maven.error } : {}) },
      settings_xml: { path: settingsPath, exists: settingsExists },
      local_repository: { path: localRepo.path, exists: localRepoExists, from_settings: localRepo.fromSettings },
    },
    checkout: {
      root_repo: rootRepo,
      root_source: rootSource,
      path: checkoutPath,
      exists: checkoutPresent,
      pom: { path: pomPath, exists: pomPresent },
    },
    ...(rootError ? { root_error: rootError } : {}),
    requirements: {
      parsed: requirements.length,
      parent: requirements.filter((r) => r.kind === "parent"),
      dependencies: requirements.filter((r) => r.kind === "dependency"),
      missing,
    },
    missing_env: missingEnv,
    recommended_command: rec.command,
    recommendation_note: rec.note,
    ...(nextCommand ? { next_command: nextCommand } : {}),
    notes: [
      "本命令只读：不写 metadata、不改机器环境（Java/Maven/settings/本地仓库由运维前置准备）。",
      "解析范围：POM parent 与 <dependencies> 直接依赖；传递依赖/插件由 mvn 自身解析，离线失败仍按 bounded 在线策略处理。",
    ],
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  return 0;
}

/** commander 注册：group=dev。 */
export function registerDevPreflight(group: Command): void {
  group
    .command("preflight")
    .description("业务仓工具链只读预检（backend Java/Maven；frontend Node/Corepack/pnpm/lockfile/isolated/Store）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
