/**
 * init —— 执行机/供给机装机配置收敛（rondo-init装机收敛方案 v1.0）。
 *
 * 定位：收敛配置，不安装基础工具。装机链 node → multica CLI+login → rondo → rondo init → daemon restart。
 * 前置探测链缺什么打什么（exit 3），不硬炸；pnpm 钉版只检测不代跑（Nexus 400 坑）。
 * multica CLI 三级解析：PATH → ~/.multica/bin 独立安装位 → Desktop 客户端内嵌位
 * （asar.unpacked 固定布局，版本随客户端故排末位）；命中兜底位照常可用并提示加 PATH。
 * 装机向导（TTY 专属）：CLI 可用但无 profile 时，[y/N] 确认后 stdio inherit 透传
 * 引导 setup + login（凭证不经过 rondo），成功自动重跑 preflight 续走计划；
 * 非 TTY 只打印指引，永不代办。仅真实 home 触发——--home 场景模拟不触发
 * （透传的 setup/login 只认真机 ~/.multica，防模拟中误改真机）。
 *
 * 用法：rondo init [--check] [--yes] [--root <path>] [--profile <name>] [--home <dir>] [--registry <url>]
 *   （无参数）  就绪度首屏（三链 DAG + L0/L1/L2 分级，全链引导方案 §4）→
 *               真实 home 且 TTY：确认后进全链引导（fixpoint：可代办项逐个确认执行+回读核对，
 *               人工项原地等待/可跳过支链，终止护栏防死循环）；拒绝则只读出计划。
 *               非 TTY 只读出计划，须显式 --yes 才变更
 *   --check     只读体检：全一致 exit 0，有缺口 exit 3（装机五项 + 就绪度未满足节点）并附修复指引
 *   --yes       无人值守引导：安全项（registry/corepack 钉版/store/root 写入）自动执行，
 *               人在环项（setup/login 凭证）恒跳过只打指引，人工等待项不等待
 *   --root      覆盖目标 workspaces_root（缺省：有 D 盘 D:\multica_workspace，无则 C:\multica_ws）
 *   --profile   只处理指定 profile（缺省全部）
 *   --registry  覆盖 npm 源期望值（缺省内置 Nexus，doctor expectations 单一事实源）
 *   --home      覆盖 profiles 根目录的 home 基准（缺省 os.homedir()）——测试/巡检场景模拟用：
 *               指向 fixture 目录即可模拟"无 profile / 未配 workspaces_root / daemon 在跑"
 *               （放 daemon.pid）等场景，不碰真机 ~/.multica。
 *               注意：pnpm 全局配置不随 --home 走（pnpm ≥10 落在 XDG/LOCALAPPDATA 的
 *               config.yaml）——要隔离模拟 store-dir 未钉/迁移，须另设 XDG_CONFIG_HOME 环境变量
 * apply 后 daemon 重启：未在运行的自动跳过（下次启动生效）；在运行且 TTY 时
 * 交互确认后代跑 restart（杀在跑任务须人点头）；非 TTY 只打印命令永不代重启。
 * 退出码：0 成功 / 2 apply 回读核对失败 / 3 前置或体检缺口 / 64 用法错误。
 * 输出契约（gh/terraform 同构，按 stdout 去向分流）：
 *   - stdout 接管道/文件（非 TTY，agent/巡检消费）→ 只出 JSON，全链路契约不变；
 *   - stdout 是终端（人类在看）→ JSON 是噪音，不输出，人类可读摘要走 stderr（render.ts）。
 */

import { Command } from "commander";
import { execa } from "execa";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { ExitSignal, emitJson, logLine, markLeafExecuted } from "../../cli/output.js";
import { runProbe } from "../doctor/probe.js";
import {
  MachineSetupError,
  applyPlan,
  buildPlan,
  daemonPid,
  desiredStore,
  evaluateGaps,
  isProcessAlive,
  preflight,
  PINNED_PNPM_VERSION,
  volumeOf,
  type ApplyResult,
  type BuildPlanOptions,
  type MachinePlan,
  type PnpmProbe,
  type RestartOutcome,
} from "./machine-checks.js";
import {
  buildReadiness,
  chainBinary,
  chainEnv,
  defaultReadinessProbes,
  readinessGaps,
  resolveNodeInstall,
  withNodeInstall,
  type ReadinessOptions,
  type ReadinessReport,
} from "./readiness.js";
import { defaultRunner, runGuide, type ActionFactory, type GuideResult } from "./guide.js";
import { corepackEnableCompat } from "./corepack-enable.js";
import { countChanges, renderAllReady, renderApply, renderCheck, renderPlan, renderReadiness } from "./render.js";

const USAGE = "用法: rondo init [--check] [--yes] [--root <path>] [--profile <name>] [--home <dir>] [--registry <url>]";

interface InitOptions {
  check: boolean;
  yes: boolean;
  root?: string;
  profile?: string;
  home?: string;
  registry?: string;
}

function parseArgs(argv: string[]): InitOptions {
  const opts: InitOptions = { check: false, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") opts.check = true;
    else if (a === "--yes") opts.yes = true;
    else if (a === "--root") {
      opts.root = (argv[++i] ?? "").trim();
      if (!opts.root) {
        logLine("--root 缺值");
        logLine(USAGE);
        throw new ExitSignal(64);
      }
    } else if (a === "--profile") {
      opts.profile = (argv[++i] ?? "").trim();
      if (!opts.profile) {
        logLine("--profile 缺值");
        logLine(USAGE);
        throw new ExitSignal(64);
      }
    } else if (a === "--home") {
      opts.home = (argv[++i] ?? "").trim();
      if (!opts.home) {
        logLine("--home 缺值");
        logLine(USAGE);
        throw new ExitSignal(64);
      }
    } else if (a === "--registry") {
      opts.registry = (argv[++i] ?? "").trim();
      if (!opts.registry) {
        logLine("--registry 缺值");
        logLine(USAGE);
        throw new ExitSignal(64);
      }
    } else {
      logLine(`无法识别的参数: ${a}`);
      logLine(USAGE);
      throw new ExitSignal(64);
    }
  }
  if (opts.check && opts.yes) {
    logLine("--check 与 --yes 互斥（前者只读，后者执行）");
    logLine(USAGE);
    throw new ExitSignal(64);
  }
  return opts;
}

/** 结果输出：stdout 接管道/文件才出 JSON（agent/巡检消费）；TTY 上 JSON 对人纯噪音，只走退出码。 */
function emit(answer: unknown, exitCode: number): never {
  if (process.stdout.isTTY) throw new ExitSignal(exitCode);
  emitJson(answer, exitCode);
}

/** TTY 轻量等待提示（感知延时优化）：ASCII 帧 + 已耗时秒数；非 TTY 零输出（JSON 纯度红线）。
 *  150ms 内出结果不出帧（防快机闪屏）；返回停止函数（清行）。 */
function startSpinner(label: string): () => void {
  if (!process.stderr.isTTY) return () => {};
  const frames = ["-", "\\", "|", "/"];
  const t0 = Date.now();
  let i = 0;
  let timer: NodeJS.Timeout | null = null;
  const draw = () => {
    process.stderr.write(`\r${frames[i++ % frames.length]} ${label}…（${Math.floor((Date.now() - t0) / 1000)}s）`);
  };
  const starter = setTimeout(() => {
    draw();
    timer = setInterval(draw, 200);
  }, 150);
  return () => {
    clearTimeout(starter);
    if (timer) clearInterval(timer);
    process.stderr.write("\r" + " ".repeat(50) + "\r");
  };
}

async function runInit(rawArgs: string[]): Promise<never> {
  const opts = parseArgs(rawArgs);

  const home = opts.home ? path.resolve(opts.home) : undefined;

  // 就绪度首屏（全链引导方案 §4 报告先行）：全量只读探测，先于一切交互与判定——
  // 裸机（multica 缺失/no_profile）也先看到全链缺口地图，再进向导或报缺口。
  // 机器级探测项（node/git/registry/PAT）不随 --home 重定向（方案 §6，手册注明）。
  // node 走候选链（§4.2）：刚装好 node 的终端 PATH 是进程启动快照，固定布局候选位
  // 命中即按就绪处理并路由支链探测走安装根随附品（工作前缀），不误导用户"没装"。
  const readinessOpts: ReadinessOptions = {};
  if (home) readinessOpts.home = home;
  if (opts.root) readinessOpts.root = opts.root;
  if (opts.registry) readinessOpts.registry = opts.registry;
  const stopProbe = startSpinner("探测环境就绪度");
  let readiness: ReadinessReport;
  try {
    const install0 = await resolveNodeInstall(defaultReadinessProbes.cmd);
    if (install0 && install0.source === "candidate") {
      readinessOpts.node_note = "（候选位命中：新装未入本进程 PATH，重开终端全效）";
    }
    ({ report: readiness } = await buildReadiness(readinessOpts, withNodeInstall(defaultReadinessProbes, install0)));
  } finally {
    stopProbe();
  }
  logLine(renderReadiness(readiness));

  // Drop 2 全链引导（全链引导方案 §4）：真实 home 且非 --check 时——
  //   TTY 默认：确认后进 fixpoint 交互引导（可代办项逐个 [y/N]，人工项原地等待）；
  //   --yes：无人值守引导（安全项自动执行，inherit_stdio 人在环项恒跳过，永不等待）。
  // --home 场景模拟全禁代办（红线 7）：fixture 管不到真机 node/npm/profile，代办会误改真机。
  let guideDeclined = false;
  if (!opts.check && !home && (opts.yes || process.stdin.isTTY)) {
    const hasWork = readiness.nodes.some((n) => n.status === "actionable" || n.status === "manual");
    if (hasWork) {
      const enter = opts.yes || (await confirm(`检测到 ${readiness.actionable_count} 项可代办。进入全链引导逐项处理？[y/N] `));
      if (enter) {
        // workspaces_root 动作执行过的 apply 结果（回填 legacy 键，保 1.3.14 JSON 消费契约）；
        // 盒式持有——回调赋值对控制流分析不可见，直接 let 会被收窄成 never
        const applyBox: { current: { applied: ApplyResult; restarts: RestartOutcome[] } | null } = { current: null };
        const guide = await runGuide({
          readinessOpts,
          actionFor: makeActionFactory(opts, (applied, restarts) => {
            applyBox.current = { applied, restarts };
          }),
          confirm,
          waitKey: ask,
          log: logLine,
          tty: Boolean(process.stdin.isTTY),
          yes: opts.yes,
          spinner: startSpinner,
        });
        logLine(renderReadiness(guide.final));
        const ga = applyBox.current;
        const applyKeys = ga ? { ...ga.applied, daemon_restart: ga.restarts } : {};
        // 事后判定：前置缺口（CLI/profile）→ 3；动作回读核对失败 → 2；否则 0。
        // 剩余 manual/blocked（如 git/PAT 未备）由最终就绪度呈现，不抬退出码。
        const post = await preflight();
        if (post.gaps.length > 0) {
          for (const g of post.gaps) {
            logLine(`[init] 前置缺口 ${g.kind}: ${g.detail}`);
            for (const f of g.fix) logLine(`  → ${f}`);
          }
          emit({ result: "preflight_failed", gaps: post.gaps, ...applyKeys, readiness: guide.final, guide: guideSummary(guide) }, 3);
        }
        if (guide.any_failed) {
          emit({ result: "verify_failed", ...applyKeys, readiness: guide.final, guide: guideSummary(guide) }, 2);
        }
        emit({ result: "ok", ...applyKeys, readiness: guide.final, guide: guideSummary(guide) }, 0);
      }
      guideDeclined = true;
      logLine("[init] 已跳过引导——以下为只读计划（重跑并确认，或 --yes 可代办）");
    }
  }

  // 前置探测链（方案 §3）：multica CLI（PATH → 独立安装位 → 客户端内嵌位）/ profile 缺失 → 打修复指引 exit 3
  let { gaps, cli } = await preflight(home);
  // 装机向导仅在真实 home 触发：--home 是场景模拟，透传的 setup/login 只认真机 ~/.multica，
  //  fixture 管不到它——模拟中导向导会误导用户改真机配置，且 login 成功也写不进 fixture，永不可能收敛。
  // 拒绝过全链引导（guideDeclined）时也不再重提同一问题。
  if (!home && !guideDeclined && gaps.length > 0 && cli && gaps.every((g) => g.kind === "no_profile") && process.stdin.isTTY) {
    // 装机向导（TTY 专属）：CLI 在手只是没 login → 引导 setup + login，成功后自动续跑
    if (await guideSetupLogin(cli.cmd)) {
      ({ gaps, cli } = await preflight(home));
    }
  }
  if (gaps.length > 0) {
    for (const g of gaps) {
      logLine(`[init] 前置缺口 ${g.kind}: ${g.detail}`);
      for (const f of g.fix) logLine(`  → ${f}`);
    }
    emit({ result: "preflight_failed", gaps, readiness }, 3);
  }
  // gaps 为空 ⇒ cli 必非空（multica_missing 是唯一 cli=null 的路径）
  const cliCmd = cli!.cmd;
  if (cli!.source !== "path") {
    const where = cli!.source === "user_bin" ? "独立安装位" : "Desktop 客户端内嵌位";
    logLine(`[init] 使用 ${where} CLI（${cli!.version}）：${cliCmd}`);
    logLine("       不在 PATH——本次正常可用；建议加入 PATH 或独立安装最新版");
  }

  let plan;
  const stopPlan = startSpinner("生成装机配置计划");
  try {
    const buildOpts: BuildPlanOptions = {};
    if (opts.root) buildOpts.root = opts.root;
    if (opts.profile) buildOpts.profile = opts.profile;
    if (home) buildOpts.home = home;
    plan = await buildPlan(buildOpts);
  } catch (exc) {
    if (exc instanceof MachineSetupError) {
      logLine(`[init] ${exc.message}`);
      emit({ result: "unknown", reason: exc.message }, 3);
    }
    throw exc;
  } finally {
    stopPlan();
  }

  if (opts.check) {
    // 退出码语义（全链引导方案 §6 钉死）：rc=3 = 存在未满足节点
    // （装机五项缺口 + 就绪度 actionable/manual/blocked；unknown 探测失败不算，红线 5）。
    const checkGaps = [...evaluateGaps(plan), ...readinessGaps(readiness)];
    logLine(renderCheck(plan, checkGaps));
    if (checkGaps.length > 0) {
      emit({ result: "FAIL", gaps: checkGaps, readiness, plan }, 3);
    }
    emit({ result: "PASS", readiness, plan }, 0);
  }

  if (!opts.yes) {
    const changes = countChanges(plan);
    // 全绿收敛：首屏就绪度已给出全量明细，零变更时不再重复渲染 plan 段
    // （同一信息讲两遍，使用者会下意识找差异）；staleness 忠告仍由 renderAllReady 带出。
    if (changes === 0) {
      logLine(renderAllReady(plan));
      emit({ result: "plan", ...plan, readiness }, 0);
    }
    logLine(renderPlan(plan));
    // TTY 交互确认（gh/pnpm setup 惯例）：真终端且有变更 → 直接问；
    // 非 TTY（脚本/管道/agent）必须显式 --yes，防无人值守卡住。
    // 拒绝过全链引导的本轮只读呈现，不再二次确认同一批变更。
    if (!guideDeclined && process.stdin.isTTY) {
      if (!(await confirmApply(changes))) {
        logLine("[init] 已取消，未做任何变更");
        emit({ result: "plan", ...plan, readiness }, 0);
      }
    } else {
      emit({ result: "plan", ...plan, readiness }, 0);
    }
  }

  try {
    // 确认后的执行段同样是静默重活区（写配置 + pnpm config set + daemon 重启），给等待提示
    const stopApply = startSpinner("应用变更");
    let applied: ApplyResult;
    let restarts: RestartOutcome[];
    try {
      applied = await applyPlan(plan);
      restarts = await resolveRestarts(plan, applied, cliCmd);
    } finally {
      stopApply();
    }
    logLine(renderApply(plan, applied, restarts, cliCmd));
    emit({ result: "ok", ...applied, daemon_restart: restarts, readiness }, 0);
  } catch (exc) {
    if (exc instanceof MachineSetupError) {
      logLine(`[init] ${exc.message}`);
      emit({ result: "verify_failed", reason: exc.message }, 2);
    }
    throw exc;
  }
}

/** 通用交互确认：y/yes 通过，其余（含直接回车）拒绝；Ctrl+C 安静退出（130=128+SIGINT），不喷 AbortError 堆栈。 */
async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const ans = (await rl.question(question)).trim().toLowerCase();
    return ans === "y" || ans === "yes";
  } catch (exc) {
    if (exc instanceof Error && "code" in exc && (exc as NodeJS.ErrnoException).code === "ABORT_ERR") {
      logLine("\n[init] 已取消（Ctrl+C）");
      throw new ExitSignal(130);
    }
    throw exc;
  } finally {
    rl.close();
  }
}

/** 交互确认：y/yes 应用，其余（含直接回车）取消。 */
async function confirmApply(changes: number): Promise<boolean> {
  return confirm(`应用以上 ${changes} 项变更？[y/N] `);
}

/** 自由文本输入（profile 名等）；Ctrl+C 同样安静退出 130。 */
async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } catch (exc) {
    if (exc instanceof Error && "code" in exc && (exc as NodeJS.ErrnoException).code === "ABORT_ERR") {
      logLine("\n[init] 已取消（Ctrl+C）");
      throw new ExitSignal(130);
    }
    throw exc;
  } finally {
    rl.close();
  }
}

/** guide 结果的 JSON 摘要（只增不改契约：新增 guide 节，既有键不动）。 */
function guideSummary(g: GuideResult): Pick<GuideResult, "actions" | "skipped_chains"> {
  return { actions: g.actions, skipped_chains: g.skipped_chains };
}

/** 回落垫片目录加入本进程 PATH（已含则跳过）——同链后续回读/探测即刻可用，不必等新开终端。 */
function prependProcessPath(dir: string): void {
  const list = (process.env.PATH ?? "").split(path.delimiter);
  if (!list.includes(dir)) process.env.PATH = dir + path.delimiter + (process.env.PATH ?? "");
}

/**
 * Drop 2 动作工厂（全链引导方案 §4.2）：为 actionable 节点提供确认后动作。
 * 候选位 node 命中时，node/npm/corepack/pnpm 一律走安装根随附品 + chainEnv 工作前缀
 * （不混用 PATH 上可能存在的旧版本）；PATH 命中时 chainEnv 为零改动透传。
 * 每个动作自带回读核对——写坏当场报失败，不留给后续步骤炸。
 * onApply：workspaces_root 动作跑过装机计划后回调（init.ts 据此回填 1.3.14 legacy JSON 键）。
 */
function makeActionFactory(opts: InitOptions, onApply: (applied: ApplyResult, restarts: RestartOutcome[]) => void): ActionFactory {
  return (node, ctx, env) => {
    const install = env.install;
    const cenv = chainEnv(install);
    // corepack enable 权限兼容（§8.9）：仅交互 TTY 且非 --yes 才允许弹 UAC，无人值守/管道永不弹窗。
    const allowElevate = Boolean(process.stdin.isTTY) && !opts.yes;
    switch (node.id) {
      case "npm_registry": {
        const expected = ctx.registry_expected;
        return {
          label: `配置 npm registry → ${expected}`,
          run: async () => {
            const npm = chainBinary("npm", install);
            const set = await defaultRunner(npm, ["config", "set", "registry", expected], { env: cenv, timeoutMs: 30000 });
            if (!set.ok) return { ok: false, detail: (set.stderr || set.stdout || "npm config set 失败").slice(0, 300) };
            const back = await defaultRunner(npm, ["config", "get", "registry"], { env: cenv });
            const got = (back.stdout.trim().split("\n").pop() ?? "").trim();
            return got.replace(/\/+$/, "") === expected.replace(/\/+$/, "")
              ? { ok: true }
              : { ok: false, detail: `回读核对失败：registry=${got}` };
          },
        };
      }
      case "corepack": {
        return {
          label: "启用 corepack",
          run: async () => {
            const cp = chainBinary("corepack", install);
            const en = await corepackEnableCompat(cp, cenv, defaultRunner, { allowElevate });
            if (!en.ok) return { ok: false, detail: en.detail ?? "corepack enable 失败" };
            // 回落用户目录成功：本进程 PATH 立即生效（chainEnv 读 live PATH，回读取新 env）
            if (en.shimDir) prependProcessPath(en.shimDir);
            const back = await defaultRunner(cp, ["--version"], { env: chainEnv(install) });
            return back.ok && back.code === 0 && back.stdout.trim()
              ? { ok: true, ...(en.via && en.via !== "direct" ? { detail: en.detail } : {}) }
              : { ok: false, detail: "enable 后 corepack --version 仍不可用" };
          },
        };
      }
      case "pnpm": {
        return {
          label: `corepack 钉版 pnpm@${PINNED_PNPM_VERSION}`,
          run: async () => {
            const cp = chainBinary("corepack", install);
            // §8.8 实测收口：corepack 只认 COREPACK_NPM_REGISTRY（不读 npmrc）——
            // 子进程 env 一次性注入，不落盘；纯 JS 的 12.5.1 走 Nexus 无原生二进制 400 坑。
            const env2 = () => ({ ...(chainEnv(install) ?? {}), COREPACK_NPM_REGISTRY: ctx.registry_expected });
            const en = await corepackEnableCompat(cp, env2(), defaultRunner, { allowElevate });
            if (!en.ok) return { ok: false, detail: en.detail ?? "corepack enable 失败" };
            if (en.shimDir) prependProcessPath(en.shimDir);
            const prep = await defaultRunner(cp, ["prepare", `pnpm@${PINNED_PNPM_VERSION}`, "--activate"], { env: env2(), timeoutMs: 300000 });
            if (!prep.ok) return { ok: false, detail: (prep.stderr || prep.stdout || "corepack prepare 失败").slice(0, 300) };
            // 回落用户目录后：回读必须走新垫片的绝对路径——PATH 上既存坏垫片（EPERM 半写入的
            // 0 字节 shim）会抢在回落目录前命中，裸名回读拿到空输出（MateBookXPro 实证：回读 v=""）。
            const pnpmBin = en.shimDir
              ? path.join(en.shimDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm")
              : chainBinary("pnpm", install);
            const back = await defaultRunner(pnpmBin, ["--version"], { env: env2() });
            const v = (back.stdout.trim().split("\n").pop() ?? "").trim();
            if (v === PINNED_PNPM_VERSION) {
              return { ok: true, ...(en.via && en.via !== "direct" ? { detail: en.detail } : {}) };
            }
            const diag = back.code === null
              ? `spawn 失败：${(back.stderr || "").slice(0, 120) || "找不到 pnpm 可执行文件"}`
              : back.code !== 0
                ? `rc=${back.code}：${(back.stderr || back.stdout).slice(0, 120)}`
                : "空输出（命中的垫片疑似 0 字节/EPERM 半写入）";
            return { ok: false, detail: `回读 pnpm --version=${v}，期望 ${PINNED_PNPM_VERSION}（${diag}）` };
          },
        };
      }
      case "pnpm_store": {
        const desired = desiredStore(ctx.root);
        return {
          label: `钉死 pnpm store → ${desired}（与 workspaces_root 同卷）`,
          run: async () => {
            const pnpm = chainBinary("pnpm", install);
            const set = await defaultRunner(pnpm, ["config", "set", "store-dir", desired], { env: cenv, timeoutMs: 30000 });
            if (!set.ok) return { ok: false, detail: (set.stderr || set.stdout || "pnpm config set 失败").slice(0, 300) };
            const back = await defaultRunner(pnpm, ["store", "path"], { env: cenv });
            const got = (back.stdout.trim().split("\n").pop() ?? "").trim();
            return got && volumeOf(got).toUpperCase() === volumeOf(desired).toUpperCase()
              ? { ok: true }
              : { ok: false, detail: `回读核对失败：store path=${got}` };
          },
        };
      }
      case "workspaces_root": {
        return {
          label: `统一 profile workspaces_root → ${ctx.root}（含 pnpm store 钉死与 daemon 重启处理）`,
          run: async () => {
            // pnpm 探测走工作前缀（候选位安装时 PATH 上可能还没有 pnpm）
            const pnpmProbe: PnpmProbe = async (args) => {
              const r = await defaultRunner(chainBinary("pnpm", install), args, { env: cenv, timeoutMs: 30000 });
              return { ok: r.ok, status: r.code, stdout: r.stdout, stderr: r.stderr };
            };
            const buildOpts: BuildPlanOptions = { probe: pnpmProbe };
            if (opts.root) buildOpts.root = opts.root;
            if (opts.profile) buildOpts.profile = opts.profile;
            const plan = await buildPlan(buildOpts);
            const applied = await applyPlan(plan, pnpmProbe);
            const cliCmd = ctx.cli?.cmd ?? "multica";
            const restarts = await resolveRestarts(plan, applied, cliCmd);
            logLine(renderApply(plan, applied, restarts, cliCmd));
            onApply(applied, restarts);
            return { ok: true };
          },
        };
      }
      case "profile": {
        const cliCmd = ctx.cli?.cmd;
        if (!cliCmd) return null;
        return {
          label: "引导完成 setup + login（凭证不经过 rondo）",
          inherit_stdio: true,
          run: () => runLoginWizard(cliCmd),
        };
      }
      default:
        return null;
    }
  };
}

/**
 * setup + login 向导执行体（guide 的 profile 动作 / 1.3.14 装机向导共用）。
 * 安全红线：子进程 stdio inherit 透传——login 的凭证输入/输出（可能含 token）
 * 全程不经过 rondo 进程，不进 JSON、不落日志。不设超时（交互耗时长，用户可 Ctrl+C）。
 */
async function runLoginWizard(cliCmd: string): Promise<{ ok: boolean; detail?: string }> {
  logLine(`[init] 执行 setup（输出直连终端）：${cliCmd} setup`);
  const setup = await execa(cliCmd, ["setup"], { stdio: "inherit", reject: false, windowsHide: true });
  if (setup.exitCode !== 0) {
    return { ok: false, detail: `setup 失败（rc=${setup.exitCode ?? "信号终止"}），请修复后重跑 rondo init` };
  }
  const name = await ask("请输入要 login 的 profile 名（如 desktop-api.multica.ai）：");
  if (!name) {
    return { ok: false, detail: "未输入 profile 名，跳过 login" };
  }
  logLine(`[init] 执行 login（凭证不经过 rondo）：${cliCmd} --profile ${name} login`);
  const login = await execa(cliCmd, ["--profile", name, "login"], { stdio: "inherit", reject: false, windowsHide: true });
  if (login.exitCode !== 0) {
    return { ok: false, detail: `login 失败（rc=${login.exitCode ?? "信号终止"}），可手动执行 ${cliCmd} --profile ${name} login 后重跑 rondo init` };
  }
  return { ok: true };
}

/**
 * 装机向导（方案 §3 TTY 分支）：CLI 已解析但无 profile 时引导 setup + login。
 * 返回 true = login 成功（调用方重跑 preflight 续走计划）；false = 取消或失败（保留缺口 exit 3）。
 */
async function guideSetupLogin(cliCmd: string): Promise<boolean> {
  const yes = await confirm("检测到尚未 login 任何环境。现在引导完成 setup + login？[y/N] ");
  if (!yes) return false;
  const r = await runLoginWizard(cliCmd);
  if (!r.ok) {
    logLine(`[init] ${r.detail}`);
    return false;
  }
  logLine(`[init] login 完成，重新探测环境…`);
  return true;
}

/**
 * apply 后逐 profile 处理 daemon 重启（只处理本次改动的）：
 *   未在运行 → not_running（下次启动自动生效，零打扰）；
 *   在运行 + TTY → 交互确认后执行 multica daemon restart（重启杀在跑任务，须人点头）；
 *   在运行 + 非 TTY（脚本/agent）→ skipped_running，只打印命令，永不代重启。
 */
async function resolveRestarts(plan: MachinePlan, applied: ApplyResult, cliCmd: string): Promise<RestartOutcome[]> {
  const outcomes: RestartOutcome[] = [];
  for (const name of applied.changed_profiles) {
    const row = plan.profiles.find((r) => r.profile === name);
    if (!row) continue;
    const pid = daemonPid(path.dirname(row.config));
    if (pid === null || !isProcessAlive(pid)) {
      outcomes.push({ profile: name, state: "not_running" });
      continue;
    }
    if (!process.stdin.isTTY) {
      outcomes.push({ profile: name, state: "skipped_running" });
      continue;
    }
    const yes = await confirm(`检测到 ${name} daemon 正在运行（PID ${pid}）。重启使其生效？将终止在跑任务 [y/N] `);
    if (!yes) {
      outcomes.push({ profile: name, state: "skipped_running" });
      continue;
    }
    const r = await runProbe(cliCmd, ["--profile", name, "daemon", "restart"], { timeoutMs: 60000 });
    if (r.ok && r.status === 0) {
      outcomes.push({ profile: name, state: "restarted" });
    } else {
      outcomes.push({ profile: name, state: "failed", detail: (r.stderr || r.stdout || r.spawnError || "未知错误").slice(0, 200) });
    }
  }
  return outcomes;
}

/** 顶层 leaf（先例：query/doctor 挂 program 直属——doctor 方案 §10 裁定 2）。 */
export function registerInit(program: Command): void {
  program
    .command("init")
    .description("装机配置收敛(workspaces_root/pnpm store 同卷/pnpm 钉版体检;缺省只出计划,--yes 执行,--check 体检)")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      await runInit(cmd.args);
    });
}
