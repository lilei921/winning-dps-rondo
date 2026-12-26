/**
 * workspace provision — 平台对象供给自动化（archive/docs-2026-10-26/workspace-provisioning-plan.md §2（历史溯源））。
 *
 * （rondo 收编：实现位置为 @winning/skill-flow 包内 commands/workspace/provision.ts，
 * 原 projects/multica/scripts/provision-workspace.ts 在迁移窗口期保持有效。）
 *
 * 职责：按 _shared/provisioning.json manifest + 仓内资产（agents/、squads/、workspace-skills/）
 *   在目标工作区 reconcile manifest 显式受管的平台对象（Skill/Agent/Squad/Project/Autopilot），
 *   并把解析到的对象 ID 原子写入 workspaces/<name>.json overlay（脚本是 overlay 唯一写入者）。
 *   manifest.workflow.statuses 存在时另做 Workflow 自定义状态 reconcile（只增不删不改序，
 *   需 multica ≥0.8.0；本段失败不阻断前段成果落盘，归并 exit 3，见 workflow-reconcile.ts）。
 *   内容同步（Skill 文件 upsert/reconcile）归 sync-workspace，本命令不管。
 *
 * agent env 收敛（3.5 段，方案：docs/plans/agent级环境变量供给方案.md）：
 *   manifest agent.env 声明键 → 引用（"shared" | "secret:<名>"，永不含值），值在仓外
 *   secret store（~/.multica/secrets/agent-env.json）；统一走 agent env set（replace 整图，
 *   未声明键以 "****" 保留，声明过又删掉的键收敛删除——"声明过"状态由 overlay.agent_env_keys
 *   键名清单承载），值经 --custom-env-stdin 传递不进 argv；报告只出键名。需 multica ≥0.10.0；
 *   仅当 overlay "agent_env": true 时生效（bot 工作区手工加一次；个人工作区默认跳过，
 *   防共享 PAT 串身份）；manifest 无 env 声明 = 零变化；本段失败归并 exit 3（env_unknown）
 *   不阻断前段成果落盘。
 *
 * 两层仓登记 reconcile（方案：docs/plans/provision仓登记双层收敛方案.md，v1.2）：
 *   6.6 项目资源（github_repo 挂载）与 6.7 工作区仓清单（daemon 白名单 + .repos 缓存数据源）
 *   以 repo-context.yaml 为事实源做 add-only 收敛（TS 原生解析，clients/repo-context.ts）；
 *   local_directory / stray / ref 漂移只列明不摘不改（破坏性操作留 tools/migration 两脚本）；
 *   两段失败同样归并 exit 3 不阻断前段。读先行结构即能力闸门：服务端不支持 resource/repo
 *   子命令时首次 list 即失败归并 UNKNOWN，不会发生部分写入。
 *
 * 同步模型（§1）：语义层收敛（仓内=权威、单向覆盖、幂等可重入）+ 执行层回读式 diff
 *   （list/get 回读平台实际状态参与比对；created/updated/unchanged/unmanaged_remote 四分类；
 *   对象级多出不删只列明）。禁记忆式 diff：无任何本地同步状态。
 *
 * 用法：
 *   rondo workspace provision --workspace <name> [--slug <slug>]
 *                                  [--create-workspace [--display-name <n>]]
 *                                  [--runtime-id <uuid>] [--profile <name>] [--dry-run] [--skip-workflow]
 *                                  [--repo-context <path>] [--fallback-ref <ref>] [--prune-repos] [--skip-resources]
 *   --workspace        overlay 名（workspace-skills/_shared/workspaces/<name>.json）
 *   --slug             工作区 slug，经 workspace list 解析 workspace_id；缺省用 overlay 已有的 workspace_id
 *   --create-workspace 工作区不存在时先创建（需要 --slug）
 *   --runtime-id       agent create 用 runtime；缺省时 runtime list 唯一则自动取，多个/零个 → exit 3
 *   --profile          multica 配置 profile（云端/97 等多环境；追加到全部 multica 调用，缺省走 CLI 默认 profile）
 *   --dry-run          只回读比对出预演清单，零创建零更新零写盘
 *   --skip-workflow    显式跳过 workflow 能力检查与状态供给，兼容不支持 workflow 的服务端
 *   --repo-context     显式指定 repo-context.yaml 文件（多团队规格根自治，如 BI monorepo）；缺省读本仓
 *   --fallback-ref     业务仓无 target_branch/overlay 时的 ref 回落；缺省 dev
 *   --prune-repos      6.7 同步摘除 stray 仓（缺省只列明不摘）；摘除记录进 pruned_repos 即回滚依据
 *   --skip-resources   显式跳过 6.6/6.7 两层仓登记 reconcile（未迁移环境逃生门）
 *
 * 退出码：0 PASS / 3 UNKNOWN（缺资产/缺 runtime/命令失败；此时已获得的 ID 仍落盘，重跑断点续建）/ 64 用法错误。
 * stdout 只出 JSON；日志走 stderr。
 *
 * 运行环境：Node ≥ 23.6 直跑（22.6+ 需 --experimental-strip-types）；只用可擦除类型注解；零 npm 依赖。
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { runCommand, runJson, runJsonStdin } from "../../clients/spawn.js";
import { resolveMulticaRoot } from "../../clients/repo-root.js";
import { bindEnvironment, multicaPrefix, type MulticaEnvironment } from "../../clients/multica-environment.js";
import { BUILTIN_STATUS_KEYS } from "../../clients/required-statuses.js";
import {
  desiredResourceRepos,
  desiredWorkspaceRepoUrls,
  loadRepoContext,
  validateDeliveryOverlay,
} from "../../clients/repo-context.js";
import { reconcileWorkflowStatuses, readWorkflowSteps, workflowCliSupported, type ManifestWorkflow } from "./workflow-reconcile.js";
import { planSquadMemberChanges, validateSquadMembers, type SquadMemberCurrent, type SquadMemberSpec } from "./squad-members.js";
import {
  agentEnvCliSupported,
  reconcileAgentEnv,
} from "./agent-env-reconcile.js";
import {
  loadAgentEnvStore,
  resolveAgentEnv,
  validateAgentEnvSpec,
} from "../../clients/agent-env.js";
import {
  planResourceChanges,
  planWorkspaceRepoChanges,
  type ProjectResourceCurrent,
  type ResourceRefDrift,
} from "./resources-reconcile.js";
import { resolveRoleForRun, type Role } from "./role-template.js";
import { filterAutopilotsByRole, validateAutopilotRoles } from "./autopilot-roles.js";

// 根定位见 clients/repo-root.ts（npm pack 全局安装后不能按包内位置回推）。
// 模块级可变绑定由 main() 开头的 initRoots() 填充，helper 函数引用。
let REPO_ROOT = "";
let MONOREPO_ROOT = "";
let SHARED = "";
let SKILLS_ROOT = "";
let AGENTS_ROOT = "";
let SQUAD_INSTRUCTIONS = "";
function initRoots(): void {
  const r = resolveMulticaRoot();
  REPO_ROOT = r.multicaRoot;
  MONOREPO_ROOT = r.monorepoRoot;
  SHARED = join(REPO_ROOT, "workspace-skills", "_shared");
  SKILLS_ROOT = join(REPO_ROOT, "workspace-skills");
  AGENTS_ROOT = join(REPO_ROOT, "agents");
  SQUAD_INSTRUCTIONS = join(REPO_ROOT, "squads", "delivery-squad", "squad-instructions.md");
}

interface ManifestAgent {
  dir: string;
  name: string;
  visibility?: string;
  skills?: string[];
  /**
   * agent 级环境变量声明（agent级环境变量供给方案 D1）：键 → 引用（"shared" | "secret:<名>"），
   * 永不含值；值在仓外 secret store（~/.multica/secrets/agent-env.json）。缺段 = 零变化。
   */
  env?: Record<string, string>;
}
interface ManifestAutopilot {
  title: string;
  agent: string;
  mode: string;
  prompt_file: string;
  /** 声明后仅命中角色的工作区生成（缺省 = 全角色）；人工作区不生成 bot 专属自动化。 */
  roles?: Role[];
}
interface Manifest {
  managed_skills: string[];
  agents: ManifestAgent[];
  squad: { name: string; leader: string; members: SquadMemberSpec[] };
  project: { title: string };
  autopilots: ManifestAutopilot[];
  /** 自定义 workflow 状态供给（workspace-workflow-status-provisioning-plan M1）；缺段则整段跳过，向后兼容。 */
  workflow?: ManifestWorkflow;
}

interface Overlay extends MulticaEnvironment {
  workspace_id?: string;
  delivery_squad_id?: string;
  project?: string;
  skills?: Record<string, string>;
  /** agent env 收敛总开关（agent级环境变量供给方案 v1.2）：仅 true 时 §3.5 生效——
   *  开关钉死"哪些工作区吃 agent env"（bot 工作区手工加一次），个人工作区即使
   *  manifest 有 env 段也跳过，防止共享 PAT 被注进人类工作区（@me 语义换人）。 */
  agent_env?: boolean;
  /** agent env 收敛落账：agent 名 → 上轮成功收敛的声明键名清单（只存键名；承载"声明过又删掉=收敛删除"语义，方案 D3）。 */
  agent_env_keys?: Record<string, string[]>;
  [k: string]: unknown;
}

function log(msg: string): void { process.stderr.write(msg + "\n"); }

function readJson(path: string, what: string): any {
  if (!existsSync(path)) throw new UnknownError(`${what} 不存在: ${path}`);
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (exc) { throw new UnknownError(`${what} 不是合法 JSON (${path}): ${exc}`); }
}

/** 读文本资产：去 BOM、CRLF→LF（平台存储与比对统一为 LF） */
function readText(path: string, what: string): string {
  if (!existsSync(path)) throw new UnknownError(`${what} 不存在: ${path}`);
  return readFileSync(path, "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");}

/** 文本一致性比对：忽略行尾空白差异（平台回读可能无尾换行） */
function sameText(a: string, b: string): boolean {
  return a.replace(/\s+$/g, "") === b.replace(/\s+$/g, "");
}

// --- 仓内事实源 ---

/** 受管 Skill 清单：只供给 manifest 显式登记的 Skill，保留仓内其他独立资产。 */
function listManagedSkills(managedSkills: string[]): string[] {
  const seen = new Set<string>();
  for (const skill of managedSkills) {
    if (typeof skill !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(skill)) {
      throw new UnknownError(`managed_skills 含非法 Skill 名: ${skill}`);
    }
    if (seen.has(skill)) throw new UnknownError(`managed_skills 重复登记 Skill: ${skill}`);
    if (!existsSync(join(SKILLS_ROOT, skill, "SKILL.md"))) {
      throw new UnknownError(`受管 Skill ${skill} 缺 SKILL.md`);
    }
    seen.add(skill);
  }
  return [...seen].sort();
}

/** 从 SKILL.md frontmatter 解析 description（YAML 子集：单行值） */
function skillDescription(skill: string): string {
  const md = readText(join(SKILLS_ROOT, skill, "SKILL.md"), `Skill ${skill} 的 SKILL.md`);
  const m = md.match(/^---\n([\s\S]*?)\n---/);
  if (!m) throw new UnknownError(`Skill ${skill} 的 SKILL.md 缺 frontmatter`);
  const d = m[1].match(/^description:\s*(.+)$/m);
  if (!d) throw new UnknownError(`Skill ${skill} 的 SKILL.md frontmatter 缺 description`);
  return d[1].trim();
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { out[key] = next; i++; }
      else out[key] = true;
    }
  }
  return out;
}

// --- reconcile 累积器 ---
const created: string[] = [];
const updated: string[] = [];
const unchanged: string[] = [];
const unmanaged: string[] = [];

function main(rawArgs: string[]): number {
  const args = parseArgs(rawArgs);
  if (typeof args.workspace !== "string" || !args.workspace) {
    process.stderr.write(
      "用法: rondo workspace provision --workspace <name> [--slug <slug>] [--create-workspace [--display-name <n>]] [--runtime-id <uuid>] [--profile <name>] [--role bot|human] [--dry-run] [--skip-workflow] [--repo-context <path>] [--fallback-ref <ref>] [--prune-repos] [--skip-resources]\n",
    );
    return 64;
  }
  const dryRun = args["dry-run"] === true;
  const skipWorkflow = args["skip-workflow"] === true;
  const skipResources = args["skip-resources"] === true;
  const pruneRepos = args["prune-repos"] === true;
  const fallbackRef = typeof args["fallback-ref"] === "string" && args["fallback-ref"] ? args["fallback-ref"] : "dev";
  const repoContextOverride = typeof args["repo-context"] === "string" && args["repo-context"] ? args["repo-context"] : undefined;
  // --profile：multica 配置 profile（云端/97 等多环境，自带 server_url+token）；缺省走 CLI 默认 profile
  let SRV: string[] = [];
  let MC: string[] = [];
  // 根目录解析与 overlay 读取放进 try：UnknownError 统一走契约输出（exit 3 + stdout JSON）
  let overlayPath = "";
  let overlay: Overlay = {};
  let allowOverlayWrite = false;

  // 失败时也要把已获得的 ID 落盘（断点续建），所以 overlay 写入封装成函数，catch 里复用
  const writeOverlay = (): boolean => {
    if (dryRun || !allowOverlayWrite || !overlay.workspace_id) return false;
    const out: Overlay = { ...overlay };
    const tmp = `${overlayPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n");
    renameSync(tmp, overlayPath);
    log(`overlay 已写入: ${overlayPath}`);
    return true;
  };

  try {
    initRoots();
    overlayPath = join(SHARED, "workspaces", `${args.workspace}.json`);
    overlay = existsSync(overlayPath) ? readJson(overlayPath, `工作区 overlay ${args.workspace}`) : {};
    // 角色断言（角色模板方案 §9）：provision 不写 role，但拒绝“配置事实与声明不一致”的运行。
    const cliRole = args.role === undefined ? undefined : typeof args.role === "string" ? args.role : "";
    const runRole: Role | undefined = resolveRoleForRun(overlay as Record<string, unknown>, cliRole, `工作区 ${args.workspace}`);
    const manifest = readJson(join(SHARED, "provisioning.json"), "provisioning manifest") as Manifest;
    // 仅对本次调用关闭 workflow，不改共享 manifest，也不把接口错误自动判作旧版本。
    const workflow = skipWorkflow ? undefined : manifest.workflow;
    if (skipWorkflow) log("已显式跳过 workflow 检查与状态供给；依赖自定义状态的流程仍需服务端支持。");

    // --- manifest 静态校验（防呆：显式受管 Skill 与引用资产必须存在） ---
    if (!Array.isArray(manifest.managed_skills) || manifest.managed_skills.length === 0) {
      throw new UnknownError("manifest 缺少非空 managed_skills 清单");
    }
    const repoSkills = listManagedSkills(manifest.managed_skills);
    const problems: string[] = [];
    for (const a of manifest.agents) {
      const dir = join(AGENTS_ROOT, a.dir);
      if (!existsSync(join(dir, "instructions.md"))) problems.push(`agent ${a.dir} 缺 instructions.md`);
      if (!existsSync(join(dir, "description.md"))) problems.push(`agent ${a.dir} 缺 description.md`);
      for (const s of a.skills ?? []) if (!repoSkills.includes(s)) problems.push(`agent ${a.dir} 绑定的 Skill ${s} 不在 managed_skills 受管清单`);
      problems.push(...validateAgentEnvSpec(a.dir, a.env));
    }
    for (const ap of manifest.autopilots) {
      if (!existsSync(join(REPO_ROOT, ap.prompt_file))) problems.push(`autopilot ${ap.title} 的 prompt_file 不存在: ${ap.prompt_file}`);
      if (!manifest.agents.some((a) => a.name === ap.agent)) problems.push(`autopilot ${ap.title} 引用的 agent ${ap.agent} 不在 manifest`);
    }
    problems.push(...validateAutopilotRoles(manifest.autopilots));
    if (!manifest.agents.some((a) => a.name === manifest.squad.leader)) problems.push(`squad leader ${manifest.squad.leader} 不在 manifest.agents`);
    problems.push(...validateSquadMembers(manifest.squad.members, new Set(manifest.agents.map(a => a.name))));
    if (!existsSync(SQUAD_INSTRUCTIONS)) problems.push(`squad instructions 不存在: ${SQUAD_INSTRUCTIONS}`);
    // workflow.statuses 静态校验（自定义状态供给；name+category 成对出现才具备新建参数）
    if (workflow !== undefined) {
      const wfs = workflow?.statuses;
      if (!Array.isArray(wfs) || wfs.length === 0) {
        problems.push("workflow.statuses 必须是非空数组（无供给需求时整段省略 workflow）");
      } else {
        const builtins = new Set<string>(BUILTIN_STATUS_KEYS);
        const seenKeys = new Set<string>();
        for (const s of wfs) {
          if (!s || typeof s.key !== "string" || !/^[a-z0-9][a-z0-9_]*$/.test(s.key)) {
            problems.push(`workflow.statuses 含非法 key: ${JSON.stringify(s)}`);
            continue;
          }
          if (seenKeys.has(s.key)) problems.push(`workflow.statuses 重复登记: ${s.key}`);
          seenKeys.add(s.key);
          if (builtins.has(s.key)) problems.push(`workflow.statuses ${s.key} 是 multica 内建状态键，无需声明`);
          if ((s.name ? 1 : 0) !== (s.category ? 1 : 0)) {
            problems.push(`workflow.statuses ${s.key}: name 与 category 必须成对出现（新建状态的创建参数）`);
          }
        }
      }
    }
    if (problems.length > 0) throw new UnknownError(`manifest 校验失败:\n  - ${problems.join("\n  - ")}`);

    // 在任何平台写入前绑定环境并检查 workflow CLI 能力。
    const env = bindEnvironment(overlay, args.profile, prefix => {
      const cp = runCommand([...prefix, "config", "show"]);
      if (cp.status !== 0) throw new UnknownError("multica config show 失败");
      return process.env.MULTICA_SERVER_URL || /^server_url:\s*(\S+)$/m.exec(cp.stdout)?.[1] || "";
    });
    Object.assign(overlay, env);
    MC = multicaPrefix({ multica_cli: "multica", ...env });
    SRV = MC.slice(1);
    if (workflow?.statuses?.length && !workflowCliSupported(runCommand([...MC, "--version"]).stdout).supported) {
      throw new UnknownError("workflow 供给需要 multica CLI ≥0.8.0；尚未修改平台对象");
    }
    // agent env 能力门（方案 D5）：overlay 开了 agent_env 开关且 manifest 有 env 声明才检查；
    // 老 CLI 明确报错而非半吊子供给
    const envAgents = manifest.agents.filter((a) => a.env && Object.keys(a.env).length > 0);
    const envManaged = overlay.agent_env === true && envAgents.length > 0;
    if (envManaged) {
      const v = agentEnvCliSupported(runCommand([...MC, "--version"]).stdout);
      if (!v.supported) {
        throw new UnknownError(`agent env 供给需要 multica CLI ≥0.10.0（当前 ${v.version ?? "无法解析"}）；尚未修改平台对象`);
      }
    }

    // --- 0. workspace 解析 ---
    let wsId: string | undefined;
    if (typeof args.slug === "string" && args.slug) {
      const wsList = runJson([...MC, "workspace", "list", "--output", "json"], "workspace list", undefined, { transient: true }) as Array<Record<string, any>>;
      let ws = wsList.find((w) => w.slug === args.slug);
      if (!ws && args["create-workspace"] === true) {
        if (overlay.workspace_id) {
          throw new UnknownError("overlay 已绑定工作区，不能用不存在的 slug 创建另一工作区；请核对 slug 或使用独立 overlay");
        }
        const displayName = typeof args["display-name"] === "string" ? args["display-name"] : args.slug;
        if (dryRun) {
          // 工作区尚不存在，后续回读没有有效 ID；只输出计划，明确待创建后检查的项目。
          process.stdout.write(JSON.stringify({
            result: "PASS", workspace: args.workspace, mode: "dry-run",
            created: [`workspace/${args.slug}`, ...repoSkills.map(s => `skill/${s}`),
              ...manifest.agents.map(a => `agent/${a.name}`), `squad/${manifest.squad.name}`,
              `project/${manifest.project.title}`, ...manifest.autopilots.map(a => `autopilot/${a.title}`)],
            updated: [], unchanged: [], unmanaged_remote: [], overlay_written: false, next: null,
            workflow_skipped: skipWorkflow,
            deferred_checks: ["runtime", ...(workflow?.statuses?.length ? ["workflow"] : [])],
          }, null, 2) + "\n");
          return 0;
        } else {
          const cp = runJson([...MC, "workspace", "create", "--name", displayName, "--slug", args.slug, "--output", "json"], "workspace create") as any;
          created.push(`workspace/${args.slug}`);
          ws = { id: cp.id ?? cp.workspace?.id };
          if (!ws.id || typeof ws.id !== "string") throw new UnknownError("workspace create 输出缺 id");
          // 新建已发生平台写入，先保存恢复身份；后续 runtime/API 检查失败仍可原地重跑。
          overlay.workspace_id = ws.id;
          overlay.provisioning_required = repoSkills;
          allowOverlayWrite = true;
          writeOverlay();
        }
      }
      if (!ws) throw new UnknownError(`工作区 slug=${args.slug} 不存在（--create-workspace 可自动创建）`);
      wsId = ws?.id;
      if (wsId && overlay.workspace_id && overlay.workspace_id !== wsId) {
        throw new UnknownError(`overlay 的 workspace_id (${overlay.workspace_id}) 与 slug 解析结果 (${wsId}) 不一致——防呆中止，请人工核对`);
      }
    } else if (overlay.workspace_id) {
      wsId = overlay.workspace_id;
    } else {
      throw new UnknownError("缺少 --slug（且 overlay 无 workspace_id）——无法定位目标工作区");
    }
    if (wsId) overlay.workspace_id = wsId;
    if (!wsId || typeof wsId !== "string") throw new UnknownError("无法解析有效的 workspace_id");
    const WS = ["--workspace-id", wsId];

    // 已有工作区在供给对象前校验服务端 API，避免旧服务端导致部分供给。
    if (workflow?.statuses?.length && wsId) {
      try {
        readWorkflowSteps(runJson([...MC, "workflow", "get", workflow.ref ?? "default", ...WS, "--output", "json"], "workflow 前置检查"));
      } catch (error) {
        throw new UnknownError(`workflow 服务端前置检查失败，未开始对象供给: ${String(error)}`);
      }
    }

    // --- 1. runtime 校验 ---
    const runtimes = runJson([...MC, "runtime", "list", ...WS, "--output", "json"], "runtime list", undefined, { transient: true }) as Array<Record<string, any>>;
    let runtimeId: string;
    if (typeof args["runtime-id"] === "string" && args["runtime-id"]) {
      if (!runtimes.some((r) => r.id === args["runtime-id"])) throw new UnknownError(`--runtime-id ${args["runtime-id"]} 不在目标工作区 runtime 清单`);
      runtimeId = args["runtime-id"];
    } else if (runtimes.length === 1) {
      runtimeId = runtimes[0].id;
    } else if (runtimes.length === 0) {
      throw new UnknownError("目标工作区无可用 runtime（runtime 是 workspace 级对象；先在目标工作区启动 daemon 注册 runtime）");
    } else {
      throw new UnknownError(`目标工作区有 ${runtimes.length} 个 runtime，需 --runtime-id 显式指定: ${runtimes.map((r) => `${r.id}(${r.device_info ?? "?"})`).join(", ")}`);
    }
    log(`runtime: ${runtimeId}`);
    allowOverlayWrite = true;
    // 只有整轮对象、绑定与工作流均成功后才解除同步门禁；失败时保留恢复标志。
    overlay.provisioning_required = repoSkills;

    // --- 2. Skill reconcile ---
    const remoteSkills = runJson([...MC, "skill", "list", ...WS, "--output", "json"], "skill list", undefined, { transient: true }) as Array<Record<string, any>>;
    const skillByName = new Map(remoteSkills.map((s) => [s.name, s]));
    const skillIds: Record<string, string> = {};
    for (const skill of repoSkills) {
      const hit = skillByName.get(skill);
      if (hit) {
        skillIds[skill] = hit.id;
        unchanged.push(`skill/${skill}`);
      } else if (dryRun) {
        created.push(`skill/${skill}`);
      } else {
        const cp = runJson(
          [...MC, "skill", "create", ...WS, "--name", skill, "--description", skillDescription(skill),
            "--content-file", join(SKILLS_ROOT, skill, "SKILL.md"), "--output", "json"],
          `skill create ${skill}`,
        ) as any;
        const id = cp.id ?? cp.skill?.id;
        if (!id) throw new UnknownError(`skill create ${skill} 输出缺 id`);
        skillIds[skill] = id;
        created.push(`skill/${skill}`);
      }
    }
    for (const rs of remoteSkills) if (!repoSkills.includes(rs.name)) unmanaged.push(`skill/${rs.name}`);
    overlay.skills = skillIds;

    // --- 3. Agent reconcile（含 skills 绑定收敛） ---
    const remoteAgents = runJson([...MC, "agent", "list", ...WS, "--output", "json"], "agent list", undefined, { transient: true }) as Array<Record<string, any>>;
    const agentByName = new Map(remoteAgents.map((a) => [a.name, a]));
    const agentIds: Record<string, string> = {};
    for (const a of manifest.agents) {
      const instr = readText(join(AGENTS_ROOT, a.dir, "instructions.md"), `agent ${a.dir} instructions`);
      const desc = readText(join(AGENTS_ROOT, a.dir, "description.md"), `agent ${a.dir} description`).trim();
      const wantVisibility = a.visibility ?? "workspace";
      const wantSkills = [...(a.skills ?? [])].sort();
      const hit = agentByName.get(a.name);
      if (!hit) {
        if (dryRun) {
          created.push(`agent/${a.name}`);
        } else {
          const cp = runJson(
            [...MC, "agent", "create", ...WS, "--name", a.name, "--runtime-id", runtimeId,
              "--description", desc, "--instructions", instr, "--visibility", wantVisibility, "--output", "json"],
            `agent create ${a.name}`,
          ) as any;
          const id = cp.id ?? cp.agent?.id;
          if (!id) throw new UnknownError(`agent create ${a.name} 输出缺 id`);
          agentIds[a.name] = id;
          created.push(`agent/${a.name}`);
          if (wantSkills.length > 0) {
            runJson([...MC, "agent", "skills", "set", ...WS, id, "--skill-ids", wantSkills.map((s) => skillIds[s]).join(","), "--output", "json"], `agent skills set ${a.name}`);
          }
        }
        continue;
      }
      agentIds[a.name] = hit.id;
      const drift: string[] = [];
      if (!sameText(hit.instructions ?? "", instr)) drift.push("instructions");
      if ((hit.description ?? "") !== desc) drift.push("description");
      if (hit.visibility !== wantVisibility) drift.push("visibility");
      if (drift.length > 0) {
        if (dryRun) {
          updated.push(`agent/${a.name} (${drift.join(",")})`);
        } else {
          const cmd = [...MC, "agent", "update", ...WS, hit.id, "--output", "json"];
          if (drift.includes("instructions")) cmd.push("--instructions", instr);
          if (drift.includes("description")) cmd.push("--description", desc);
          if (drift.includes("visibility")) cmd.push("--visibility", wantVisibility);
          runJson(cmd, `agent update ${a.name}`);
          updated.push(`agent/${a.name} (${drift.join(",")})`);
        }
      }
      const hasSkills = ((hit.skills ?? []) as Array<Record<string, any>>).map((s) => s.name).sort();
      if (JSON.stringify(hasSkills) !== JSON.stringify(wantSkills)) {
        if (dryRun) {
          updated.push(`agent/${a.name} (skills: [${hasSkills}] → [${wantSkills}])`);
        } else {
          runJson([...MC, "agent", "skills", "set", ...WS, hit.id, "--skill-ids", wantSkills.map((s) => skillIds[s]).join(","), "--output", "json"], `agent skills set ${a.name}`);
          updated.push(`agent/${a.name} (skills)`);
        }
      }
      if (drift.length === 0 && JSON.stringify(hasSkills) === JSON.stringify(wantSkills)) unchanged.push(`agent/${a.name}`);
    }
    const manifestAgentNames = new Set(manifest.agents.map((a) => a.name));
    for (const ra of remoteAgents) if (!manifestAgentNames.has(ra.name)) unmanaged.push(`agent/${ra.name}`);

    // --- 3.5 Agent env reconcile（agent级环境变量供给方案：D2 统一 env set / D3 **** 保留 /
    //     D5 能力门已前置；overlay "agent_env": true 才生效——个人工作区默认跳过，防共享 PAT 串身份） ---
    // 键在仓内（manifest env 段引用），值在仓外 secret store；报告只出键名永不出值。
    // 本段失败归并 exit 3（env_unknown），不阻断前段成果落盘——同 6.5 workflow 段先例。
    let envUnknown: string | null = null;
    const envDeferred: string[] = [];
    if (!envManaged && envAgents.length > 0) {
      log(`manifest 有 ${envAgents.length} 个 agent 声明 env，但本工作区 overlay 未开 agent_env 开关——跳过 env 收敛（需要 env 注入的工作区在 overlay 加 "agent_env": true 启用）`);
    }
    if (envManaged) {
      try {
        const store = loadAgentEnvStore();
        const overlayAgentEnv: Record<string, string[]> = { ...(overlay.agent_env_keys ?? {}) };
        for (const a of envAgents) {
          const id = agentIds[a.name];
          if (!id) {
            // dry-run 且 agent 尚未创建：无 id 无法回读 env——声明已静态校验，收敛延迟到创建后重跑
            envDeferred.push(`env:${a.name}`);
            log(`agent ${a.name} 尚未创建，env 收敛延迟到创建后重跑（deferred_checks）`);
            continue;
          }
          // scope=工作区 slug：secret 引用按 "名@slug" 优先、裸名兜底解析——
          // 同一 manifest 在 bot 工作区喂 bot PAT、个人工作区喂个人 PAT（方案 v1.3）
          const scope = typeof args.slug === "string" && args.slug ? args.slug : undefined;
          const declared = resolveAgentEnv(a.dir, a.env!, store, scope);
          const r = reconcileAgentEnv(a.name, id, declared, overlayAgentEnv[a.name] ?? [], {
            dryRun,
            wsArgs: WS,
            cliArgs: SRV,
            runJsonFn: (cmd, what) => runJson(cmd, what, undefined, { transient: true }),
            runJsonStdinFn: (cmd, what, stdin) => runJsonStdin(cmd, what, stdin),
            log,
          });
          if (r.changed) updated.push(r.report); else unchanged.push(r.report);
          for (const k of r.retainedKeys) unmanaged.push(`agent/${a.name} env 未声明键 ${k}（**** 保留，人工添加）`);
          if (!dryRun) overlayAgentEnv[a.name] = r.declaredKeys;
        }
        if (!dryRun) overlay.agent_env_keys = overlayAgentEnv;
      } catch (exc) {
        if (exc instanceof UnknownError) {
          envUnknown = exc.message;
          log(`3.5 agent env reconcile UNKNOWN: ${exc.message}`);
        } else throw exc;
      }
    }

    // --- 4. Squad reconcile ---
    const squadInstr = readText(SQUAD_INSTRUCTIONS, "squad instructions");
    const remoteSquads = runJson([...MC, "squad", "list", ...WS, "--output", "json"], "squad list", undefined, { transient: true }) as Array<Record<string, any>>;
    let squad = remoteSquads.find((s) => s.name === manifest.squad.name);
    if (!squad) {
      if (dryRun) {
        created.push(`squad/${manifest.squad.name}`);
      } else {
        const cp = runJson(
          [...MC, "squad", "create", ...WS, "--name", manifest.squad.name, "--leader", manifest.squad.leader, "--output", "json"],
          "squad create",
        ) as any;
        const id = cp.id ?? cp.squad?.id;
        if (!id) throw new UnknownError("squad create 输出缺 id");
        squad = { id };
        created.push(`squad/${manifest.squad.name}`);
      }
    }
    if (squad) {
      overlay.delivery_squad_id = squad.id;
      const leaderId = agentIds[manifest.squad.leader];
      const sDrift: string[] = [];
      if (squad.instructions !== undefined && !sameText(squad.instructions, squadInstr)) sDrift.push("instructions");
      if (squad.leader_id !== undefined && leaderId && squad.leader_id !== leaderId) sDrift.push("leader");
      if (sDrift.length > 0) {
        if (dryRun) {
          updated.push(`squad/${manifest.squad.name} (${sDrift.join(",")})`);
        } else {
          const cmd = [...MC, "squad", "update", ...WS, squad.id, "--output", "json"];
          if (sDrift.includes("instructions")) cmd.push("--instructions", squadInstr);
          if (sDrift.includes("leader")) cmd.push("--leader", manifest.squad.leader);
          runJson(cmd, "squad update");
          updated.push(`squad/${manifest.squad.name} (${sDrift.join(",")})`);
        }
      }
      // 新建的 squad 还没有 instructions（create 无此 flag）——update 注入
      if (squad.instructions === undefined && !dryRun) {
        runJson([...MC, "squad", "update", ...WS, squad.id, "--instructions", squadInstr, "--output", "json"], "squad update instructions");
      }
      // members + role 收敛（只增/改 Role，不删除；Role 来自 manifest）
      const members = runJson([...MC, "squad", "member", "list", ...WS, squad.id, "--output", "json"], "squad member list", undefined, { transient: true }) as SquadMemberCurrent[];
      const memberChanges = planSquadMemberChanges(manifest.squad.members, agentIds, members);
      const memberAction = memberChanges.length > 0;
      for (const change of memberChanges) {
        if (change.kind === "add") {
          if (dryRun) {
            updated.push(`squad/${manifest.squad.name} (+member ${change.name}, role)`);
          } else {
            runJson([...MC, "squad", "member", "add", ...WS, squad.id,
              "--member-id", change.memberId, "--type", "agent", "--role", change.role, "--output", "json"],
            `squad member add ${change.name}`);
            updated.push(`squad/${manifest.squad.name} (+member ${change.name}, role)`);
          }
        } else {
          if (dryRun) {
            updated.push(`squad/${manifest.squad.name} (role ${change.name})`);
          } else {
            runJson([...MC, "squad", "member", "set-role", ...WS, squad.id,
              "--member-id", change.memberId, "--member-type", "agent", "--role", change.role, "--output", "json"],
            `squad member set-role ${change.name}`);
            updated.push(`squad/${manifest.squad.name} (role ${change.name})`);
          }
        }
      }
      if (memberAction && !dryRun) {
        const afterMembers = runJson([...MC, "squad", "member", "list", ...WS, squad.id, "--output", "json"], "squad member readback", undefined, { transient: true }) as SquadMemberCurrent[];
        const remaining = planSquadMemberChanges(manifest.squad.members, agentIds, afterMembers);
        if (remaining.length > 0) {
          throw new UnknownError(`squad member role 回读未收敛: ${remaining.map(c => c.name).join(", ")}`);
        }
      }
      const wantMemberIds = new Set([leaderId, ...manifest.squad.members.map(m => agentIds[m.name])].filter(Boolean));
      for (const m of members) if (m.member_type === "agent" && wantMemberIds.size > 0 && !wantMemberIds.has(m.member_id)) {
        unmanaged.push(`squad/${manifest.squad.name} 多出成员 ${m.member_id}`);
      }
      if (sDrift.length === 0 && !memberAction && !created.some((c) => c.startsWith("squad/"))) unchanged.push(`squad/${manifest.squad.name}`);
    }
    for (const rs of remoteSquads) if (rs.name !== manifest.squad.name) unmanaged.push(`squad/${rs.name}`);

    // --- 5. Project reconcile ---
    const remoteProjects = runJson([...MC, "project", "list", ...WS, "--output", "json"], "project list", undefined, { transient: true }) as Array<Record<string, any>>;
    const project = remoteProjects.find((p) => p.title === manifest.project.title);
    if (project) {
      overlay.project = project.id;
      unchanged.push(`project/${manifest.project.title}`);
    } else if (dryRun) {
      created.push(`project/${manifest.project.title}`);
    } else {
      const cp = runJson([...MC, "project", "create", ...WS, "--title", manifest.project.title, "--output", "json"], "project create") as any;
      const id = cp.id ?? cp.project?.id;
      if (!id) throw new UnknownError("project create 输出缺 id");
      overlay.project = id;
      created.push(`project/${manifest.project.title}`);
    }
    for (const rp of remoteProjects) if (rp.title !== manifest.project.title) unmanaged.push(`project/${rp.title}`);

    // --- 6. Autopilot reconcile（run_only；trigger 一律不加——MG-5 安全纪律；按工作区 role 过滤） ---
    const applicableAutopilots = filterAutopilotsByRole(manifest.autopilots, runRole);
    const roleFilteredOut = manifest.autopilots.filter((ap) => !applicableAutopilots.includes(ap));
    if (roleFilteredOut.length > 0) {
      log(`autopilot 按工作区 role（${runRole ?? "未记录"}）不生成: ${roleFilteredOut.map((a) => `${a.title}(roles=${(a.roles ?? []).join("|")})`).join(", ")}`);
    }
    const apListOut = runJson([...MC, "autopilot", "list", ...WS, "--output", "json"], "autopilot list", undefined, { transient: true }) as any;
    const remoteAps = (Array.isArray(apListOut) ? apListOut : apListOut.autopilots ?? []) as Array<Record<string, any>>;
    for (const ap of applicableAutopilots) {
      const prompt = readText(join(REPO_ROOT, ap.prompt_file), `autopilot ${ap.title} prompt`).trim();
      const hit = remoteAps.find((x) => x.title === ap.title);
      if (!hit) {
        if (dryRun) {
          created.push(`autopilot/${ap.title}`);
        } else {
          runJson(
            [...MC, "autopilot", "create", ...WS, "--agent", agentIds[ap.agent], "--mode", ap.mode,
              "--title", ap.title, "--description", prompt, "--output", "json"],
            `autopilot create ${ap.title}`,
          );
          created.push(`autopilot/${ap.title}`);
        }
        continue;
      }
      const apDrift: string[] = [];
      if (!sameText(hit.description ?? "", prompt)) apDrift.push("description");
      if (hit.execution_mode !== ap.mode) apDrift.push("mode");
      if (agentIds[ap.agent] && hit.assignee_id !== agentIds[ap.agent]) apDrift.push("agent");
      if (apDrift.length > 0) {
        if (dryRun) {
          updated.push(`autopilot/${ap.title} (${apDrift.join(",")})`);
        } else {
          const cmd = [...MC, "autopilot", "update", ...WS, hit.id, "--output", "json"];
          if (apDrift.includes("description")) cmd.push("--description", prompt);
          if (apDrift.includes("mode")) cmd.push("--mode", ap.mode);
          if (apDrift.includes("agent")) cmd.push("--agent", agentIds[ap.agent]);
          runJson(cmd, `autopilot update ${ap.title}`);
          updated.push(`autopilot/${ap.title} (${apDrift.join(",")})`);
        }
      } else {
        unchanged.push(`autopilot/${ap.title}`);
      }
    }
    const manifestApTitles = new Set(applicableAutopilots.map((a) => a.title));
    for (const ra of remoteAps) if (!manifestApTitles.has(ra.title)) unmanaged.push(`autopilot/${ra.title}`);

    // --- 6.5 Workflow 自定义状态 reconcile（只增不删不改序；本段失败不阻断前段成果，归并 exit 3） ---
    let workflowUnknown: string | null = null;
    if (workflow?.statuses?.length) {
      const wfResult = reconcileWorkflowStatuses(workflow, {
        dryRun,
        wsArgs: WS,
        cliArgs: SRV,
        versionOf: () => runCommand([...MC, "--version"]).stdout,
        runJsonFn: (cmd, what) => runJson(cmd, what),
        log,
      });
      created.push(...wfResult.created);
      unchanged.push(...wfResult.unchanged);
      unmanaged.push(...wfResult.unmanaged);
      if (wfResult.status === "unknown") workflowUnknown = wfResult.reason ?? "workflow reconcile UNKNOWN";
    }

    // --- 6.6/6.7 两层仓登记 reconcile（方案：docs/plans/provision仓登记双层收敛方案.md） ---
    // add-only 收敛；local_directory/stray 只列明（摘除留 tools/migration 两脚本或 --prune-repos）；
    // ref 漂移单列 resource_ref_drift 不进四分类；两段失败归并 exit 3，不阻断前段成果落盘。
    let resourcesUnknown: string | null = null;
    let reposUnknown: string | null = null;
    const resourceRefDrift: ResourceRefDrift[] = [];
    const prunedRepos: string[] = [];
    const deferredChecks: string[] = [];
    if (skipResources) {
      log("已显式跳过 6.6/6.7 两层仓登记 reconcile（--skip-resources）");
    } else {
      try {
        const contextPath = repoContextOverride ?? join(MONOREPO_ROOT, "docs", "config", "repo-context.yaml");
        const repoContext = loadRepoContext(contextPath);
        const baseRegistry = readJson(join(SHARED, "repo-registry.base.json"), "repo-registry base");
        const delivery = validateDeliveryOverlay(baseRegistry.delivery, new Set(repoContext.repos.map((r) => r.repoId)));

        // --- 6.6 项目资源 reconcile（层①：github_repo 挂载，Run resources.json 数据源） ---
        const desiredResources = desiredResourceRepos(repoContext, delivery, fallbackRef, (m) => log(m));
        if (!overlay.project) {
          // dry-run 且项目尚不存在：无 project_id 无法回读——desired 照列不分类（deferred_checks 先例）
          deferredChecks.push("resources");
          log("项目尚未创建，6.6 资源比对延迟到项目创建后重跑（desired 已在仓内，不分类列出）");
        } else {
          try {
            const current = runJson(
              [...MC, "project", "resource", "list", overlay.project, ...WS, "--output", "json"],
              "project resource list", undefined, { transient: true },
            ) as ProjectResourceCurrent[];
            const plan = planResourceChanges(desiredResources, current);
            for (const d of plan.add) {
              if (dryRun) {
                created.push(`resource/${d.repoId}`);
                continue;
              }
              runJson(
                [...MC, "project", "resource", "add", overlay.project,
                  "--type", "github_repo", "--url", d.url, "--ref", d.ref, "--label", d.repoId, ...WS, "--output", "json"],
                `project resource add ${d.repoId}`,
              );
              created.push(`resource/${d.repoId}`);
            }
            for (const d of plan.unchanged) unchanged.push(`resource/${d.repoId}`);
            resourceRefDrift.push(...plan.refDrift);
            for (const r of plan.localDirectory) {
              unmanaged.push(`resource/local_directory ${r.id}${r.label ? ` (${r.label})` : ""}（迁移遗留，摘除留 remount_resources.py）`);
            }
            for (const r of plan.strayGithubRepo) {
              unmanaged.push(`resource/stray ${r.url ?? r.id}（不在 repo-context，人工裁决）`);
            }
          } catch (exc) {
            if (exc instanceof UnknownError) {
              resourcesUnknown = exc.message;
              log(`6.6 项目资源 reconcile UNKNOWN: ${exc.message}`);
            } else throw exc;
          }
        }

        // --- 6.7 工作区仓清单 reconcile（层②：daemon 白名单 + .repos 缓存数据源） ---
        try {
          const desiredUrls = desiredWorkspaceRepoUrls(repoContext);
          const listOut = runJson([...MC, "repo", "list", ...WS, "--output", "json"], "repo list", undefined, { transient: true });
          // repo list --output json 输出裸数组 [{url,description}...]；兼容对象形 {"repos":[...]}
          // 防 CLI 版本差异（sync_workspace_repos.py 同款约定；空数组必须显式判型）。
          const entries = Array.isArray(listOut) ? listOut : (((listOut as Record<string, unknown> | null)?.repos ?? []) as unknown[]);
          const currentUrls = (entries as Array<Record<string, unknown>>)
            .filter((e) => e && typeof e.url === "string")
            .map((e) => e.url as string);
          const plan = planWorkspaceRepoChanges(desiredUrls, currentUrls);
          let addedAny = false;
          for (const url of plan.add) {
            if (dryRun) {
              created.push(`repo/${url}`);
              continue;
            }
            runJson([...MC, "repo", "add", url, ...WS, "--output", "json"], `repo add ${url}`);
            created.push(`repo/${url}`);
            addedAny = true;
          }
          for (const url of plan.unchanged) unchanged.push(`repo/${url}`);
          if (plan.stray.length > 0) {
            if (pruneRepos && !dryRun) {
              for (const url of plan.stray) {
                runJson([...MC, "repo", "remove", url, ...WS, "--output", "json"], `repo remove ${url}`);
                prunedRepos.push(url);
              }
            } else {
              for (const url of plan.stray) {
                unmanaged.push(`repo/stray ${url}（${pruneRepos ? "dry-run，实跑将摘除" : "--prune-repos 才摘"}）`);
              }
            }
          }
          // 回读核对（sync_workspace_repos.py 同款）：实跑后 desired 必须全部在清单内
          if (!dryRun) {
            const after = runJson([...MC, "repo", "list", ...WS, "--output", "json"], "repo list 回读核对", undefined, { transient: true });
            const afterEntries = Array.isArray(after) ? after : (((after as Record<string, unknown> | null)?.repos ?? []) as unknown[]);
            const afterUrls = new Set(
              (afterEntries as Array<Record<string, unknown>>).filter((e) => e && typeof e.url === "string").map((e) => e.url as string),
            );
            const missing = desiredUrls.filter((u) => !afterUrls.has(u));
            if (missing.length > 0) {
              throw new UnknownError(`仓清单回读核对失败，仍缺 ${missing.length} 条: ${missing.join(", ")}`);
            }
            if (addedAny) {
              // pro-02 事故链最后一环：清单补了但 daemon 不重启，.repos 缓存依然不预热
              log("仓清单已变更：daemon 重启后注册响应 repos>0 才会后台预热 .repos 缓存");
            }
          }
        } catch (exc) {
          if (exc instanceof UnknownError) {
            reposUnknown = exc.message;
            log(`6.7 仓清单 reconcile UNKNOWN: ${exc.message}`);
          } else throw exc;
        }
      } catch (exc) {
        // repo-context / base overlay 装载失败：两段同时 UNKNOWN，不阻断前段成果落盘
        if (exc instanceof UnknownError) {
          resourcesUnknown = resourcesUnknown ?? exc.message;
          reposUnknown = reposUnknown ?? exc.message;
          log(`仓登记 reconcile 前置失败: ${exc.message}`);
        } else throw exc;
      }
    }

    // --- 7. overlay 原子写 ---
    if (!workflowUnknown && !envUnknown && !resourcesUnknown && !reposUnknown) delete overlay.provisioning_required;
    const overlayWritten = writeOverlay();

    // --- 8. 输出 ---
    const anyUnknown = workflowUnknown ?? envUnknown ?? resourcesUnknown ?? reposUnknown;
    process.stdout.write(JSON.stringify({
      result: anyUnknown ? "UNKNOWN" : "PASS",
      workspace: args.workspace,
      workspace_id: overlay.workspace_id,
      mode: dryRun ? "dry-run" : "provision",
      created, updated, unchanged, unmanaged_remote: unmanaged,
      workflow_unknown: workflowUnknown,
      env_unknown: envUnknown,
      resources_unknown: resourcesUnknown,
      repos_unknown: reposUnknown,
      resource_ref_drift: resourceRefDrift,
      pruned_repos: prunedRepos,
      deferred_checks: [...deferredChecks, ...envDeferred],
      workflow_skipped: skipWorkflow,
      resources_skipped: skipResources,
      overlay_written: overlayWritten,
      next: dryRun ? null : `rondo workspace sync --workspace ${args.workspace}${overlay.multica_profile ? ` --profile ${overlay.multica_profile}` : ""}`,
    }, null, 2) + "\n");
    return anyUnknown ? 3 : 0;
  } catch (exc) {
    if (exc instanceof UnknownError) {
      const overlayWritten = writeOverlay();
      process.stdout.write(JSON.stringify({
        result: "UNKNOWN", reason: exc.message,
        workspace: args.workspace, created, updated, unchanged, unmanaged_remote: unmanaged,
        workflow_skipped: skipWorkflow,
        resources_skipped: skipResources,
        overlay_written: overlayWritten,
      }, null, 2) + "\n");
      log(`UNKNOWN: ${exc.message}`);
      return 3;
    }
    throw exc;
  }
}

/** commander 注册：group=workspace；参数解析沿用原脚本实现以保证契约逐字节等价。 */
export function registerWorkspaceProvision(group: Command): void {
  group
    .command("provision")
    .description("平台对象供给 reconcile")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
