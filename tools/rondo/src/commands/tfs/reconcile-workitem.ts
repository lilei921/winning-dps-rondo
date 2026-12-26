/**
 * reconcile-workitem.ts — TFS Work Item → Multica Delivery Issue 确定性同步。
 *
 * 职责：
 *   1. 查询符合条件的 TFS Work Item；
 *   2. 不存在则创建 Delivery Issue（assignee = Wayfinder Agent, status = backlog, 不启动），
 *      正文写入 TFS 原始上下文：按工作项类型投影主内容字段（Bug → 重现步骤
 *      ReproSteps；其他类型 → System.Description / 需求分析
 *      Winning.Demand.Analysis），主字段之外已知内容字段非空时追加投影，附附件段；
 *      Microsoft.VSTS.CMMI.Symptom（症状）字段不参与投影（源字段易残留复制模板内容）；
 *   3. 附件物化（正文即映射，不新增 metadata）：正文附件段固定格式行携带
 *      `tfs附件url → Multica 副本链接`，同步时解析旧正文重建映射；新附件经
 *      tfs-cli download-attachment 下载 → issue update --attachment 上传（平台不去重，
 *      映射命中的绝不重传）→ 重写正文渲染副本链接。崩溃遗留的裸附件引用（`![name](url)`
 *      或旧式 `!file[name](url)`）按文件名认领（歧义 → UNKNOWN 停止）；
 *   4. 已存在则更新 TFS 管理字段，不修改执行状态与负责人；tfs.changed_at 变化或
 *      附件未物化时同步刷新 Issue 正文（来源内容投影归同步所有，执行事实绝不触碰）；
 *   5. 来源及附件完成回读后清除 pending 标记，Issue 保持 backlog + Wayfinder 停放，
 *      不做状态激活（准入由 Human 在 Issue 上 Mention Wayfinder 触发）；pending 可安全续接。
 *   6. D12（bot 自动跑方案）：人工作区（sync 配置无 service_account 键）标记→状态栏镜像，
 *      planStatusMirror 纯函数判定，护栏见函数头注释；bot 工作区不镜像（状态由执行链自写）。
 *      question 态补充（待定问题人侧展示方案 2026-12-03）：拨 question 态（或已在该态）时，
 *      把 TFS 最新【bot 待定】块原文镜像为影子评论【TFS 待定镜像】（+ 指引行），rev 水印
 *      tfs.question_mirrored 幂等——人在影子 Issue 内读题，全程不离开 Multica。
 *      通用评论镜像（人侧影子收敛与可见性方案 2026-12-03 Drop 1）：胎记项每轮把【bot 】前缀
 *      全族里程碑评论（【bot 待定】由 question 特例通道独占）增量镜像为影子评论【TFS 镜像】，
 *      双闸幂等——tfs.comments_mirrored rev 水印 + 镜像评论内嵌 TFS rev {n} 去重锚。
 *      胎记孤儿清扫（同方案 Drop 2）：主循环后 sweep 带胎记但本轮 WIQL 未覆盖的影子 Issue
 *      （bot 持有期僵尸态），人 PAT 按 tfs.id 直读 TFS 收敛：标在位继续跟随（拨态+镜评论）、
 *      回派本人不动、TFS 终态拨 done 摘胎记、非终态拨回 backlog 摘胎记；读不到 fail-closed。
      终态分岔（2026-12-04 裁决）：主循环 clear（标消失）∧ TFS 终态白名单 → 影子拨 done +
      摘胎记 + 末轮评论镜像/终态说明评论（替代一律 backlog，resolveClearTarget 两路径共用）。
 *   7. 全程幂等；单项失败不中断其余项。
 *
 * 退出码：
 *   0 = 全部成功（含全部 skipped）
 *   2 = 存在单项失败（failed 非空）
 *   3 = 配置 / 查询 / 环境不可用（UNKNOWN，整体未执行或部分执行，需人工核对）
 *
 * 输出：stdout 仅输出一个 JSON 对象（结构化结果），日志走 stderr。
 *
 * 运行环境（零构建）：
 *   - Node ≥ 23.6（或 24 LTS）：直接 `node reconcile-workitem.ts`；
 *   - Node 22.6+：`node --experimental-strip-types reconcile-workitem.ts`。
 *   本文件只使用可擦除类型注解（erasable types），不引入任何 npm 依赖与构建步骤。
 *
 * 依赖说明：
 *   - TFS 查询命令由 config 注入，必须输出 JSON 数组（字段见 REQUIRED_WI_FIELDS）；
 *   - Multica 操作为 CLI 子进程调用；CLI flag 已对照 0.6.1 `multica --help` 核验（01 §2.8）。
 *   - 注意：`issue create` 无 `--no-start` 与 `--metadata` flag——创建即带 status=backlog
 *     （停放语义由平台承担），metadata 经 `issue metadata set` 逐键写入。
 */

import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { runJson } from "../../clients/spawn.js";
import { MulticaClient as SharedMulticaClient, type CommentRecord, type TimelineRecord } from "../../clients/multica.js";
import { TfsClient } from "../../tfs/client.js";
import { assigneeMatches, getWorkItemR, getWorkItemUpdates, splitTags, type WorkItemUpdate } from "../../tfs/api/workitem.js";
import { buildQuestionMirrorComment, normalizeCommentLines, OPEN_DECISIONS_MARK, planQuestionMirror } from "./approval-bridge.js";
import { buildSquadWakeComment, planActivationStart } from "./activation-start.js";
import {
  WAKE_LEDGER_KEY,
  appendWakeEvent,
  findWakeComment,
  hasWakeEvent,
} from "./wake-events.js";

const REQUIRED_WI_FIELDS = ["id", "type", "title", "url", "state", "changedDate"] as const;

// 已存在 Issue 时允许更新的 TFS 管理字段（metadata key）。
// 执行字段（status / assignee / 运行事实）绝不更新。
// tfs.assignee 不在此列——它有独立刷新规则（bot 自动跑方案 D4：回寄地址唯一依据，
// 人类 owner 不被 bot 持有期的 service account 值覆盖），见 reconcile 循环内的条件刷新。
const MANAGED_METADATA_KEYS = ["tfs.type", "tfs.url", "tfs.changed_at"] as const;

interface WorkItemAttachment {
  url: string;
  name?: string | null;
  comment?: string | null;
}

export interface WorkItem {
  id: string | number;
  type: string;
  title: string;
  url: string;
  state: string;
  changedDate: string;
  /** TFS 全量字段原样透传（tfs-cli query 2026-10-28 增量契约）；旧版查询命令可能缺失 */
  fields?: Record<string, unknown>;
  /** relations 中 AttachedFile 解析结果；与 fields 同批引入 */
  attachments?: WorkItemAttachment[];
  [key: string]: unknown;
}

export interface SyncConfig {
  tfs: { query_command: string[] };
  /** 可选：指针结论解析用的根仓检出路径（方案 D-E；TFS HTTP 来源不需要）。 */
  runtime?: { root_repo?: string };
  multica: {
    cli?: string;
    multica_profile?: string;
    multica_server_url?: string;
    workspace_id?: string;
    project: string;
    intake_agent: string;
    initial_status?: string;
  };
  sync: {
    max_items_per_run?: number;
    managed_fields_only_on_existing?: boolean;
    /** D4：service account 身份串（bot 工作区渲染；个人工作区缺省）。
     *  tfs.assignee 刷新判定：当前值匹配该串 = bot 持有期痕迹，允许被真人 AssignedTo 覆盖。
     *  本键同时是 bot/个人行为分岔开关：缺省 = 人工作区 → 启用 D12 状态栏镜像。 */
    service_account?: string;
    /** D10 审批桥（3.1）：批准整行关键词（默认「批准」）与待批超时小时数（默认 24）。 */
    approval_keyword?: string;
    approval_timeout_hours?: number;
    /** D9 自动批（可选）：policy 文件路径（相对本配置所在目录）；缺省约定 auto-approval-policy.json。文件缺失/非法 = 功能关闭。 */
    auto_approval_policy?: string;
    /** D13 反向镜像（3.6，人工作区）：TFS unique name（小写，如 "winning\\lintao" 或 "lintao"）→
     *  平台 member name 或 email 的作者映射。缺失 = 反向镜像未配置，mirror-approval 零写入（不猜作者）。 */
    approval_mirror_map?: Record<string, string>;
    /** 可选：与 runtime.root_repo 等价的根仓检出路径回落（指针结论解析）。 */
    root_repo?: string;
  };
}

interface SyncResult {
  created: Array<Record<string, unknown>>;
  updated: Array<Record<string, unknown>>;
  skipped: Array<Record<string, unknown>>;
  failed: Array<Record<string, unknown>>;
  /** 胎记孤儿清扫（人侧影子收敛方案 Drop 2，仅人工作区）：本轮 sweep 步逐项收敛记录。 */
  swept: Array<Record<string, unknown>>;
}

function log(msg: string): void {
  process.stderr.write(msg + "\n");
}

export function loadConfig(path: string): SyncConfig {
  let cfg: SyncConfig;
  try {
    cfg = JSON.parse(readFileSync(path, "utf8")) as SyncConfig;
  } catch (exc) {
    throw new UnknownError(`无法读取配置 ${path}: ${exc}`);
  }
  for (const section of ["tfs", "multica", "sync"] as const) {
    if (!(section in cfg)) throw new UnknownError(`配置缺少节: ${section}`);
  }
  if (!cfg.multica?.workspace_id || !cfg.multica?.project || !cfg.multica?.intake_agent) {
    throw new UnknownError("TFS Sync 缺少 workspace_id / project / intake_agent，停止以免向错误工作区或 Owner 写入");
  }
  if ((cfg.multica.initial_status ?? "backlog") !== "backlog") {
    throw new UnknownError("TFS Sync 新建 Issue 必须先停放 backlog，不能提前启动准入");
  }
  return cfg;
}

export function queryWorkItems(cfg: SyncConfig): WorkItem[] {
  const raw = runJson(cfg.tfs.query_command, "TFS 查询");
  if (!Array.isArray(raw)) throw new UnknownError("TFS 查询结果不是 JSON 数组");
  const items: WorkItem[] = [];
  raw.forEach((wi, i) => {
    const missing = REQUIRED_WI_FIELDS.filter((k) => !(k in (wi as object)));
    if (missing.length > 0) {
      throw new UnknownError(`Work Item 第 ${i} 项缺少字段 [${missing.join(", ")}]（身份不可确认，整体停止）`);
    }
    // 正文内嵌的 TFS attachment 图片在此并入附件列表，后续正文渲染与物化管线统一消费
    items.push(withInlineImages(wi as WorkItem));
  });
  const limit = cfg.sync.max_items_per_run ?? 50;
  if (items.length > limit) {
    log(`查询结果 ${items.length} 项，超过 max_items_per_run=${limit}，本次只处理前 ${limit} 项`);
    return items.slice(0, limit);
  }
  return items;
}

function buildMetadata(wi: WorkItem): Record<string, string> {
  const md: Record<string, string> = {
    source: "tfs",
    "tfs.id": String(wi.id),
    "tfs.type": String(wi.type),
    "tfs.url": String(wi.url),
    "tfs.changed_at": String(wi.changedDate),
  };
  // D4：回寄地址 = System.AssignedTo（"显示名 <WINNING\\账号>" 整串）；fields 缺失的旧契约查询不补
  const assignee = wi.fields?.["System.AssignedTo"];
  if (typeof assignee === "string" && assignee.trim()) md["tfs.assignee"] = assignee;
  return md;
}

/**
 * D4（bot 自动跑方案）：tfs.assignee（回寄地址）刷新判定纯函数。
 * 规则：① 查询未带 AssignedTo → 不动；② 现值为空 → 写入；③ 现值与目标同人 → 不动；
 * ④ 现值是 service account（bot 持有期痕迹）→ 跟随新 AssignedTo 更新；
 * ⑤ 现值已是人类 owner → 绝不覆盖（认领记账与回派的唯一依据，方案 §3.2）。
 * 返回 undefined = 不写；否则返回应写入的值。
 */
export function planAssigneeRefresh(current: string | undefined, desired: string | undefined, serviceAccount?: string): string | undefined {
  if (!desired) return undefined;
  if (!current) return desired;
  if (assigneeMatches(current, desired)) return undefined;
  if (serviceAccount && assigneeMatches(current, serviceAccount)) return desired;
  return undefined;
}

// ---------------------------------------------------------------------------
// D12（bot 自动跑方案 §10-D12）：人工作区标记→状态栏镜像（看板三栏，仅人工作区）
// ---------------------------------------------------------------------------

/** 镜像胎记 metadata 键：只有 sync 镜像会写；标消失/镜像失效时由 sync 摘除（摘自有键不算触碰执行事实）。
 *  同时是 D13 批准/驳回反向镜像（review）与答复镜像（question，待定问题收口守卫）的扫描键。 */
export const BOT_STATE_KEY = "tfs.bot_state";

/** 待定镜像 rev 水印（人侧展示方案 2026-12-03）：已镜像的【bot 待定】块 rev，幂等锚。
 *  标消失/镜像失效不摘（胎记生命周期归 BOT_STATE_KEY）；水印丢失 → 重发一条重复镜像，方向无害不修。 */
export const QUESTION_MIRRORED_KEY = "tfs.question_mirrored";

/** 水印值解析：正整数 rev 之外（缺失/脏值）一律 null = 从未镜像（重发一条重复镜像无害）。
 *  通用评论镜像水印（tfs.comments_mirrored）同规则解析，直接复用本函数。 */
export function parseQuestionMirroredRev(raw: string | undefined): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ---------------------------------------------------------------------------
// 通用 TFS 评论镜像（人侧影子收敛与可见性方案 2026-12-03 Drop 1）：planQuestionMirror 泛化。
// 人工作区 reconcile 把 bot 里程碑评论（【bot 】前缀全族，【bot 待定】由特例通道独占）增量
// 镜像为影子 Issue 评论【TFS 镜像】——人在影子内读到 bot 干到哪一步，全程不离开 Multica。
// ---------------------------------------------------------------------------

/** 通用评论镜像 rev 水印 metadata 键：增量扫描游标（只处理 rev > 水印的更新，含非里程碑——
 *  跳过即推进，不反复扫）。与 tfs.question_mirrored 双键并存（语义不同：后者锚"最新待定块 rev"
 *  用于换轮重发，本键锚游标推进），互不合并（方案 §3.4）。标消失/镜像失效不摘（胎记生命周期归
 *  BOT_STATE_KEY）；水印丢失 → 去重闸（镜像评论内嵌 TFS rev {n}）兜住，最坏重扫不重复发。 */
export const COMMENTS_MIRRORED_KEY = "tfs.comments_mirrored";

/** 【TFS 镜像】影子评论块标记：mirror-answer / mirror-approval 前缀排除的判定锚（防 self-loop，
 *  人工作区发帖身份 = owner 本人），不得改字面。与【TFS 待定镜像】同族不同字面——特例通道不动。 */
export const MIRROR_COMMENT_MARK = "【TFS 镜像】";

/** 镜像源前缀族：【bot 】全族里程碑评论（认领/待批/自动批准/自动批准生效/升级/熔断/激活/现场交接/
 *  待审……），不按作者过滤（人工作区无 service_account 键拿不到 bot 账号判据；前缀本身已是强信号，
 *  人写了也充其量多镜像一条噪音，方向无害——方案 §3.1）。 */
const BOT_COMMENT_PREFIX = "【bot ";

/** 镜像候选单条（rev 标注同时是崩溃重入去重锚与 self-loop 排除锚）。 */
export interface CommentMirrorItem { rev: number; author: string; at: string; lines: string[] }

export interface CommentsMirrorPlan {
  /** 待镜像里程碑评论（rev 升序，逐条发帖）。 */
  mirrors: CommentMirrorItem[];
  /** 本轮结束水印推进目标（本轮见过的最大 rev，含被过滤的非里程碑更新）；null = 不推进。 */
  nextWatermark: number | null;
}

/**
 * 通用评论镜像计划（纯函数）。双闸幂等：
 * ① 水印闸：只处理 rev > watermark 的增量；
 * ② 去重闸（崩溃重入兜底）：mirroredRevs = 已有【TFS 镜像】影子评论内嵌的 rev 集合，命中即跳过
 *   （水印丢失/脏水印场景最坏重扫不重复发）。
 * 过滤：updates 带 History 增量 ∧ 归一化首行以【bot 】开头 ∧ 非【bot 待定】（特例通道独占，§3.4）。
 * 水印推进到本轮见过的最大 rev（含被过滤/去重跳过的条目——跳过即推进，不反复扫）。
 */
export function planCommentsMirror(input: {
  updates: readonly WorkItemUpdate[];
  watermark: number | null;
  mirroredRevs: ReadonlySet<number>;
}): CommentsMirrorPlan {
  const mirrors: CommentMirrorItem[] = [];
  let maxRev = 0;
  for (const u of input.updates) {
    if (u.rev > maxRev) maxRev = u.rev;
    if (input.watermark !== null && u.rev <= input.watermark) continue;
    if (u.historyNew === undefined) continue;
    const lines = normalizeCommentLines(u.historyNew);
    const head = lines[0] ?? "";
    if (!head.startsWith(BOT_COMMENT_PREFIX)) continue;
    if (head.startsWith(OPEN_DECISIONS_MARK)) continue; // 【bot 待定】= question 特例通道独占
    if (input.mirroredRevs.has(u.rev)) continue;
    mirrors.push({ rev: u.rev, author: u.author, at: u.at, lines });
  }
  mirrors.sort((a, b) => a.rev - b.rev); // 逐条发帖按 rev 升序（updates 正常即升序，排序钉死纯函数契约）
  const base = input.watermark ?? 0;
  return { mirrors, nextWatermark: maxRev > base ? maxRev : null };
}

/** 【TFS 镜像】影子评论模板：标注行（rev/作者/时刻，兼去重锚与 self-loop 排除锚）+ 原文照搬
 * （HTML 归一化行，机器不猜语义，审计一致）。 */
export function buildMirrorComment(input: { rev: number; author: string; at: string; lines: readonly string[] }): string {
  return [
    `${MIRROR_COMMENT_MARK}TFS rev ${input.rev} · ${input.author} · ${input.at}`,
    "",
    ...input.lines,
  ].join("\n");
}

/** 【TFS 镜像】前缀判定（防 self-loop 核心防线，与 isQuestionMirrorComment 同构）。 */
export function isMirrorComment(content: string): boolean {
  return normalizeCommentLines(content)[0]?.startsWith(MIRROR_COMMENT_MARK) ?? false;
}

/** 镜像评论内嵌 rev 锚（buildMirrorComment 标注行是唯一来源，格式只许两端同步改）。 */
const MIRROR_REV_RE = /TFS rev (\d+)/;

/** 去重闸输入：从已有影子评论扫【TFS 镜像】块内嵌的 rev 集合（planMirrorAnswer mirroredIds 同款读法）。 */
export function extractMirroredRevs(comments: ReadonlyArray<{ content?: string }>): Set<number> {
  const revs = new Set<number>();
  for (const c of comments) {
    if (typeof c.content !== "string" || !isMirrorComment(c.content)) continue;
    const m = normalizeCommentLines(c.content)[0]?.match(MIRROR_REV_RE);
    if (m) revs.add(Number(m[1]));
  }
  return revs;
}

/** 胎记值 → 状态栏。hold 落自定义栏 `on_hold`（实施裁决 2026-11-27：看板三栏语义要求独立列，
 *  否掉 backlog+label 替代——hold 项滞留 backlog 列会丢"需要注意"栏语义；人工作区须预建该 status，
 *  未建时该项状态写失败 = 单项 failed 可见，不误写）。
 *  question（待定问题收口守卫 2026-12-02）落 in_review——人把待定项当待表态项看，与审批待批同栏。
 *  pr_review（PR 送审方案 2026-12-03）落自定义栏 `pr_review`（仿 on_hold 模式：人工作区须预建）。
 *  running（2026-12-08 停放哨兵）落 backlog——bot 持有期（TFS 带 multica:running）标消失后不放行
 *  影子回正常 triage：胎记改写 running、状态停在 backlog，人侧"含 tfs.bot_state 即免动"护栏继续生效；
 *  下一轮镜像标（如 pr_review）到达即按 set 迁移，running 标消失才摘哨兵。 */
const MIRROR_STATUS = { review: "in_review", question: "in_review", blocked: "blocked", hold: "on_hold", pr_review: "pr_review", running: "backlog" } as const;
type MirrorMark = keyof typeof MIRROR_STATUS;

/** 映射标清单，数组顺序即多标同在时的优先级：hold（人的刹车，最高权威）> question（等答复，与
 *  blocked 双标同在时更具体）> blocked（待人处理）> pr_review（待人审 PR）> review（待人批准）。
 *  blocked 必须压过 pr_review（PR 送审方案 §4）：PR abandoned 升级打 blocked 时若 pr_review 标残留，
 *  遮蔽会把"待人处理"信号盖成"待审"（escalate 已显式摘 pr_review，此处是双保险）。
 *  `multica:running` 不映射状态列，但参与停放哨兵（park）：标消失清态时若 running 仍在位，
 *  胎记改写为 running 而非摘除——bot 持有期人侧"含 tfs.bot_state 即免动"护栏不断档。 */
const MIRROR_TAGS: ReadonlyArray<readonly [MirrorMark, string]> = [
  ["hold", "multica:hold"],
  ["question", "multica:question"],
  ["blocked", "multica:blocked"],
  ["pr_review", "multica:pr_review"],
  ["review", "multica:review"],
];

/** 镜像判定所需的 Issue 最小事实（issue list 输出字段 + metadata）。 */
export interface MirrorIssue {
  status?: unknown;
  assignee_id?: unknown;
  metadata?: Record<string, string>;
}

export type StatusMirrorDecision =
  /** 拨状态（--no-start）+ 写胎记 */
  | { action: "set"; status: string; mark: MirrorMark }
  /** 标消失：拨回 backlog（--no-start）并摘胎记；park=true 时改写到 running 哨兵（bot 持有期停放） */
  | { action: "clear"; park?: boolean }
  /** 镜像失效（人动过状态/接管改派）或脏胎记：只摘自有胎记键，绝不碰状态 */
  | { action: "unmark"; reason: string }
  | { action: "none"; reason: string };

/**
 * D12 镜像判定纯函数。护栏（方案 §10-D12，宽护栏禁令见交接简报 §5）：
 * ① 永不映射 todo（启动键永远在人手里）；本函数输出状态仅 in_review/blocked/on_hold/pr_review/backlog
 *   ——终态 done 不经本函数，由调用侧「标消失 ∧ 终态白名单」分岔拨出（resolveClearTarget，2026-12-04 裁决）。
 * ② 只拨两种 Issue：处女影子（Owner=准入 Agent ∧ status=backlog）与镜像自立的态
 *   （胎记在位 ∧ status == 胎记对应栏）；人一旦准入/接管/手动拨态 → 永久停手（仅摘自有胎记键）。
 *   ⚠️ needs_human 原生 blocked（blocked + 准入 Agent + 无胎记）绝不碰——它等的是人不是标。
 * ③ 标消失 → clear（调用侧分岔：TFS 终态 → 拨 done 收口，否则拨回 backlog），允许一个同步周期滞后收敛。
 *    bot 持有期（multica:running 在位）clear 携带 park=true：胎记改写 running 哨兵而非摘除——
 *    否则清空胎记后人工把 Issue 拖回进行中会触发 Run/接管，且影子此后永久停止镜像。哨兵项每轮判
 *    none（零写入），running 标消失或镜像标到达时自愈迁移。
 * tags 为 undefined = 查询未带 fields（旧契约缺口）→ 一律不动，绝不错摘胎记。
 */
export function planStatusMirror(tags: readonly string[] | undefined, issue: MirrorIssue, intakeAgentId: string): StatusMirrorDecision {
  if (!tags) return { action: "none", reason: "查询未带 System.Tags（fields 契约缺口），镜像判定跳过" };
  const tagSet = new Set(tags.map((t) => t.toLowerCase())); // WIQL CONTAINS 整标匹配、大小写不敏感（A16）
  const target = MIRROR_TAGS.find(([, tag]) => tagSet.has(tag))?.[0];
  const status = String(issue.status ?? "");
  const ownerIsIntake = String(issue.assignee_id ?? "") === intakeAgentId;
  const rawMark = issue.metadata?.[BOT_STATE_KEY];
  const mark = rawMark != null && rawMark in MIRROR_STATUS ? (rawMark as MirrorMark) : undefined;

  if (rawMark != null && !mark) {
    // 自有键的非白名单脏值：摘除修复（不碰状态），下一轮按无胎记重新判定
    return { action: "unmark", reason: `胎记 ${BOT_STATE_KEY}=${rawMark} 非白名单值，摘除脏键` };
  }
  if (mark) {
    if (!ownerIsIntake) {
      return { action: "unmark", reason: "Owner 已非准入 Agent（人接管/改派），镜像永久停手，只摘胎记" };
    }
    if (status !== MIRROR_STATUS[mark]) {
      return { action: "unmark", reason: `镜像失效（status=${status || "空"} ≠ 胎记栏 ${MIRROR_STATUS[mark]}，人动过状态），只摘胎记不碰状态` };
    }
    // 镜像自立的态：允许随标迁移/消失收敛
    if (!target) {
      const runningNow = tagSet.has("multica:running");
      if (mark === "running") {
        // 停放哨兵：running 标仍在位 → 维持停放（零写入免 churn）；标消失 → 摘哨兵回正常 triage
        if (runningNow) return { action: "none", reason: "bot 持有期停放（tfs.bot_state=running 哨兵在位），无镜像标" };
        return { action: "clear" };
      }
      // bot 持有期标消失：状态拨 backlog 但胎记改写 running 哨兵（人侧免动护栏不断档，下轮镜像标到达即迁移）
      return runningNow ? { action: "clear", park: true } : { action: "clear" };
    }
    if (target === mark) return { action: "none", reason: `镜像已在目标态 ${MIRROR_STATUS[mark]}` };
    return { action: "set", status: MIRROR_STATUS[target], mark: target };
  }
  // 无胎记：仅处女影子可拨
  if (!target) return { action: "none", reason: "无镜像标且无胎记" };
  if (!ownerIsIntake) return { action: "none", reason: "Owner 非准入 Agent（人名下/已接管），镜像不碰" };
  if (status !== "backlog") {
    // needs_human 原生 blocked、人自己拨的 in_review 等：非处女影子，绝不拨
    return { action: "none", reason: `非处女影子（status=${status || "空"}），镜像不碰` };
  }
  return { action: "set", status: MIRROR_STATUS[target], mark: target };
}

/** 镜像决策的报告形态（结果 JSON / 日志共用）。 */
export function describeMirror(d: StatusMirrorDecision): string {
  switch (d.action) {
    case "set": return `set:${d.status}`;
    case "clear": return d.park ? "clear:park" : "clear:backlog";
    case "unmark": return "unmark";
    default: return "none";
  }
}

/** 镜像落写操作（纯函数，applyStatusMirror 只做执行；单测钉死次序与 park/unmark 分岔）。
 *  2026-12-08 回归：1.4.23 park 哨兵在 apply 层曾被一条遗留的无条件摘键抹掉（写入即删），
 *  unmark 分支同时丢失——故把操作序列提出来独立可测。 */
export type StatusMirrorWrite =
  | { op: "status"; status: string }
  | { op: "mark"; mark: MirrorMark }
  | { op: "delete_mark" };

export function statusMirrorWrites(decision: StatusMirrorDecision): StatusMirrorWrite[] {
  switch (decision.action) {
    case "set":
      // 先写胎记再拨状态（崩溃窗口两周期自愈；反序会留"无胎记的 in_review"）
      return [{ op: "mark", mark: decision.mark }, { op: "status", status: decision.status }];
    case "clear":
      // 先拨回 backlog 再改写/摘胎记；park 时胎记改写 running 哨兵（不得再摘）
      return [{ op: "status", status: "backlog" },
        decision.park ? { op: "mark", mark: "running" } : { op: "delete_mark" }];
    case "unmark":
      return [{ op: "delete_mark" }];
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// 胎记孤儿清扫（人侧影子收敛与可见性方案 2026-12-03 Drop 2）：reconcile 主循环只迭代 WIQL
// （AssignedTo=@me）结果，项指派给 bot 即离开查询视野，影子冻结成僵尸。sweep 步对带
// tfs.bot_state 胎记但本轮 WIQL 未覆盖的影子 Issue 按 tfs.id 直读 TFS 项做收敛（§5）。
// ---------------------------------------------------------------------------

/** TFS 终态白名单（本地化 + 英文原值；不在名单 = 非终态，不猜）。 */
export const TERMINAL_TFS_STATES: ReadonlySet<string> = new Set(["已解决", "已关闭", "已移除", "Resolved", "Closed", "Removed", "Done", "已完成"]);

/** 标消失分岔（2026-12-04 裁决：「标消失 ∧ TFS 终态 → done」替代「一律拨回 backlog」）：
 *  终态白名单命中 → done；非终态 / state 缺失（fail-closed）→ backlog。主循环 clear 分支与
 *  孤儿清扫共用同一判定，两条收敛路径落点永不漂移。 */
export function resolveClearTarget(tfsState: string): "done" | "backlog" {
  return TERMINAL_TFS_STATES.has(tfsState) ? "done" : "backlog";
}

// ---------------------------------------------------------------------------
// 独立 Bug 收口（2026-12-09）：交付完成评论信号 + 处女影子终态兜底。
// 背景：独立 Bug 的 TFS 父项按裁决保持「活动」、交付完成评论又从未带【bot 】前缀，
// 而人侧「标消失」收口要求镜像标存在且 TFS 终态——送审前的 running 不是镜像标、评论镜像
// 又需胎记在位，导致交付完成后影子无信号、永久停在 backlog（MULT-9/10 实证）。
// 解法：① writeback 的 Bug 交付完成评论首行补【bot 交付完成】标记，人侧认它为确定性收口信号
// 把影子拨 done 并镜像该块；② 处女影子（无胎记）在 TFS 终态时兜底拨 done（人工验收关单）。
// 两条规则均仅对 tfs.type=Bug 生效，需求（Requirement/需求）链路零变化。
// ---------------------------------------------------------------------------

/** 独立 Bug 交付完成里程碑标记（只由 tfs writeback 的 Bug 直交付分支写入；
 *  需求收口评论不带本标记——这是人侧把 Bug 与需求信号解耦的判据）。 */
export const BUG_DELIVERY_MARK = "【bot 交付完成】";

/** Bug 交付完成信号 rev 水印（人侧影子）：已消费的【bot 交付完成】块 rev，幂等锚。
 *  与 tfs.comments_mirrored 分离（后者是通用镜像游标，语义不同不合并）。 */
export const BUG_DELIVERY_MIRRORED_KEY = "tfs.delivery_mirrored";

export type BugShadowDoneDecision =
  /** 交付完成评论信号：拨 done + 镜像该块（跨崩溃重入按 rev 水印/去重锚幂等）。 */
  | { action: "done"; via: "comment"; rev: number; author: string; at: string; lines: string[] }
  /** 处女影子终态兜底：TFS 已终态（人工验收关单），拨 done + 终态说明评论。 */
  | { action: "done"; via: "terminal"; tfsState: string }
  | { action: "none"; reason: string };

/**
 * 独立 Bug 影子收口判定（纯函数）。护栏：
 * ① 只对 `tfs.type=Bug` 的 Issue 生效（需求链路零变化）；
 * ② bot 在飞（`multica:running`）或升级/阻塞（`multica:blocked`）不收口——交付语义优先落空；
 * ③ 只拨处女影子（无胎记 ∧ status=backlog ∧ Owner=准入 Agent）与镜像自立的态
 *    （胎记在位且 status == 胎记栏）；人动过状态/接管改派 → 永不收口（与 planStatusMirror 同款护栏）；
 * ④ 评论信号：updates 中归一化首行以【bot 交付完成】开头且 rev > 水印的**最新**块；
 *   updates 缺省（本轮未读取）时只做终态判定，不猜评论；
 * ⑤ 处女影子终态兜底：`resolveClearTarget` 白名单命中 → done（非终态不回 backlog，交现有镜像语义）。
 */
export function planBugShadowDone(input: {
  metadata: Record<string, string>;
  tags: readonly string[] | undefined;
  issue: { status?: unknown; assignee_id?: unknown };
  intakeAgentId: string;
  tfsState: string;
  /** TFS updates（本轮未读取时缺省 → 只做终态判定）。 */
  updates?: readonly WorkItemUpdate[];
}): BugShadowDoneDecision {
  if (String(input.metadata["tfs.type"] ?? "").toLowerCase() !== "bug") {
    return { action: "none", reason: "非 Bug 类型（需求链路不适用 Bug 收口规则）" };
  }
  if (!input.tags) return { action: "none", reason: "查询未带 System.Tags，Bug 收口判定跳过" };
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  if (tagSet.has("multica:running")) return { action: "none", reason: "bot 在飞（multica:running 在位），不收口" };
  if (tagSet.has("multica:blocked")) return { action: "none", reason: "升级/阻塞态优先（multica:blocked 在位），不收口" };

  const status = String(input.issue.status ?? "");
  if (status === "done") return { action: "none", reason: "影子已 done" };
  if (String(input.issue.assignee_id ?? "") !== input.intakeAgentId) {
    return { action: "none", reason: "Owner 非准入 Agent（人接管/已改派），永不收口" };
  }
  const rawMark = input.metadata[BOT_STATE_KEY];
  if (rawMark != null) {
    const mirroredStatus = rawMark in MIRROR_STATUS ? MIRROR_STATUS[rawMark as MirrorMark] : undefined;
    if (mirroredStatus === undefined || status !== mirroredStatus) {
      return { action: "none", reason: `镜像失效（胎记=${rawMark} / status=${status || "空"}），不收口` };
    }
  } else if (status !== "backlog") {
    return { action: "none", reason: `非处女影子（status=${status || "空"}），不收口` };
  }

  // 信号一：交付完成里程碑评论（最新一条未消费块；rev 水印幂等）
  if (input.updates) {
    const watermark = parseQuestionMirroredRev(input.metadata[BUG_DELIVERY_MIRRORED_KEY]) ?? 0;
    let latest: { rev: number; author: string; at: string; lines: string[] } | null = null;
    for (const u of input.updates) {
      if (u.rev <= watermark || u.historyNew === undefined) continue;
      const lines = normalizeCommentLines(u.historyNew);
      if (!(lines[0] ?? "").startsWith(BUG_DELIVERY_MARK)) continue;
      if (latest === null || u.rev > latest.rev) latest = { rev: u.rev, author: u.author, at: u.at, lines };
    }
    if (latest) return { action: "done", via: "comment", ...latest };
  }
  // 信号二：处女影子终态兜底（人工验收关单；存量无前缀评论亦靠此覆盖）
  if (resolveClearTarget(input.tfsState) === "done") {
    return { action: "done", via: "terminal", tfsState: input.tfsState };
  }
  return { action: "none", reason: "无交付完成评论且 TFS 非终态" };
}

/** Bug 收口决策的报告形态（结果 JSON / 日志共用）。 */
export function describeBugDone(d: BugShadowDoneDecision): string {
  return d.action === "done" ? `done:${d.via}` : "none";
}

export type OrphanSweepDecision =
  /** 镜像标仍在位：继续跟随——复用 planStatusMirror 判定拨态 + 评论镜像跑增量（bot 持有期进展可见） */
  | { action: "follow"; mirror: StatusMirrorDecision }
  /** 标消失 ∧ AssignedTo=本人：本轮结束即回主查询视野，主循环既有语义接管，sweep 不动 */
  | { action: "return"; reason: string }
  /** 标消失 ∧ AssignedTo≠本人 ∧ TFS 终态：拨 done + 摘胎记 + 【TFS 镜像】终态说明评论 */
  | { action: "done"; tfsState: string }
  /** 标消失 ∧ AssignedTo≠本人 ∧ 非终态：拨回 backlog + 摘胎记（park=true 时胎记改写 running 哨兵） */
  | { action: "clear"; park?: boolean }
  /** 镜像失效/脏胎记：只摘自有胎记键，绝不碰状态（护栏与主循环同款，零放宽） */
  | { action: "unmark"; reason: string }
  | { action: "none"; reason: string };

/**
 * 孤儿收敛判定（纯函数，方案 §5.3 收敛表）。护栏复用：拨态/摘键判定直接调 planStatusMirror
 * 同一纯函数（§5.4：永不映射 todo；只拨处女影子与镜像自立的态；人动过即永久停手只摘胎记；
 * 脏胎记摘键修复），本函数只补 planStatusMirror 覆盖不了的三态分岔（return/done/clear）——
 * planStatusMirror 对标消失的镜像自立项一律给 clear（拨回 backlog），孤儿场景按 TFS 侧
 * AssignedTo 与终态细化。
 */
export function planOrphanSweep(input: {
  /** TFS 直读的 tags（undefined = 读取未带字段，fail-closed 不动） */
  tags: readonly string[] | undefined;
  /** TFS 直读的 System.State */
  tfsState: string;
  /** TFS 直读的 System.AssignedTo */
  assignedTo: string | null | undefined;
  /** 影子 metadata tfs.assignee（人类 owner 回寄地址） */
  returnTo: string | undefined;
  issue: MirrorIssue;
  intakeAgentId: string;
}): OrphanSweepDecision {
  const mirror = planStatusMirror(input.tags, input.issue, input.intakeAgentId);
  if (!input.tags) return { action: "none", reason: "TFS 读取未带 System.Tags，fail-closed 不动" };
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  if (MIRROR_TAGS.some(([, tag]) => tagSet.has(tag))) return { action: "follow", mirror };
  // 镜像标已消失：planStatusMirror 的护栏判定先行（unmark/none 原样采纳）
  if (mirror.action === "unmark") return { action: "unmark", reason: mirror.reason };
  if (mirror.action !== "clear") {
    return { action: "none", reason: mirror.action === "none" ? mirror.reason : `镜像标消失但护栏判 ${describeMirror(mirror)}，不动` };
  }
  // 镜像自立的态（胎记在位 ∧ status == 胎记栏），按 TFS 侧现状三态分岔
  if (input.returnTo && assigneeMatches(input.assignedTo, input.returnTo)) {
    return { action: "return", reason: "标消失 ∧ AssignedTo=本人，本轮结束即回主查询视野，sweep 不动" };
  }
  if (resolveClearTarget(input.tfsState) === "done") return { action: "done", tfsState: input.tfsState };
  // bot 持有期（running 标在位）→ 停放哨兵，护栏与主循环同款
  return tagSet.has("multica:running") ? { action: "clear", park: true } : { action: "clear" };
}

/**
 * HTML → 可读文本（确定性转换，非语义理解）：br/块级闭合标签 → 换行，剥离其余标签，
 * 解码常见实体（&amp; 必须最后解码），压缩空行。原始 HTML 保留在 TFS 侧，Issue 正文
 * 是可读投影（validation/workitem/README.md §6.1：按展示需要另行生成可读文本）。
 * <img> 在剥标签前转占位：TFS attachment 内嵌图指向附件段（由 withInlineImages 物化），
 * 外链图保留原 URL，均不做文件名回填以保持确定性。
 */
function htmlToText(html: string): string {
  return html
    .replace(/<img\b[^>]*?\bsrc="([^"]+)"[^>]*>/gi, (_m, src: string) =>
      TFS_ATTACHMENT_URL_RE.test(src) ? "[图片: 见附件段]" : `[图片: ${src}]`)
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** U+FFFD 替换字符计数（validation/workitem/README.md §5：源返回可能自带乱码，只标注不猜字修正）。 */
function countReplacementChars(s: string): number {
  // 用 charCodeAt 而非字面量/正则转义，避免 U+FFFD 字符本身在源码中被编辑器吞掉
  let n = 0;
  for (const ch of s) if (ch.charCodeAt(0) === 0xfffd) n++;
  return n;
}

function fieldText(wi: WorkItem, field: string): { kind: "missing_fields" | "empty" | "ok"; text: string } {
  if (!wi.fields) return { kind: "missing_fields", text: "（查询结果未含 fields——查询命令需升级为含 fields/attachments 契约的 tfs-cli query 后重跑本同步补齐）" };
  const v = wi.fields[field];
  if (typeof v !== "string" || v.trim() === "") return { kind: "empty", text: "（空）" };
  return { kind: "ok", text: htmlToText(v) };
}

/** 已知内容字段全集（正文投影、乱码统计、内嵌图片提取都以此为界）。
 *  顺序即缺省渲染顺序；新增字段时三处语义自动覆盖。
 *  Microsoft.VSTS.CMMI.Symptom（症状）不列入：该字段常残留复制模板/旧 Bug 内容，
 *  按约定从 Issue 正文投影、乱码统计与内嵌图片物化中整体过滤。 */
const KNOWN_CONTENT_FIELDS = [
  { field: "System.Description", label: "需求详细信息" },
  { field: "Winning.Demand.Analysis", label: "需求分析" },
  { field: "Microsoft.VSTS.TCM.ReproSteps", label: "重现步骤" },
] as const;

/** 各工作项类型的主投影字段：无论是否为空都渲染小节（保留"（空）"占位语义）。
 *  TFS 本地化类型名中 "Bug" 不本地化；需求/任务等未登记类型走缺省，保持既有行为。 */
const PRIMARY_FIELDS_BY_TYPE: Record<string, readonly string[]> = {
  Bug: ["Microsoft.VSTS.TCM.ReproSteps"],
};
const DEFAULT_PRIMARY_FIELDS: readonly string[] = ["System.Description", "Winning.Demand.Analysis"];

/** 正文投影小节：类型主字段（含空占位）+ 主字段之外非空的已知内容字段（兜底防丢内容）。 */
function contentSections(wi: WorkItem): Array<{ field: string; label: string; text: string }> {
  const primaryNames = PRIMARY_FIELDS_BY_TYPE[wi.type] ?? DEFAULT_PRIMARY_FIELDS;
  const sections: Array<{ field: string; label: string; text: string }> = [];
  for (const f of KNOWN_CONTENT_FIELDS) {
    if (!(primaryNames as readonly string[]).includes(f.field)) continue;
    sections.push({ field: f.field, label: f.label, text: fieldText(wi, f.field).text });
  }
  for (const f of KNOWN_CONTENT_FIELDS) {
    if ((primaryNames as readonly string[]).includes(f.field)) continue;
    const t = fieldText(wi, f.field);
    if (t.kind === "ok") sections.push({ field: f.field, label: f.label, text: t.text });
  }
  return sections;
}

/** TFS attachment API 的 URL 特征（内嵌图片物化只认此类，外链图不下载）。
 *  两种实际形态（2026-11-10 实测）：
 *  `.../_apis/wit/attachments/{guid}?fileName=x.png`（GUID 在路径段）与
 *  `.../_apis/wit/attachments?FileNameGUID={guid}&FileName=x.png`（GUID 在查询串，无路径段）。 */
const TFS_ATTACHMENT_URL_RE = /\/_apis\/wit\/attachments(?:\/|\?|$)/i;

/** 从内容字段 HTML 提取内嵌的 TFS attachment 图片，视同 AttachedFile 并入附件管线。
 *  src 中的 HTML 实体（&amp;）先解码：TFS 富文本把查询串里的 & 转义存储（2026-11-10 实测），
 *  不解码会导致下载 URL 与 fileName 参数解析双双失真。 */
function extractInlineImages(html: string): WorkItemAttachment[] {
  const out: WorkItemAttachment[] = [];
  for (const m of html.matchAll(/<img\b[^>]*?\bsrc="([^"]+)"[^>]*>/gi)) {
    const url = m[1].replace(/&amp;/gi, "&");
    if (!TFS_ATTACHMENT_URL_RE.test(url)) continue;
    const fileName = url.match(/[?&]fileName=([^&]+)/i);
    const guid = url.match(/attachments\/([0-9a-f-]+)/i) ?? url.match(/[?&]FileNameGUID=([^&]+)/i);
    out.push({
      url,
      name: fileName ? decodeURIComponent(fileName[1]) : `inline-image-${(guid?.[1] ?? "unknown").slice(0, 8)}`,
      comment: "（正文内嵌）",
    });
  }
  return out;
}

/** 内嵌图片并入附件列表：与 relations 的 AttachedFile 按 URL 去重（同图只物化一次）。 */
function withInlineImages(wi: WorkItem): WorkItem {
  if (!wi.fields) return wi;
  const inline: WorkItemAttachment[] = [];
  for (const { field } of KNOWN_CONTENT_FIELDS) {
    const v = wi.fields[field];
    if (typeof v === "string") inline.push(...extractInlineImages(v));
  }
  if (inline.length === 0) return wi;
  const byUrl = new Map<string, WorkItemAttachment>();
  for (const a of wi.attachments ?? []) byUrl.set(a.url, a);
  for (const a of inline) if (!byUrl.has(a.url)) byUrl.set(a.url, a);
  return { ...wi, attachments: [...byUrl.values()] };
}

/** 附件映射：tfs 附件 URL → Multica 副本。正文即映射的内存形态。 */
interface AttachmentEntry { name: string; multicaUrl: string | null }
type AttachmentMap = Map<string, AttachmentEntry>;

/** 附件段格式行（渲染器与解析器同源，格式只许从这里两端同步改）：
 *  `- <name> — [TFS 原始](<tfsUrl>) / [Multica 副本](<multicaUrl>)`（副本可缺省） */
function renderAttachmentLine(name: string, tfsUrl: string, multicaUrl: string | null, comment?: string | null): string {
  const base = `- ${name} — [TFS 原始](${tfsUrl})`;
  const copy = multicaUrl ? ` / [Multica 副本](${multicaUrl})` : "";
  return base + copy + (comment ? `（备注：${comment}）` : "");
}

function buildIssueBody(wi: WorkItem, attachMap?: AttachmentMap): string {
  // TFS 原始上下文写入 Issue 正文；不含任何本项目流程规则。
  const lines = [
    "## Source Requirement（TFS 原始事实）",
    "",
    `- TFS Work Item: ${wi.id}`,
    `- Type: ${wi.type}`,
    `- State: ${wi.state}`,
    `- URL: ${wi.url}`,
    `- Changed: ${wi.changedDate}`,
    "",
    "## Title",
    "",
    String(wi.title),
    "",
  ];

  const sections = contentSections(wi);
  for (const s of sections) {
    lines.push(`## ${s.label}（${s.field}）`, "", s.text, "");
  }

  lines.push("## 附件");
  lines.push("");
  if (!wi.attachments) {
    lines.push("（查询结果未含 attachments——同 fields 契约缺口）");
  } else if (wi.attachments.length === 0) {
    lines.push("（无附件）");
  } else {
    for (const a of wi.attachments) {
      const name = a.name ?? "（未命名附件）";
      const mapped = attachMap?.get(a.url);
      lines.push(renderAttachmentLine(mapped?.name ?? name, a.url, mapped?.multicaUrl ?? null, a.comment));
    }
  }
  lines.push("");

  // 乱码标注（不自动猜字修正，交 Workitem Analyst 核实）：覆盖全部实际渲染的内容字段
  const mojibake = sections.reduce((n, s) => {
    const raw = wi.fields?.[s.field];
    return n + (typeof raw === "string" ? countReplacementChars(raw) : 0);
  }, 0);
  if (mojibake > 0) {
    lines.push(`> ⚠ 源字段含 ${mojibake} 处 U+FFFD 替换字符（TFS 源数据乱码，未做猜字修正，以 TFS 原文为准）。`);
    lines.push("");
  }
  return lines.join("\n");
}

/** 从既有正文重建附件映射（正文即映射）。识别三种行：
 *  1. 本版格式行（含/不含 Multica 副本链接）；
 *  2. 旧版清单行 `- name — <url>`（2026-10-28 初版遗产，视为已识别但未物化）；
 *  3. 任意位置的裸引用（`![name](url)` 或旧式 `!file[name](url)`）——上传成功但正文未及重写的崩溃遗留，按文件名认领。 */
function parseAttachmentMap(body: string): { map: AttachmentMap; bareRefs: Array<{ name: string; url: string }> } {
  const map: AttachmentMap = new Map();
  const bareRefs: Array<{ name: string; url: string }> = [];
  // TFS 正文可能为 CRLF：逐行剥 \r，避免下游 $ 锚定正则失配（2026-11-03 CRLF 同类排查）
  for (const line of body.split("\n").map((l) => l.replace(/\r$/, ""))) {
    const mNew = line.match(/^- (.+?) — \[TFS 原始\]\((\S+)\)(?: \/ \[Multica 副本\]\((\S+)\))?/);
    if (mNew) { map.set(mNew[2], { name: mNew[1], multicaUrl: mNew[3] ?? null }); continue; }
    const mOld = line.match(/^- (.+?) — (https?:\/\/\S+?)(?:（备注：.*）)?$/);
    if (mOld) { map.set(mOld[2], { name: mOld[1], multicaUrl: null }); continue; }
    const mBare = line.match(/^!(?:file)?\[(.+?)\]\((\S+)\)$/);
    if (mBare) bareRefs.push({ name: mBare[1], url: mBare[2] });
  }
  return { map, bareRefs };
}

/** 平台上传附件后在正文尾部追加的引用形态（2026-11-10 实测为图片语法 `![name](url)`；
 *  早期契约为 `!file[name](url)`，两种都识别）。 */
const ATTACH_REF_RE = /!(?:file)?\[.+?\]\((\S+)\)/g;

/** 附件物化：当前 TFS 附件中未物化（映射缺失或无副本链接）的 → tfs-cli 下载 → issue update
 *  --attachment 上传 → 从返回正文识别新副本 URL 记入映射。平台不去重，命中映射的绝不重传。
 *  返回映射与是否有物化变化。崩溃遗留裸引用按文件名认领；同名歧义 → UNKNOWN（交人工）。 */
function syncAttachments(
  client: MulticaClient,
  tfsCliPrefix: string[] | null,
  issueId: string,
  wi: WorkItem,
  existingBody: string,
): { map: AttachmentMap; changed: boolean } {
  const { map, bareRefs } = parseAttachmentMap(existingBody);
  const current = wi.attachments ?? [];
  let changed = false;
  // lastBody 随每次上传返回更新；新副本识别 = 上传后正文 !file 引用 − 上传前正文 !file 引用
  let lastBody = existingBody;

  // 1. 崩溃遗留裸引用认领：按文件名匹配"已识别但未物化"（含旧版清单行）的当前 TFS 附件；
  //    同名歧义（多个不同 TFS 附件同名）→ UNKNOWN；同一附件多条裸引用 → 认领首条，其余随重写清除
  for (const ref of bareRefs) {
    const candidates = current.filter((a) => (a.name ?? "") === ref.name && !map.get(a.url)?.multicaUrl);
    if (candidates.length === 1) {
      map.set(candidates[0].url, { name: ref.name, multicaUrl: ref.url });
      changed = true;
      log(`attachment adopted from bare ref: ${ref.name}`);
    } else if (candidates.length > 1) {
      throw new UnknownError(`崩溃遗留附件引用 ![${ref.name}] 命中 ${candidates.length} 个同名 TFS 附件，无法认领（交人工核对）`);
    }
    // 0 个候选：已认领过/与当前 TFS 附件无关（如人工上传），重写正文时清除引用，平台附件本体保留
  }

  // 2. 未物化的当前 TFS 附件 → 下载 + 上传
  const pending = current.filter((a) => !map.get(a.url)?.multicaUrl);
  if (pending.length > 0 && !tfsCliPrefix) {
    throw new UnknownError("存在待物化附件，但无法从 tfs.query_command 推导 tfs-cli 前缀（缺少 query 子命令段）");
  }
  const dlDir = join(tmpdir(), `tfs-sync-att-${process.pid}-${issueId}`);
  mkdirSync(dlDir, { recursive: true });
  try {
    for (const a of pending) {
      const dl = runJson(
        [...(tfsCliPrefix as string[]), "workitem", "download-attachment", "--url", a.url, "--out", dlDir,
         ...(a.name ? ["--name", a.name] : [])],
        `下载附件(${a.url})`,
      ) as { path?: string; name?: string; error?: string };
      // tfs-cli 的确定性失败（如 404 FailError）以 exit 2 + JSON {error} 返回，runJson 对
      // exit 2 按成功解析——不校验会把 {error} 当下载结果，随后 --attachment undefined
      // 以无关错误失败（2026-12-09 MULT-42 实证）。这里按 path 事实判定，如实报下载失败。
      if (!dl || typeof dl.path !== "string" || !dl.path) {
        throw new UnknownError(`下载附件失败(${a.url}): ${dl?.error ?? "下载命令未返回 path"}`);
      }
      const attName = a.name ?? dl.name ?? "attachment";
      const knownRefs = new Set([...lastBody.matchAll(ATTACH_REF_RE)].map((m) => m[1]));
      const updated = client.uploadAttachment(issueId, dl.path);
      lastBody = String(updated.description ?? "");
      const fresh = [...lastBody.matchAll(ATTACH_REF_RE)].map((m) => m[1]).filter((u) => !knownRefs.has(u));
      if (fresh.length !== 1) {
        throw new UnknownError(`上传附件 ${attName} 后正文新增 !file 引用数=${fresh.length}（期望 1），副本身份不可确认`);
      }
      map.set(a.url, { name: attName, multicaUrl: fresh[0] });
      changed = true;
      log(`attachment materialized: ${attName} -> ${fresh[0]}`);
    }
  } finally {
    try { rmSync(dlDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  return { map, changed };
}

interface IssueRecord {
  id: string | number;
  metadata?: Record<string, string>;
  description?: string;
  [key: string]: unknown;
}

export interface ActivationResult {
  mode: "status-with-start" | "status-then-wake-leader";
  wake_deduped: boolean;
  wake_comment_id?: string;
  /** wake_via=comment_trigger：本次调用前新建的顶层评论已由平台 comment-trigger 拉起队长 Run，
   *  未再发【bot 激活】评论（P0-2 单次唤醒）。 */
  wake_via?: "comment" | "comment_trigger";
}

export interface ActivationOptions {
  /** 调用前已新建顶层评论（平台会直接触发 Squad Leader Run）→ Squad 持有场景省略【bot 激活】评论。 */
  commentTriggered?: boolean;
}

/** multica CLI 封装。flag 已对照 0.6.1 核验；升级 CLI 版本后须复核。 */
export class MulticaClient {
  private client: SharedMulticaClient;
  private project: string;
  private intakeAgent: string;
  private intakeAgentId: string | null = null;

  constructor(cfg: SyncConfig) {
    const mc = cfg.multica;
    // 不显式指定工作区时 CLI 落到默认 profile 工作区，可能静默读错工作区
    this.client = new SharedMulticaClient({
      multica_cli: mc.cli ?? "multica",
      multica_profile: mc.multica_profile,
      multica_server_url: mc.multica_server_url,
      workspace_id: mc.workspace_id,
      tfs_cli: [],
    });
    this.project = mc.project;
    this.intakeAgent = mc.intake_agent;
  }

  private ws(): string[] {
    return this.client.ws();
  }

  /** stdin 形态透传（issue create --description-stdin；多行正文不经 argv）。 */
  runStdin(args: string[], what: string, stdin: string): unknown {
    return this.client.runStdin(args, what, stdin);
  }

  /** 使用当前 Workspace 中唯一的 Wayfinder Agent ID，避免名称漂移后静默派错人。 */
  resolveIntakeAgentId(): string {
    if (this.intakeAgentId) return this.intakeAgentId;
    const out = this.client.run(["agent", "list", ...this.ws(), "--output", "json"], "读取准入 Agent") as Array<{ id?: string; name?: string }>;
    if (!Array.isArray(out)) throw new UnknownError("Agent list 结果不可识别");
    const hits = out.filter((a) => a.name === this.intakeAgent && a.id);
    if (hits.length !== 1) throw new UnknownError(`准入 Agent ${this.intakeAgent} 未唯一登记（匹配数=${hits.length}）`);
    this.intakeAgentId = String(hits[0].id);
    return this.intakeAgentId;
  }

  /** 只有本次创建且未完成初始化的 Issue 才可走受控恢复。 */
  private checkIntakeReady(issueId: string, wi: WorkItem): IssueRecord {
    const actual = this.client.getIssue(issueId) as IssueRecord;
    const meta = actual.metadata ?? {};
    const expected = buildMetadata(wi);
    const missing = Object.entries(expected).filter(([key, value]) => meta[key] !== value).map(([key]) => key);
    if (meta["tfs.intake_pending"] !== "true" || meta["tfs.body_at"] !== String(wi.changedDate) || missing.length > 0) {
      throw new UnknownError(`Issue ${issueId} 的 TFS 来源尚未完整回读（缺失/不一致：${missing.join(",") || "pending/body_at"}）`);
    }
    if (String(actual.assignee_id ?? "") !== this.resolveIntakeAgentId()) {
      throw new UnknownError(`Issue ${issueId} 的 Owner 已变化，停止自动收口`);
    }
    return actual;
  }

  /** 初始化完成收口：回读身份与 Owner 后清除 pending 标记，Issue 保持 backlog 停放，
   *  不做状态激活（准入由 Human Mention 触发）；todo 视为人工已提前处理，兼容放行。 */
  finalizeIntake(issueId: string, wi: WorkItem): { status: string } {
    const before = this.checkIntakeReady(issueId, wi);
    if (before.status !== "backlog" && before.status !== "todo") {
      throw new UnknownError(`Issue ${issueId} 不在可收口的 backlog/todo 状态（${String(before.status)}）`);
    }
    this.client.deleteMetadata(issueId, "tfs.intake_pending");
    const after = this.client.getIssue(issueId) as IssueRecord;
    if (String(after.assignee_id ?? "") !== this.resolveIntakeAgentId()) {
      throw new UnknownError(`Issue ${issueId} 收口后 Owner 未能回读为 Wayfinder，需人工核对`);
    }
    return { status: String(after.status) };
  }

  /** 按 metadata tfs.id 查找既有 Delivery Issue。返回 null 表示不存在。 */
  findByTfsId(tfsId: string): IssueRecord | null {
    // 实测（0.6.1，2026-10-14）：--metadata 走 pflag StringSlice（CSV 解析），
    // 裸双引号报 bare " in non-quoted-field；正确形式是 CSV 全引用：
    //   "tfs.id=""256462"""  →  解析出 tfs.id="256462"（双引号强制 string 匹配，
    //   与 metadata set --type string 的存储类型对齐；不带引号会按 number 嗅探、匹配不上）。
    const out = this.client.run(
      ["issue", "list",
       "--project", this.project,
       "--metadata", `"tfs.id=""${tfsId}"""`,
       ...this.ws(),
       "--output", "json"],
      `查找 Issue(tfs.id=${tfsId})`,
    );
    const issues: IssueRecord[] = Array.isArray(out)
      ? out
      : ((out as { issues?: IssueRecord[] }).issues ?? []);
    if (issues.length > 1) {
      throw new UnknownError(`tfs.id=${tfsId} 命中 ${issues.length} 个 Issue，身份不唯一`);
    }
    return issues[0] ?? null;
  }

  /** D3（bot 自动跑方案）：准入激活——置 todo 并携带启动信号（Run 随之启动）。
   *  与同步路径的 --no-start 约定相反，这是本方法存在的全部理由；
   *  启动结果不确定时抛 UnknownError（run-start-unconfirmed），调用方禁止自动重发。
   *  DL-1：带 wakeKey 时事件键幂等（已记账/已有带标记评论 → 不再重复写状态启动）。 */
  activate(issueId: string, wakeKey?: string): ActivationResult {
    if (wakeKey) {
      const meta = this.getIssueMetadata(issueId);
      if (hasWakeEvent(meta[WAKE_LEDGER_KEY], wakeKey)) {
        return { mode: "status-with-start", wake_deduped: true };
      }
    }
    this.client.setStatusWithStart(issueId, "todo", `Issue ${issueId} 准入激活`);
    if (wakeKey) {
      const meta = this.getIssueMetadata(issueId);
      this.client.setMetadata(issueId, WAKE_LEDGER_KEY, appendWakeEvent(meta[WAKE_LEDGER_KEY], wakeKey));
    }
    return { mode: "status-with-start", wake_deduped: false };
  }

  /** Squad 队长解析（Squad 持有项的唤醒目标）：`squad get` 的 leader_id 是唯一权威。
   *  leader_id 缺失 → UnknownError 停手不猜；显示名取不到时仅影响评论展示文本。 */
  resolveSquadLeader(squadId: string): { id: string; name: string } {
    const out = this.client.run(
      ["squad", "get", squadId, ...this.ws(), "--output", "json"],
      `读取 Squad(${squadId})`,
      { transient: true },
    ) as Record<string, unknown>;
    const leaderId = String(out?.leader_id ?? "");
    if (!leaderId) throw new UnknownError(`Squad ${squadId} 未返回 leader_id，唤醒目标不可考，停手不猜`);
    const name = this.client.listAgents().find((a) => String(a.id ?? "") === leaderId)?.name;
    return { id: leaderId, name: name && name.trim() ? name : "Squad 队长" };
  }

  /** 按 Owner 类型选择启动原语（2026-12-01 真机实证）：
   *  - agent/member 持有：置 todo 携带启动信号（平台按状态写派 Run）；
   *  - Squad 持有：状态写不派队长 Run，且**对当前同值的指派是空操作**（10:14 实证：
   *    status --no-start + 同 squad assign 均 exit 0，runs 零新增、无 assignee_changed）。
   *    故 todo 以 --no-start 落位后，以 @mention 队长评论触发队长 Run（09:21 评论触发
   *    kind=comment / is_leader_task=true 已实证）。
   *  先解析队长再落写：队长不可考时不产生半截状态写。
   *  与 activate 同语义：任何启动结果不确定均抛 UnknownError，调用方禁止自动重发。 */
  activateWithOwner(
    issueId: string,
    owner: { ownerId?: string; ownerType?: string },
    note = "Issue 已回到 todo，请以当前事实重新评估阶段并续跑。",
    wakeKey?: string,
    opts: ActivationOptions = {},
  ): ActivationResult {
    const plan = planActivationStart(owner);
    if (wakeKey) {
      const meta = this.getIssueMetadata(issueId);
      if (hasWakeEvent(meta[WAKE_LEDGER_KEY], wakeKey)) {
        return { mode: plan.mode, wake_deduped: true };
      }
      // 半截失败恢复：唤醒评论已落但账本未写 → 补齐账本并跳过重复唤醒（不重复写状态）。
      const existing = findWakeComment(this.client.listComments(issueId), wakeKey);
      if (existing) {
        this.client.setMetadata(issueId, WAKE_LEDGER_KEY, appendWakeEvent(meta[WAKE_LEDGER_KEY], wakeKey));
        return { mode: plan.mode, wake_deduped: true, ...(typeof existing.id === "string" ? { wake_comment_id: existing.id } : {}) };
      }
    }
    if (plan.mode === "status-then-wake-leader") {
      // P0-2：本次调用前新建的顶层评论已由平台 comment-trigger 拉起队长 Run；
      // 再发【bot 激活】评论会排队第二个空转 Run → 仅落 todo(--no-start) 与账本。
      if (opts.commentTriggered) {
        this.client.setStatusNoStart(issueId, "todo");
        if (wakeKey) {
          const meta = this.getIssueMetadata(issueId);
          this.client.setMetadata(issueId, WAKE_LEDGER_KEY, appendWakeEvent(meta[WAKE_LEDGER_KEY], wakeKey));
        }
        return { mode: plan.mode, wake_deduped: false, wake_via: "comment_trigger" };
      }
      const leader = this.resolveSquadLeader(plan.squadId);
      this.client.setStatusNoStart(issueId, "todo");
      const content = buildSquadWakeComment({ leaderId: leader.id, leaderName: leader.name, note, wakeKey });
      const commentId = this.client.addCommentContent(issueId, content);
      if (wakeKey) {
        const meta = this.getIssueMetadata(issueId);
        this.client.setMetadata(issueId, WAKE_LEDGER_KEY, appendWakeEvent(meta[WAKE_LEDGER_KEY], wakeKey));
      }
      return { mode: plan.mode, wake_deduped: false, wake_comment_id: commentId, wake_via: "comment" };
    }
    this.client.setStatusWithStart(issueId, "todo", `Issue ${issueId} 准入激活`);
    if (wakeKey) {
      const meta = this.getIssueMetadata(issueId);
      this.client.setMetadata(issueId, WAKE_LEDGER_KEY, appendWakeEvent(meta[WAKE_LEDGER_KEY], wakeKey));
    }
    return { mode: plan.mode, wake_deduped: false };
  }

  createIssue(wi: WorkItem): IssueRecord {
    // create 无 --no-start：新建停放 backlog，完整初始化回读即完成，不做状态激活。
    // 正文经 --description-stdin：CLI 0.10.0 的 --description 原样保留字面文本
    // （传 \n 会以字面反斜杠序列落库），多行正文必须走 stdin（与 update 的 -file 同因）。
    const cmd = [
      "issue", "create",
      "--project", this.project,
      "--title", `[TFS ${wi.id}] ${wi.title}`,
      "--description-stdin",
      "--assignee", this.intakeAgent,
      "--status", "backlog",
      ...this.ws(),
      "--output", "json",
    ];
    const created = this.runStdin(cmd, `创建 Issue(tfs.id=${wi.id})`, buildIssueBody(wi)) as IssueRecord;
    if (created == null || created.id == null) {
      throw new UnknownError(`创建 Issue(tfs.id=${wi.id}) 返回缺少 id`);
    }
    // 首先登记稳定的外部身份，再记录最小恢复标记；失败后可按同一 tfs.id 接续初始化。
    this.client.setMetadata(String(created.id), "tfs.id", String(wi.id));
    this.client.setMetadata(String(created.id), "tfs.intake_pending", "true");
    const rest = buildMetadata(wi);
    delete rest["tfs.id"];
    this.setMetadata(String(created.id), rest);
    this.markBodySynced(String(created.id), wi);
    return created;
  }

  /** 正文投影书签：正文内容对应哪个 changedDate。缺失/不一致 = 正文过期需刷新（存量骨架正文由此确定性回填）。 */
  markBodySynced(issueId: string, wi: WorkItem): void {
    this.client.setMetadata(issueId, "tfs.body_at", String(wi.changedDate));
  }

  /** 逐键写入 metadata（CLI 粒度为单键；全部强制 string，与 find 的字符串匹配对齐）。 */
  setMetadata(issueId: string, metadata: Record<string, string>): void {
    for (const [k, v] of Object.entries(metadata)) {
      this.client.setMetadata(issueId, k, v);
    }
  }

  /** 摘除单个 metadata 键（自动批两段式落账：放行时清 auto_approval_pending）。 */
  deleteMetadata(issueId: string, key: string): void {
    this.client.deleteMetadata(issueId, key);
  }

  /** 认领记账用（2.2）：读 Issue 当前 metadata 全量（调用方按键取数；缺省 {}）。 */
  getIssueMetadata(issueId: string): Record<string, string> {
    return (this.client.getIssue(issueId) as IssueRecord).metadata ?? {};
  }

  /** 激活前状态再确认用（2.4）：读 Issue 当前 status（缺失返回 ""）。 */
  getIssueStatus(issueId: string): string {
    return String((this.client.getIssue(issueId) as IssueRecord).status ?? "");
  }

  /** approve-local 用：按 Issue key/id 读完整记录（status / assignee_id / assignee_type / metadata）。 */
  getIssue(issueRef: string): IssueRecord {
    return this.client.getIssue(issueRef) as IssueRecord;
  }

  /** 审批桥用（3.1）：写 Issue 评论（回读确认内置，返回评论 ID）。 */
  addIssueComment(issueId: string, content: string): string {
    return this.client.addCommentContent(issueId, content);
  }

  /** 审批桥用（3.1）：评论全量读取（--full 含内容全文；镜像幂等查重用）。 */
  listIssueComments(issueId: string): Array<{ id?: string; content?: string }> {
    return this.client.listComments(issueId);
  }

  /** approve-local 用（人区手动项本地批准方案）：评论全量（--full 含 author_id/author_type/created_at，owner 核验与时序判定）。 */
  listIssueCommentsFull(issueId: string): CommentRecord[] {
    return this.client.listComments(issueId);
  }

  /** approve-local 用：Issue 时间线（时序闸取 status_changed→analysis_review 锚点）。 */
  listIssueTimeline(issueId: string): TimelineRecord[] {
    return this.client.listTimeline(issueId);
  }

  /** 审批桥用（3.1）：拨状态不启动（升级路径 issue 置 blocked）。 */
  setIssueStatusNoStart(issueId: string, status: string): void {
    this.client.setStatusNoStart(issueId, status);
  }

  /** D13 反向镜像用（3.6）：按单键 metadata 过滤列 Issue（如胎记 tfs.bot_state=review）。 */
  findByMetadata(key: string, value: string): IssueRecord[] {
    const out = this.client.run(
      ["issue", "list", "--project", this.project,
       "--metadata", `"${key}=""${value}"""`,
       ...this.ws(), "--output", "json"],
      `查找 Issue(${key}=${value})`,
    );
    return Array.isArray(out) ? out : ((out as { issues?: IssueRecord[] }).issues ?? []);
  }

  /** 孤儿清扫用（人侧影子收敛方案 Drop 2）：项目全量 Issue（无过滤），胎记孤儿客户端筛。
   *  工作区级 Issue 量小，客户端过滤；平台列 Issue 成本实证不可接受时再退本地索引（方案 裁决③）。 */
  listProjectIssues(): IssueRecord[] {
    const out = this.client.run(
      ["issue", "list", "--project", this.project, ...this.ws(), "--output", "json"],
      "列出项目全部 Issue",
    );
    return Array.isArray(out) ? out : ((out as { issues?: IssueRecord[] }).issues ?? []);
  }

  /** D13 反向镜像用（3.6）：工作区成员列表（author 归属判定：comment.author_id == member.user_id）。 */
  listMembers(): Array<{ user_id?: string; name?: string; email?: string }> {
    const out = this.client.run(["workspace", "member", "list", ...this.ws(), "--output", "json"], "读取工作区成员");
    if (!Array.isArray(out)) throw new UnknownError("member list 结果不可识别");
    return out as Array<{ user_id?: string; name?: string; email?: string }>;
  }

  /**
   * D12 镜像落写。崩溃窗口的最优次序（两半各留可自愈残态）：
   * - set：先写胎记再拨状态——若崩在中间，下轮"胎记在位 ∧ status=backlog ≠ 胎记栏"判镜像失效摘胎记，
   *   回到处女影子，再下一轮重拨，两周期自愈（反序会留"无胎记的 in_review"永久滞留）；
   * - clear：先拨回 backlog 再摘胎记（park 时改写 running 哨兵）——若崩在中间，下轮"胎记在位 ∧ status ≠
   *   胎记栏"同样走失效摘键自愈；
   * - unmark：只摘自有键，无次序问题。
   * 状态写一律 --no-start（setStatusNoStart 内置），镜像永不触发 Run。
   */
  applyStatusMirror(issueId: string, decision: StatusMirrorDecision): void {
    for (const write of statusMirrorWrites(decision)) {
      if (write.op === "status") this.client.setStatusNoStart(issueId, write.status);
      else if (write.op === "mark") this.client.setMetadata(issueId, BOT_STATE_KEY, write.mark);
      else this.client.deleteMetadata(issueId, BOT_STATE_KEY);
    }
  }

  updateManagedFields(issueId: string, wi: WorkItem): void {
    const metadata = buildMetadata(wi);
    const patch: Record<string, string> = {};
    for (const k of MANAGED_METADATA_KEYS) patch[k] = metadata[k];
    this.setMetadata(issueId, patch);
  }

  /**
   * 刷新 Issue 正文为最新 TFS 原始上下文投影（issue update --description-file --no-start：
   * 正文是流转无关的来源事实，不触发 Run）。--allow-external-file：tmp 文件在 cwd 之外。
   * attachMap：附件映射（tfs url → Multica 副本），渲染附件段的副本链接。
   */
  updateBody(issueId: string, wi: WorkItem, attachMap?: AttachmentMap): void {
    const tmp = join(tmpdir(), `tfs-sync-body-${process.pid}-${issueId}.md`);
    writeFileSync(tmp, buildIssueBody(wi, attachMap), "utf8");
    try {
      this.client.run(
        ["issue", "update", issueId,
         "--description-file", tmp, "--allow-external-file", "--no-start",
         ...this.ws(), "--output", "json"],
        `刷新 Issue 正文(issue=${issueId}, tfs.id=${wi.id})`,
      );
    } finally {
      try { unlinkSync(tmp); } catch { /* 忽略 */ }
    }
  }

  /** 上传附件到 Issue（平台自动在正文尾部追加附件引用，实测为 `![name](url)`；
   *  返回更新后 Issue 供识别新副本 URL）。
   *  平台不去重：调用前必须确认映射缺失（syncAttachments 保证）。 */
  uploadAttachment(issueId: string, filePath: string): IssueRecord {
    return this.client.run(
      ["issue", "update", issueId,
       "--attachment", filePath, "--allow-external-file", "--no-start",
       ...this.ws(), "--output", "json"],
      `上传附件(issue=${issueId}, file=${filePath})`,
    ) as IssueRecord;
  }
}

async function reconcile(cfg: SyncConfig, tfsCliPrefix: string[] | null): Promise<SyncResult> {
  const result: SyncResult = { created: [], updated: [], skipped: [], failed: [], swept: [] };
  const items = queryWorkItems(cfg);
  const client = new MulticaClient(cfg);
  const managedOnly = cfg.sync.managed_fields_only_on_existing ?? true;
  const intakeAgentId = client.resolveIntakeAgentId(); // 任何创建/写入前预检当前工作区的唯一准入 Agent
  // D12：sync.service_account 键 = bot/个人行为分岔开关——人工作区（无此键）启用状态栏镜像，
  // bot 工作区不镜像（bot issue 状态由执行链自己写）。
  const mirrorEnabled = cfg.sync.service_account == null;
  // 人侧展示（§6）：TfsClient 惰性单例——仅 question 态项需要 updates API 取【bot 待定】块，平时零开销
  let tfs: TfsClient | null = null;
  const getTfs = (): TfsClient => (tfs ??= new TfsClient());

  // 通用评论镜像（人侧影子收敛方案 Drop 1）计划/执行两段式：计划只读（updates + 惰性影子评论去重闸），
  // 执行 = 逐条发【TFS 镜像】+ 推进水印。分开是为了让主循环 skip 短路能先看到"本轮有无镜像变化"，
  // 且保持"来源先行、镜像落写在最后"的次序（同 D12/question mirror）。
  const planCM = async (tfsId: string, issueId: string, meta: Record<string, string>, updates: WorkItemUpdate[]): Promise<CommentsMirrorPlan> => {
    const watermark = parseQuestionMirroredRev(meta[COMMENTS_MIRRORED_KEY]);
    const pre = planCommentsMirror({ updates, watermark, mirroredRevs: new Set() });
    if (pre.mirrors.length === 0) return pre; // 无候选里程碑 → 去重闸无需读影子评论（平时零额外开销）
    return planCommentsMirror({ updates, watermark, mirroredRevs: extractMirroredRevs(client.listIssueComments(issueId)) });
  };
  const execCM = (issueId: string, plan: CommentsMirrorPlan): void => {
    for (const m of plan.mirrors) client.addIssueComment(issueId, buildMirrorComment(m));
    if (plan.nextWatermark !== null) client.setMetadata(issueId, { [COMMENTS_MIRRORED_KEY]: String(plan.nextWatermark) });
  };
  /** 评论镜像门槛：本轮结束后胎记仍在位（本轮拨入 set / 既有有效胎记未被摘）才镜像——
   *  clear/unmark（镜像生命周期结束）的项不再镜评论；唯一例外 = clear ∧ 终态（done 收口，
   *  doneFork 放行末轮镜像，让【bot 收口】块进影子，2026-12-04 裁决）。 */
  const hasValidMark = (meta: Record<string, string>): boolean => meta[BOT_STATE_KEY] != null && (meta[BOT_STATE_KEY] as string) in MIRROR_STATUS;
  const cmGate = (d: StatusMirrorDecision, meta: Record<string, string>): boolean =>
    mirrorEnabled && (d.action === "set" || (d.action === "none" && hasValidMark(meta)));

  for (const wi of items) {
    const tfsId = String(wi.id);
    try {
      // updates 惰性缓存：question mirror 与通用评论镜像共享一次 TFS 读取（仅镜像路径触发，平时零开销）
      let updatesCache: WorkItemUpdate[] | null = null;
      const getUpdates = async (): Promise<WorkItemUpdate[]> => (updatesCache ??= await getWorkItemUpdates(getTfs(), Number(tfsId)));
      // D12：tags 取自 fields.System.Tags（分号分隔整串；fields 缺失 = 旧契约缺口，镜像判定跳过）
      const tags = wi.fields ? splitTags(typeof wi.fields["System.Tags"] === "string" ? wi.fields["System.Tags"] as string : undefined) : undefined;
      const existing = client.findByTfsId(tfsId);
      if (existing === null) {
        const created = client.createIssue(wi);
        const issueId = String(created.id);
        // 附件物化：新建 Issue 正文尚无映射，从空正文起步；有附件则重写正文渲染副本链接
        if ((wi.attachments ?? []).length > 0) {
          const att = syncAttachments(client, tfsCliPrefix, issueId, wi, "");
          client.updateBody(issueId, wi, att.map);
        }
        const intake = client.finalizeIntake(issueId, wi);
        // D12：新建即处女影子（backlog + 准入 Agent），带标的首轮即镜像；todo 停放（人已提前处理）天然不命中
        const mirror = mirrorEnabled
          ? planStatusMirror(tags, { status: intake.status, assignee_id: intakeAgentId, metadata: {} }, intakeAgentId)
          : ({ action: "none", reason: "bot 工作区不镜像" } as StatusMirrorDecision);
        if (mirror.action !== "none") client.applyStatusMirror(issueId, mirror);
        // 人侧展示（§6）：新建影子首轮即 question 态 → 镜像最新【bot 待定】块（新 Issue 无水印，有块必发）
        let qmRev: number | undefined;
        if (mirrorEnabled && mirror.action === "set" && mirror.mark === "question") {
          const qm = planQuestionMirror({ updates: await getUpdates(), mirroredRev: null });
          if (qm.action === "mirror") {
            client.addIssueComment(issueId, buildQuestionMirrorComment({ tfsId, rev: qm.rev, author: qm.author, at: qm.at, lines: qm.lines }));
            client.setMetadata(issueId, { [QUESTION_MIRRORED_KEY]: String(qm.rev) });
            qmRev = qm.rev;
          } else {
            log(`question-mirror: tfs ${tfsId} ${qm.reason}`);
          }
        }
        // 通用评论镜像（Drop 1）：新建影子首轮拨入镜像态 → 镜像既有【bot 】里程碑（新 Issue 无水印，
        // 如 bot 先行认领的【bot 认领】块首轮即补进影子）；非镜像态项零 TFS 开销
        let cmRevs: number[] | undefined;
        if (mirror.action === "set") {
          const cm = await planCM(tfsId, issueId, {}, await getUpdates());
          if (cm.mirrors.length > 0 || cm.nextWatermark !== null) {
            execCM(issueId, cm);
            if (cm.mirrors.length > 0) cmRevs = cm.mirrors.map((m) => m.rev);
          }
        }
        result.created.push({
          tfs_id: tfsId, issue: created, attachments: (wi.attachments ?? []).length, intake,
          ...(mirror.action !== "none" ? { status_mirror: describeMirror(mirror) } : {}),
          ...(qmRev !== undefined ? { question_mirrored_rev: qmRev } : {}),
          ...(cmRevs ? { comments_mirrored: cmRevs.length } : {}),
        });
        log(`created: tfs ${tfsId}`);
        continue;
      }

      const issueId = String(existing.id);
      if (!managedOnly) {
        throw new UnknownError("managed_fields_only_on_existing=false 不受支持");
      }
      const current = existing.metadata ?? {};
      const desired = buildMetadata(wi);
      const managedSame = MANAGED_METADATA_KEYS.every((k) => current[k] === desired[k]);
      // D4：tfs.assignee 条件刷新（独立于 MANAGED_METADATA_KEYS——它有防覆盖规则）
      const assigneePatch = planAssigneeRefresh(current["tfs.assignee"], desired["tfs.assignee"], cfg.sync.service_account);
      // 正文过期判定：书签 tfs.body_at ≠ 当前 changedDate（旧版骨架正文无书签 → 一次性回填）
      const bodyStale = current["tfs.body_at"] !== String(wi.changedDate);
      const intakePending = current["tfs.intake_pending"] === "true";
      // 崩溃若发生在 tfs.id / pending 写入之后、其他来源键写入之前，只补齐初始化事实。
      if (intakePending && current.source !== "tfs") {
        if (current.source != null) throw new UnknownError(`Issue ${issueId} pending 来源冲突，停止收口`);
        client.setMetadata(issueId, { source: "tfs" });
      }
      // D12：镜像判定（纯函数，零副作用）。intakePending 项先收口再镜像——finalizeIntake 只放行
      // backlog/todo，若按 backlog 判了 set 而收口后是 todo（人已提前处理），落写前用收口后状态重判。
      const mirror = mirrorEnabled
        ? planStatusMirror(tags, { status: existing.status, assignee_id: existing.assignee_id, metadata: current }, intakeAgentId)
        : ({ action: "none", reason: "bot 工作区不镜像" } as StatusMirrorDecision);
      // 终态分岔（2026-12-04 裁决）：clear（标消失）∧ TFS 终态白名单 → 影子拨 done 收口，替代一律
      // backlog。state 是 WIQL 必填字段零新增读取；非终态/缺失 fail-closed 落 backlog（resolveClearTarget）。
      const doneFork = (d: StatusMirrorDecision): boolean =>
        d.action === "clear" && resolveClearTarget(String(wi.state)) === "done";
      // 附件待物化判定：解析既有正文映射，当前 TFS 附件存在无副本链接者（旧清单行/新附件 → 一次性补齐）
      const existingBody = String(existing.description ?? "");
      const parsed = parseAttachmentMap(existingBody);
      const attachmentsPending = (wi.attachments ?? []).some((a) => !parsed.map.get(a.url)?.multicaUrl);
      // 人侧展示（§6）：question 态终态判定 + 待定镜像惰性计划（取最新【bot 待定】块，rev 水印幂等）。
      // 必须在 skip 短路前判定——在飞 question 项（水印从无到有）与新一轮待定（rev 更大）都靠这里补镜像；
      // 非 question 态零 TFS 开销。
      const questionParked = (d: StatusMirrorDecision): boolean =>
        mirrorEnabled && (d.action === "set" ? d.mark === "question" : d.action === "none" && current[BOT_STATE_KEY] === "question");
      let qmPlan: ReturnType<typeof planQuestionMirror> | null = null;
      const planQM = async (): Promise<ReturnType<typeof planQuestionMirror>> => {
        if (qmPlan === null) {
          qmPlan = planQuestionMirror({
            updates: await getUpdates(),
            mirroredRev: parseQuestionMirroredRev(current[QUESTION_MIRRORED_KEY]),
          });
        }
        return qmPlan;
      };
      const qmirror = questionParked(mirror) ? await planQM() : null;
      // 通用评论镜像（Drop 1）惰性计划：胎记项（本轮拨入或既有有效胎记）每轮扫【bot 】里程碑增量——
      // 必须在 skip 短路前判定（送批/待审/升级评论落在胎记项上，全靠这里进影子）；非胎记项零 TFS 开销。
      // doneFork（clear ∧ 终态）放行末轮计划：收口轮把残留的【bot 收口】块一并镜进影子。
      const cmPlan = (cmGate(mirror, current) || doneFork(mirror)) ? await planCM(tfsId, issueId, current, await getUpdates()) : null;
      // 独立 Bug 收口（2026-12-09）：交付完成评论信号 / 处女影子终态兜底 → 影子拨 done。
      // 仅人工作区 ∧ tfs.type=Bug（需求链路零变化）；【bot 交付完成】只由 Bug 直交付回写产生。
      // updates 只在 TFS 有变化（bodyStale）或本轮本就为镜像态读取时取（共享惰性缓存），
      // 处女 Bug 影子平时零 TFS 开销。
      const bugType = String(current["tfs.type"] ?? "").toLowerCase() === "bug";
      let bugUpdates: WorkItemUpdate[] | null = null;
      const planBugDone = async (issue: MirrorIssue): Promise<BugShadowDoneDecision | null> => {
        if (!mirrorEnabled || !bugType) return null;
        if (bugUpdates === null && (bodyStale || cmPlan !== null)) bugUpdates = await getUpdates();
        return planBugShadowDone({
          metadata: current, tags, issue, intakeAgentId,
          tfsState: String(wi.state ?? ""), updates: bugUpdates ?? undefined,
        });
      };
      const bugPlan = await planBugDone({ status: existing.status, assignee_id: existing.assignee_id });
      if (managedSame && !assigneePatch && !bodyStale && !attachmentsPending && !intakePending && mirror.action === "none"
        && (qmirror === null || qmirror.action === "none")
        && (cmPlan === null || (cmPlan.mirrors.length === 0 && cmPlan.nextWatermark === null))
        && (bugPlan === null || bugPlan.action === "none")) {
        result.skipped.push({ tfs_id: tfsId, issue_id: issueId, reason: "管理字段、正文、附件、镜像与 Bug 收口均无变化" });
        continue;
      }
      if (!managedSame) client.updateManagedFields(issueId, wi);
      if (assigneePatch) client.setMetadata(issueId, { "tfs.assignee": assigneePatch });
      const att = syncAttachments(client, tfsCliPrefix, issueId, wi, existingBody);
      const bodyRefreshed = bodyStale || att.changed || attachmentsPending;
      if (bodyRefreshed) {
        client.updateBody(issueId, wi, att.map);
        client.markBodySynced(issueId, wi);
      }
      // 仅本同步新建的 pending Issue 可恢复收口；其他存量 Issue 绝不改状态或 Owner。
      const intake = intakePending ? client.finalizeIntake(issueId, wi) : undefined;
      // D12 落写永远在最后：镜像只是来源标记的展示投影，先于来源事实写入会破坏"来源先行"次序
      const effective = mirror.action !== "none" && intake
        ? planStatusMirror(tags, { status: intake.status, assignee_id: intakeAgentId, metadata: current }, intakeAgentId)
        : mirror;
      // 终态分岔按 effective 重判（收口后重判可能把 clear 冲成 unmark——人已提前处理则不收口）
      // Bug 收口复判（同 doneFork）：intake 收口后状态可能变 todo → 处女前提失效则不收口
      const bugEffective = bugPlan?.action === "done" && intake
        ? await planBugDone({ status: intake.status, assignee_id: intakeAgentId })
        : bugPlan;
      const bugClose = bugEffective?.action === "done" ? bugEffective : null;
      const doneClose = bugClose === null && doneFork(effective);
      if (bugClose) {
        // Bug 收口次序：状态 → 摘胎记 →（尾部）信号评论镜像/终态说明 → 水印。崩在中间下轮
        // status=done 免动（评论镜像缺失方向无害，不重复发）。
        client.setIssueStatusNoStart(issueId, "done");
        client.deleteMetadata(issueId, BOT_STATE_KEY);
        if (effective.action !== "none" && effective.action !== mirror.action) {
          log(`bug-done: tfs ${tfsId} 收口覆盖镜像决策 ${describeMirror(mirror)} -> done`);
        }
      } else if (effective.action !== "none") {
        if (doneClose) {
          // done 收口次序同 sweep done：状态 → 摘键 →（下方）评论在尾部防重复发；崩在中间下轮
          // "胎记在位 ∧ status=done ≠ 胎记栏"走 unmark 自愈（影子留 done，人可见，方向无害）
          client.setIssueStatusNoStart(issueId, "done");
          client.deleteMetadata(issueId, BOT_STATE_KEY);
        } else {
          client.applyStatusMirror(issueId, effective);
        }
        if (effective.action !== mirror.action) {
          log(`mirror: tfs ${tfsId} 收口后重判 ${describeMirror(mirror)} -> ${describeMirror(effective)}`);
        }
      }
      // 人侧展示（§6）：question 态终态（本轮拨入或已在）→ 镜像最新【bot 待定】块为影子评论。
      // 纯信息评论，顺序在状态镜像之后（同属展示投影）；失败 = 单项 failed，下轮水印缺席自动重试。
      let qmRev: number | undefined;
      if (questionParked(effective)) {
        const qm = await planQM();
        if (qm.action === "mirror") {
          client.addIssueComment(issueId, buildQuestionMirrorComment({ tfsId, rev: qm.rev, author: qm.author, at: qm.at, lines: qm.lines }));
          client.setMetadata(issueId, { [QUESTION_MIRRORED_KEY]: String(qm.rev) });
          qmRev = qm.rev;
        } else {
          log(`question-mirror: tfs ${tfsId} ${qm.reason}`);
        }
      }
      // 通用评论镜像（Drop 1）落写在最后（来源先行，与 D12/question mirror 同次序）；执行门槛按
      // effective 重判——set 被收口后重判冲掉 / 胎记本轮被摘（clear/unmark）→ 不镜评论；唯一例外
      // = doneClose（末轮镜像随收口补发）。失败 = 单项 failed，水印未推进下轮自动重试（去重闸兜住不重复发）。
      let cmRevs: number[] | undefined;
      if (cmPlan && (cmGate(effective, current) || doneClose) && (cmPlan.mirrors.length > 0 || cmPlan.nextWatermark !== null)) {
        execCM(issueId, cmPlan);
        if (cmPlan.mirrors.length > 0) cmRevs = cmPlan.mirrors.map((m) => m.rev);
      }
      // Bug 交付完成信号落写（2026-12-09）：评论信号 → 把【bot 交付完成】块镜进影子并推进水印；
      // 若通用评论镜像本轮已镜同 rev 则不重复发（cmRevs 含本块）。终态兜底 → 终态说明评论（同 doneClose）。
      if (bugClose?.via === "comment") {
        if (!(cmRevs ?? []).includes(bugClose.rev)) {
          client.addIssueComment(issueId, buildMirrorComment({
            rev: bugClose.rev, author: bugClose.author, at: bugClose.at, lines: bugClose.lines,
          }));
        }
        client.setMetadata(issueId, { [BUG_DELIVERY_MIRRORED_KEY]: String(bugClose.rev) });
      }
      if (bugClose?.via === "terminal") {
        client.addIssueComment(issueId, `${MIRROR_COMMENT_MARK}TFS ${tfsId} 已终态（${bugClose.tfsState}）。`);
      }
      // 终态收口痕迹：无论本轮有无里程碑可镜，done 收口必留终态说明评论（胎记已摘，只发这一次）
      if (doneClose) {
        client.addIssueComment(issueId, `${MIRROR_COMMENT_MARK}TFS ${tfsId} 已终态（${wi.state}）（标消失 ∧ 终态收口）。`);
      }
      const mirrorDesc = doneClose || bugClose ? "done" : describeMirror(effective);
      result.updated.push({
        tfs_id: tfsId, issue_id: issueId,
        managed_updated: !managedSame, body_refreshed: bodyRefreshed, attachments_materialized: att.changed,
        ...(assigneePatch ? { assignee_updated: true } : {}),
        ...(intake ? { intake } : {}),
        ...(mirror.action !== "none" || bugClose ? { status_mirror: mirrorDesc } : {}),
        ...(bugClose ? { bug_done: describeBugDone(bugClose) } : {}),
        ...(qmRev !== undefined ? { question_mirrored_rev: qmRev } : {}),
        ...(cmRevs ? { comments_mirrored: cmRevs.length } : {}),
      });
      log(`updated: tfs ${tfsId} -> issue ${issueId}（managed=${!managedSame}, body=${bodyRefreshed}, attachments=${att.changed}, assignee=${!!assigneePatch}${mirror.action !== "none" || bugClose ? `, mirror=${mirrorDesc}` : ""}${bugClose ? `, bug_done=${describeBugDone(bugClose)}` : ""}${qmRev !== undefined ? `, question_mirror=rev${qmRev}` : ""}）`);
    } catch (exc) {
      if (exc instanceof UnknownError) throw exc; // 身份 / 环境不可确认：整体停止，交人工
      // 单项失败不中断其余项
      log(`failed: tfs ${tfsId}: ${exc}`);
      result.failed.push({ tfs_id: tfsId, error: String(exc) });
    }
  }

  // 胎记孤儿清扫（人侧影子收敛方案 Drop 2，§5）：主循环只迭代 WIQL（AssignedTo=@me）结果，项指派给
  // bot 即离开查询视野（僵尸期）。sweep 步筛出带 tfs.bot_state 胎记但本轮 WIQL 未覆盖的影子 Issue，
  // 人 PAT 按 tfs.id 直读 TFS 项做收敛——同一 reconcile 命令内执行，零新 autopilot（MG-5）。
  // 仅人工作区（mirrorEnabled）；bot 工作区胎记本就不存在，天然跳过。
  if (mirrorEnabled) {
    const covered = new Set(items.map((w) => String(w.id)));
    const orphans = client.listProjectIssues().filter((i) => {
      const md = i.metadata ?? {};
      return md[BOT_STATE_KEY] !== undefined && !covered.has(String(md["tfs.id"] ?? ""));
    });
    for (const orphan of orphans) {
      const issueId = String(orphan.id);
      const meta = orphan.metadata ?? {};
      const orphanTfsId = meta["tfs.id"];
      try {
        if (!orphanTfsId) {
          result.swept.push({ issue_id: issueId, outcome: "skip", reason: "metadata tfs.id 缺失，无法直读 TFS 项，fail-closed 不动" });
          continue;
        }
        let fields: Record<string, unknown>;
        try {
          const orphanWi = await getWorkItemR(getTfs(), Number(orphanTfsId), ["System.Tags", "System.AssignedTo", "System.State"], null);
          fields = (orphanWi?.fields ?? {}) as Record<string, unknown>;
        } catch (readErr) {
          // TFS 项读不到（404/权限/网络）：fail-closed 不动，skipped + reason 留痕，不猜不收敛（§5.3）
          result.swept.push({ tfs_id: orphanTfsId, issue_id: issueId, outcome: "skip", reason: `TFS 项读取失败，fail-closed 不动：${readErr instanceof Error ? readErr.message : String(readErr)}` });
          continue;
        }
        const orphanTags = splitTags(typeof fields["System.Tags"] === "string" ? fields["System.Tags"] as string : undefined);
        const decision = planOrphanSweep({
          tags: orphanTags,
          tfsState: String(fields["System.State"] ?? ""),
          assignedTo: (fields["System.AssignedTo"] as string | null) ?? null,
          returnTo: meta["tfs.assignee"],
          issue: { status: orphan.status, assignee_id: orphan.assignee_id, metadata: meta },
          intakeAgentId,
        });
        switch (decision.action) {
          case "follow": {
            // 镜像标仍在位：继续跟随——planStatusMirror 拨态 + 评论镜像跑增量（bot 持有期进展持续可见）
            if (decision.mirror.action !== "none") client.applyStatusMirror(issueId, decision.mirror);
            const cm = await planCM(orphanTfsId, issueId, meta, await getWorkItemUpdates(getTfs(), Number(orphanTfsId)));
            if (cm.mirrors.length > 0 || cm.nextWatermark !== null) execCM(issueId, cm);
            result.swept.push({
              tfs_id: orphanTfsId, issue_id: issueId, outcome: "follow",
              status_mirror: describeMirror(decision.mirror),
              ...(cm.mirrors.length > 0 ? { comments_mirrored: cm.mirrors.length } : {}),
            });
            break;
          }
          case "done": {
            // TFS 终态：拨 done + 摘胎记 + 终态说明评论（次序：状态 → 摘键 → 评论，中断下轮按
            // "status≠胎记栏"走 unmark 自愈，评论在尾部防重复发）
            client.setIssueStatusNoStart(issueId, "done");
            client.deleteMetadata(issueId, BOT_STATE_KEY);
            client.addIssueComment(issueId, `${MIRROR_COMMENT_MARK}TFS ${orphanTfsId} 已终态（${decision.tfsState}）。`);
            result.swept.push({ tfs_id: orphanTfsId, issue_id: issueId, outcome: "done", tfs_state: decision.tfsState });
            break;
          }
          case "clear":
            client.applyStatusMirror(issueId, decision.park ? { action: "clear", park: true } : { action: "clear" });
            result.swept.push({ tfs_id: orphanTfsId, issue_id: issueId, outcome: "clear", ...(decision.park ? { parked: true } : {}) });
            break;
          case "unmark":
            client.applyStatusMirror(issueId, { action: "unmark", reason: decision.reason });
            result.swept.push({ tfs_id: orphanTfsId, issue_id: issueId, outcome: "unmark", reason: decision.reason });
            break;
          default:
            result.swept.push({ tfs_id: orphanTfsId, issue_id: issueId, outcome: decision.action === "return" ? "return" : "skip", reason: decision.reason });
        }
        log(`swept(${decision.action}): tfs ${orphanTfsId} -> issue ${issueId}`);
      } catch (exc) {
        if (exc instanceof UnknownError) throw exc; // 身份/写未确认：整体停止，交人工
        log(`sweep failed: issue ${issueId}: ${exc}`);
        result.failed.push({ tfs_id: orphanTfsId, issue_id: issueId, sweep: true, error: String(exc) });
      }
    }
  }

  return result;
}

function parseArgs(argv: string[]): { config: string } {
  const i = argv.indexOf("--config");
  if (i === -1 || i + 1 >= argv.length) {
    process.stderr.write("用法: rondo tfs reconcile-workitem --config <sync-config.json 路径>\n");
    process.exit(64);
  }
  return { config: argv[i + 1] };
}

async function main(rawArgs: string[]): Promise<number> {
  const args = parseArgs(rawArgs);
  let result: SyncResult;
  try {
    const cfg = loadConfig(args.config);
    // tfs-cli 前缀推导：query_command 中 "query" 子命令之前的部分（如 ["tfs-cli"] 或 ["node","dist/index.js"]）；
    // 附件下载复用同一 CLI 身份（PAT 配置一致）。推导不出 → null，有待物化附件时 UNKNOWN。
    const qi = cfg.tfs.query_command.indexOf("query");
    const tfsCliPrefix = qi > 0 ? cfg.tfs.query_command.slice(0, qi) : null;
    result = await reconcile(cfg, tfsCliPrefix);
  } catch (exc) {
    if (exc instanceof UnknownError) {
      log(`UNKNOWN: ${exc.message}`);
      process.stdout.write(JSON.stringify({ result: "UNKNOWN", reason: exc.message }) + "\n");
      return 3;
    }
    throw exc;
  }

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return result.failed.length === 0 ? 0 : 2;
}

/** commander 注册：group=tfs；参数解析沿用原脚本实现以保证契约逐字节等价。 */
export function registerTfsReconcileWorkitem(group: Command): void {
  group
    .command("reconcile-workitem")
    .description("工作项对账")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(await main(cmd.args));
    });
}
