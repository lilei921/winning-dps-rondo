/**
 * analysis 机器契约单一事实源（AN-1）：schema / template / 帮助文本 / 命名规则。
 * 实现字段校验仍在 facts.ts；本模块只把同一契约稳定输出给 Agent，避免读取 dist 反推。
 */
import { CHANGE_KINDS, type ChangeKind, type ChangeSchema } from "./change-schema.js";
import { DEFAULT_CONCLUSION_INLINE_MAX_BYTES, type DraftFacts } from "./facts.js";

export const ANALYSIS_FACTS_SCHEMA_VERSION = "analysis-facts/v1";
export const ANALYSIS_INTAKE_SCHEMA_VERSION = "analysis-intake/v1";
export const ANALYSIS_TRIAGE_SCHEMA_VERSION = "analysis-triage/v1";
export const INTAKE_FACTS_METADATA_KEY = "analysis.intake_facts";
export const SOFT_TOOL_BUDGET = { intake: 25, formal: 35 } as const;
export const CHANGE_NAMING_RULE = "<module>-<change-kind>-<tfs-id>";
export const TOOL_OUTPUT_LIMIT = { max_lines: 80, max_bytes: 4096 } as const;

/** approval_scope 机器形状（语义 Owner：contracts/references/analysis-approval-scope-contract.md）。 */
export const APPROVAL_SCOPE_JSON_SCHEMA = {
  type: "object",
  description: "可选自动批策略声明；缺失或非法=自动批转人工门。语义见 contracts/references/analysis-approval-scope-contract.md",
  required: [
    "affected_repos", "affected_paths", "estimate",
    "touches_contract", "touches_permission_or_route", "touches_data_or_migration",
  ],
  properties: {
    affected_repos: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    affected_paths: {
      type: "array",
      items: { type: "string", pattern: "^(?:[^:]+):(?:[^/:*?\"<>|][^*?\"<>|]*)$" },
      description: "\"<repo>:<repo 相对路径>\"；glob 只匹配路径段",
    },
    estimate: {
      type: "object",
      required: ["lines", "files"],
      properties: {
        lines: { type: "integer", minimum: 0 },
        files: { type: "integer", minimum: 0 },
      },
    },
    touches_contract: { type: "boolean" },
    touches_permission_or_route: { type: "boolean" },
    touches_data_or_migration: { type: "boolean" },
    zero_behavior_change: { type: "boolean" },
    acceptance_criteria_present: { type: "boolean" },
  },
} as const;

export const ANALYSIS_HELP: Record<string, string> = {
  "analysis schema":
    "用法: rondo analysis schema [--section <name>] [--json] [--help]\n" +
    "输出 analysis facts 的稳定机器契约：JSON Schema、必填/可选字段、枚举、metadata 键、\n" +
    "模板、命名规则、软预算与退出码。stdout 仅 JSON；--help 输出本用法后 exit 0。\n" +
    "--section <name> 仅输出顶层小节（如 triage_schema / intake_schema / facts_schema /\n" +
    "  field_notes / approval_scope_schema / tool_output_limit / commands / metadata_keys / templates / soft_tool_budget / read_discipline）；\n" +
    "  未知名称 stderr 列出可用小节并 exit 64。正式分析优先用 rondo analysis preflight 一次拿全摘要。\n",
  "analysis repos":
    "用法: rondo analysis repos --config <repo-registry.json> [--help]\n" +
    "只读输出 registry 的紧凑仓库身份数组 [{repo_id, repo_path, tfs_project}]（按 repo_id 排序，\n" +
    "不含 repo_url/凭据）；stdout 仅 JSON；配置缺失/非法 → {result:\"FAIL\", code, reason} exit 2；\n" +
    "用法错误 exit 64。仅定位具体仓库时才按需读 registry 对应项，禁止整份 dump 配置。\n",
  "analysis template":
    "用法: rondo analysis template [--change-kind corrective|intentional] [--change-ref <id>]\n" +
    "  [--module <module>] [--tfs-id <id>] [--help]\n" +
    "输出可直接填写的最小 facts 与完整 OpenSpec 工件骨架（proposal/spec|design/review/handoff/tasks，JSON）；\n" +
    "含 required_artifacts / canonical_paths / openspec_commands。省略 --change-ref 时按确定性规则\n" +
    "<module>-<change-kind>-<tfs-id> 生成建议名。格式以本模板/preflight 为准，禁止读历史 Change 当范例。\n",
  "analysis pending-answers":
    "用法: rondo analysis pending-answers --issue <KEY> [--config <repo-registry.json>]\n" +
    "  [--workspace-id <id>] [--openspec-root <path>] [--root-repo <path>]\n" +
    "  [--summary-parent <comment-id>] [--help]\n" +
    "待定恢复只读事实入口（零 metadata/文件/TFS 写）：只读输出 issue/pending 键状态、\n" +
    "TFS 最新【bot 待定】mark（rev 最大）与其后 owner（tfs.assignee）答复原文（截断标 truncated）、\n" +
    "Change/root 路径与下一步命令（goal ≤12KB、硬上限 16KB 紧凑 JSON）。\n" +
    "配置/平台/TFS 不可读 → UNKNOWN exit 3；pending 缺失/mark 缺失/无 owner 答复/根仓或 Change\n" +
    "不可解析 → FAIL exit 2（code/reasons/hint）；Issue 非 in_progress 仍只读返回事实（preconditions.\n" +
    "issue_status 回显，不给写/续跑 next_commands）；用法错误 exit 64。\n" +
    "仅作恢复事实源，不替代 Analysis Gate、不自动置状态/清 pending。\n",
  "analysis preflight":
    "用法: rondo analysis preflight --issue <KEY> --workspace-id <id> --openspec-root <path>\n" +
    "  [--registry-config <repo-registry.json>] [--root-repo <path>] [--module <module>] [--tfs-id <id>]\n" +
    "  [--change-kind corrective|intentional] [--change-ref <ref>] [--multica <cli>] [--help]\n" +
    "只读预检（零写入）：一次输出 intake 核验、仓库清单、Change 建议/已有身份、完整 facts/工件模板、\n" +
    "Issue metadata 含 tfs.bot_state（任意值，含空串）时只返回 PASS noop（exit 0），不输出正式分析模板/后续命令；\n" +
    "schema 摘要、确定性命令、canonical 路径/纪律与 skill_root/skills_root/contracts_root/contracts_references_root（Skill/契约固定位置事实，免 find / 或搜 $HOME）；openspec 事实/脚手架命令合并于 openspec_facts（existing/required_artifacts/scaffold_commands/validate_command；openspec CLI 仍权威，不循环探测 help/status/instructions/list）；目标输出 ≤12KB（硬上限 16KB）。\n" +
    "--registry-config 缺省走固定候选自动发现（显式优先，输出 config_path/config_source）；\n" +
    "缺必填参数/未知参数 exit 64；registry 配置非法或参数非法 exit 2；平台读取不确定 exit 3；\n" +
    "可选增强（root/identity）失败仅入 warnings 并保持 PASS exit 0。stdout 仅 JSON。\n",
  "analysis intake":
    "用法: rondo analysis intake --issue <id> --workspace-id <id> [--facts <file>]\n" +
    "  [--registry-config <file>] [--root-repo <path>] [--multica <cli>] [--dry-run] [--help]\n" +
    "带 --facts：校验并落账 metadata analysis.intake_facts；不带：回读并核验事实包\n" +
    "（commit/证据路径/来源版本），输出 usable/fallback_required/first_intake/reasons（exit 0）。\n" +
    "无事实包 → first_intake=true（首次准入/未落账正常，准入轮走 rondo analysis triage，不做完整探索）；\n" +
    "fallback_required=true 仅正式分析轮消费（存在但非法/过期/依赖漂移才回退完整探索）。\n",
  "analysis triage":
    "用法: rondo analysis triage --issue <key-or-id> --workspace-id <id> --decision-file <decision.json>\n" +
    "  [--facts <intake-facts.json>] [--registry-config <file>] [--multica <cli>] [--profile <name>]\n" +
    "  [--dry-run] [--help]\n" +
    "准入唯一出口（bot/个人工作区；--registry-config 缺省自动发现；输出 skill_root/skills_root/contracts_root/contracts_references_root 定位 Skill/契约，禁 find / 与搜 $HOME）：\n" +
    "Decision 字段（analysis-triage/v1；完整规则 `rondo analysis schema --section triage_schema`）：\n" +
    "  必填 schema/tfs_id/decision/note/rationale/facts/evidence_refs；decision∈eligible|needs_human|unsupported；\n" +
    "  可选 tfs_changed_at/unknowns/candidate_repositories/open_questions/supersedes/resume_ref。\n" +
    "- 读 Issue/metadata；含 tfs.bot_state 胎记 → 影子零写 noop（exit 0）；\n" +
    "- 严格校验 analysis-triage/v1 Decision 与 tfs.id/tfs_changed_at 一致，解析唯一目标；\n" +
    "- 个人区先核验 TFS 持有标/AssignedTo；需接管时校验 PAT 属主=tfs.assignee，摘标→改派→评论并回读；\n" +
    "- 幂等发布 /note 评论并回读；--facts 可选（省略不写 analysis.intake_facts）；\n" +
    "- 单次交接：eligible 一次 issue update 同设 status=todo + assignee（不带 --no-start，\n" +
    "  Bug→唯一 Bug Fix Agent；需求→runtime.delivery_squad_id）；needs_human→blocked；\n" +
    "  unsupported→校验 status category 为终态后写 unsupported（均不改负责人，--no-start）；\n" +
    "- 回读确认唯一预期 Run；响应不确定/回读不一致/未见预期 Run → UNKNOWN（exit 3），不二次盲写。\n" +
    "退出码：0 PASS/NOOP/dry-run、2 FAIL、3 UNKNOWN、64 用法错误；stdout 仅 JSON。\n",
  "analysis run":
    "用法: rondo analysis run --issue <key> --facts <file> --workspace-id <id>\n" +
    "  --openspec-root <path> [--registry-config <repo-registry.json>]\n" +
    "  [--multica <cli>] [--root-repo <path>] [--summary-parent <评论ID>]\n" +
    "  [--summary <file> | --no-summary] [--dry-run] [--verbose] [--help]\n" +
    "--registry-config 缺省走固定候选自动发现（显式优先，输出 config_path/config_source）。\n" +
    "Issue metadata 含 tfs.bot_state（任意值，含空串）→ PASS noop（exit 0），不读 facts、不执行后续步骤；\n" +
    "  平台读取失败 → UNKNOWN（exit 3），fail-closed。\n" +
    "执行 stage -> Gate validate（结果落 openspec/changes/<ref>/logs/analysis-gate-result.json）\n" +
    "-> complete（提交推送当前 Change）-> 摘要评论。退出码 0 PASS/NOOP、2 FAIL、3 UNKNOWN、64 用法错误。\n" +
    "事实文件：结论 JSON ≤2048B 时可任意外部路径；超阈值必须位于\n" +
    "  openspec/changes/<change_ref>/analysis-handoff.json，否则 stage exit 2。\n" +
    "--dry-run：零写入；stage/complete/摘要跳过，validate 以 --preview-facts 只读投影预览 Gate\n" +
    "  （预览结果含 preview:true，不写 Gate 结果文件，不再因未写 metadata 假 FAIL）。\n" +
    "--summary-parent <评论ID>：comment-triggered Run 的摘要回复父评论（平台每轮提示的 --parent）；\n" +
    "  未传=顶层评论；与 --no-summary 互斥（exit 64）；--dry-run 零写入不发评论。\n",
  "analysis stage":
    "用法: rondo analysis stage --issue <issue-id> --facts <facts.json> --workspace-id <id>\n" +
    "  [--multica <cli>] [--help]\n" +
    "输入 draft facts（禁止含 gate 段）；校验后写入 analysis.* draft metadata 并回读。\n" +
    "Issue metadata 含 tfs.bot_state（任意值，含空串）→ PASS noop（exit 0），不读 facts、零写入。\n" +
    "退出码 0 PASS、2 FAIL（字段/预算/回读）、3 UNKNOWN、64 用法错误。\n",
  "analysis validate":
    "用法: rondo analysis validate --issue <issue-id> --openspec-root <path> --workspace-id <id>\n" +
    "  [--out openspec/changes/<ref>/logs/analysis-gate-result.json] [--preview-facts <draft-facts.json>]\n" +
    "  [--multica <cli>] [--help]\n" +
    "Analysis Gate 确定性检查；--out 只允许当前 Change 的固定 Gate 结果路径。\n" +
    "--preview-facts：只读预览——校验 draft 并将假想 stage 后 metadata 在内存投影后跑同一套检查，\n" +
    "  输出含 preview:true、不写任何文件/不产生 Gate 凭据；与 --out 互斥（exit 64）。\n" +
    "输出 {result, checks, reasons, tool_version, metadata_digest, change_digest}；退出码 0 PASS、2 FAIL、3 UNKNOWN、64 用法错误。\n",
  "analysis complete":
    "用法: rondo analysis complete --issue <issue-id> --facts <facts.json>\n" +
    "  --registry-config <repo-registry.json> --workspace-id <id> [--multica <cli>] [--root-repo <path>] [--help]\n" +
    "Issue metadata 含 tfs.bot_state（任意值，含空串）→ PASS noop（exit 0），不读 facts、零后续写入。\n" +
    "要求 facts 含 gate.result=PASS 与 gate.reasons_ref（由 run 注入）；核验 Gate 证据后\n" +
    "提交推送 openspec/changes/<ref>/、写 analysis.source 与审核 metadata、置 analysis_review。\n" +
    "退出码 0 PASS、2 FAIL、3 UNKNOWN、64 用法错误。\n",
};

export function wantsHelp(argv: string[]): boolean {
  return argv.includes("--help") || argv.includes("-h");
}

export function helpText(command: string): string {
  return ANALYSIS_HELP[command] ?? `用法: rondo ${command} --help\n`;
}

/** 确定性 Change 命名：<module slug>-<change-kind>-<tfs-id>（小写/连字符，避免多轮试探）。 */
export function suggestChangeRef(input: { module: string; changeKind: ChangeKind; tfsId: string }): string {
  const module = input.module.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const anchor = input.tfsId.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!module) throw new Error("module 不能为空（至少含一个字母或数字）");
  if (!anchor) throw new Error("tfs-id 不能为空（至少含一个字母或数字）");
  const ref = `${module}-${input.changeKind}-${anchor}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref) || ref === "." || ref === "..") throw new Error(`Change 名非法: ${ref}`);
  return ref;
}

export function templateFacts(changeKind: ChangeKind, changeRef: string): DraftFacts {
  return {
    change_kind: changeKind,
    change_ref: changeRef,
    verify_agent: {
      recommendation: changeKind === "corrective" ? "not_required" : "required",
      reason: "填写 verify_agent 建议理由",
      focus_refs: [`openspec/changes/${changeRef}/tasks.md`],
    },
    ...(changeKind === "intentional"
      ? {
          ai_review: {
            verdict: "NEEDS_REVISION",
            findings_ref: `openspec/changes/${changeRef}/review/ai-review.md`,
          },
        }
      : {}),
    conclusion: {
      problem: "填写问题定位",
      approach: "填写方案要点",
      scope: "填写影响面与改动范围",
      estimate: "",
      verify: "",
      risk: "",
    },
  };
}

/** 两种 Change 完整工件骨架（对齐 openspec/schemas/<schema>/templates 与实测布局；仅为占位骨架）。 */
export function templateArtifacts(changeKind: ChangeKind, changeRef: string): Record<string, string> {
  const schema: ChangeSchema = changeKind === "corrective" ? "corrective-change" : "intentional-change";
  const proposal =
    changeKind === "corrective"
      ? `# Proposal

## Problem

### Scenario
<!-- 故障场景与触发条件。 -->

### Expected Behavior
<!-- 既定正确行为与 Spec 依据。 -->

### Actual Behavior
<!-- 实际偏差与环境结果。 -->

## Reproduction / Failure Path
<!-- 最小复现/失败路径；不可复现给替代证据。 -->

## Root Cause
- Status: confirmed | probable | unknown
- Summary: <!-- 可检验根因 -->
- Evidence: <!-- 稳定可追溯引用 -->
- Residual uncertainty: <!-- probable 必填；否则删 -->

## Fix Strategy
<!-- 针对根因恢复既定行为。 -->

## Scope

### Fix Scope
<!-- 修复/不修复范围。 -->

### Regression Scope
<!-- 原故障/正常路径/边界与通过标准。 -->

### Repository / Module Impact
<!-- 受影响 Repository / Module。 -->

## Impact
<!-- 兼容/数据/依赖/性能/安全/发布。 -->

## Specification Relation
- Decision: no durable delta | durable clarification required
- Basis: <!-- 现有规格依据 -->
`
      : `# Proposal

## Why
<!-- 为什么变更。 -->

## Goal
<!-- 可验证目标与结果。 -->

## Scope

### In Scope
<!-- 行为边界；破坏性标 BREAKING。 -->

### Out of Scope
<!-- 不包含范围。 -->

## Capabilities

### New Capabilities
<!-- 新 Capability 路径；无则删。 -->

### Modified Capabilities
<!-- 变化的 Capability 路径；无则删。 -->

## Impact
<!-- 受影响代码/API/依赖/系统。 -->
`;
  const spec = `# Spec Delta

<!-- 新 Capability 保留 Purpose（≥50 字符）；修改既有 Capability 时删。 -->
## Purpose
<!-- 用途。 -->

## ADDED Requirements

### Requirement: <requirement name>
系统 SHALL/MUST <!-- 可观察行为约束。 -->

#### Scenario: <scenario name>
- **WHEN** <!-- 前置条件 -->
- **THEN** <!-- 预期结果 -->

<!-- 可改 MODIFIED/REMOVED/RENAMED；MODIFIED 保留完整原块与 Scenarios，REMOVED 含 Reason/Migration，RENAMED 用 FROM:/TO:。 -->
`;
  const design = `# Design

<!-- 有实际技术设计决策才填写；空骨架不落盘。 -->

## Approach
<!-- 技术思路与约束。 -->

## Technical Decisions
<!-- 关键选择与备选。 -->

## Contracts / Data
<!-- API/数据/契约；不适用删。 -->

## Dependencies
<!-- 依赖变化；不适用删。 -->

## Compatibility / Migration
<!-- 兼容/迁移/回滚；不适用删。 -->

## Risks
<!-- 风险/权衡/缓解；不适用删。 -->

## Verification Considerations
<!-- 验证影响。 -->
`;
  const tasks = `# Tasks

## 1. <任务组 / repository / module>

- [ ] 1.1 <实现任务、完成条件与验证>
  - Verification: <测试/命令/可观察结果>
`;
  const artifacts: Record<string, string> = {
    ".openspec.yaml": `schema: ${schema}\n`,
    "proposal.md": proposal,
    "tasks.md": tasks,
  };
  if (changeKind === "intentional") {
    artifacts["design.md"] = design;
    artifacts["specs/<capability>/spec.md"] = spec;
    artifacts["review/ai-review.md"] = `# AI Review Findings

- Verdict: <APPROVED | NEEDS_REVISION>（专业复核后填写）
- Findings:
  - <evidence-backed finding 或「无阻断问题」>
`;
  } else {
    artifacts["specs/<capability>/spec.md"] = spec;
  }
  artifacts["analysis-handoff.json"] = JSON.stringify(templateFacts(changeKind, changeRef), null, 2) + "\n";
  return artifacts;
}

function changeDirPath(changeRef: string): string {
  return `openspec/changes/${changeRef}`;
}

/** canonical 路径与结论投影阈值（preflight / template 共用单一来源）。 */
export function templateCanonicalPaths(changeRef: string) {
  return {
    change_dir: changeDirPath(changeRef),
    facts_path: `${changeDirPath(changeRef)}/analysis-handoff.json`,
    conclusion_inline_max_bytes: DEFAULT_CONCLUSION_INLINE_MAX_BYTES,
    ai_review_path: `${changeDirPath(changeRef)}/review/ai-review.md`,
    gate_result_path: `${changeDirPath(changeRef)}/logs/analysis-gate-result.json`,
  };
}

export function templateOpenSpecCommands(changeKind: ChangeKind, changeRef: string): string[] {
  const schema: ChangeSchema = changeKind === "corrective" ? "corrective-change" : "intentional-change";
  return [
    `openspec new change ${changeRef} --schema ${schema} --json`,
    `openspec validate ${changeRef} --strict`,
  ];
}

/** 顶层 schema 小节索引（名/字节数；preflight 一次给全，避免 --section 试错）。 */
export function schemaSectionIndex(doc: Record<string, unknown> = analysisSchemaDocument() as Record<string, unknown>) {
  return Object.keys(doc).map((name) => ({
    name,
    bytes: Buffer.byteLength(JSON.stringify(doc[name]) ?? "", "utf8"),
  }));
}

export function analysisSchemaDocument() {
  return {
    result: "PASS",
    schema_version: ANALYSIS_FACTS_SCHEMA_VERSION,
    intake_schema_version: ANALYSIS_INTAKE_SCHEMA_VERSION,
    naming: {
      rule: CHANGE_NAMING_RULE,
      pattern: "^[a-z0-9]+-[a-z0-9-]*-[A-Za-z0-9._-]+$",
      helper: "rondo analysis template --module <module> --tfs-id <id> [--change-kind corrective|intentional]",
      note: "若规则不能唯一确定目标，保留 open_decisions，不静默假设。",
    },
    soft_tool_budget: {
      ...SOFT_TOOL_BUDGET,
      unit: "model_request_rounds",
      enforcement: "soft_hint_not_gate",
      exit_when_reached: "整理已有事实；缺口走 open_decisions 或 blocked，不继续无边界搜索。",
    },
    read_discipline: [
      "字段/参数/退出码以 rondo analysis preflight、analysis schema（`--section <name>` 按需）、template、--help 为准；禁止读取 rondo 打包 dist 反推；技能/契约只在当前工作区技能根（路径以 triage/preflight 输出 skill_root/contracts_root 为准），禁 find /、禁搜 $HOME 或全局技能目录。",
      "常规不预读契约；仅待定/审批范围/投影异常/Gate FAIL 等语义点按指针只读段落；禁读其他 openspec/changes/<other> 或 openspec/schemas/**/templates/* 当范例。",
      "同 Run 不重复读；禁整文件 cat/整目录 ls -R；定向 rg -n -m 20 --max-columns 200、wc -l、sed -n、head -n 40；每条结果 ≤80 行/≤4KB；不复读 --help/schema/已读契约。",
      "并批：同轮 3–5 条独立只读（或一条 Bash 并行/分段合并），同轮只读合并计 1 轮；checkout 可并行；跨命令绝对路径 cd <workdir>/<repo> && ...。",
      "同线索 2 轮无新证据停手；写首份工件前 ≤18–20 轮；缺口记 open_decisions/blocked。",
      "阶段边界：准入轮（无 Delivery Lead 派发）仅只读 Issue/metadata/Decision/评论，唯一出口 rondo analysis triage；禁 checkout/源码检索/OpenSpec/schema/模板/其他 Skill/交付命令；soft_tool_budget=soft_hint_not_gate（模型请求轮次；同轮并行只读合并计 1 轮；25/35 不变）：准入 ≤15 轮、正式 ≤35 轮；到限整理事实，不弱化 Gate/证据。",
    ],
    tool_output_limit: {
      ...TOOL_OUTPUT_LIMIT,
      enforcement: "read_discipline_hint",
      note: "每条工具结果目标上限（非 Gate）：超限先收窄查询，禁止整文件 cat/整目录 ls -R。",
    },
    facts_schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["change_kind", "change_ref", "verify_agent"],
      additionalProperties: true,
      properties: {
        change_kind: { type: "string", enum: [...CHANGE_KINDS] },
        change_ref: {
          type: "string",
          pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$",
          description: "稳定 Change ID，不含目录分隔符或路径跳转",
        },
        verify_agent: {
          type: "object",
          required: ["recommendation", "reason", "focus_refs"],
          properties: {
            recommendation: { type: "string", enum: ["required", "not_required"] },
            reason: { type: "string", description: "非空" },
            focus_refs: { type: "array", minItems: 1, items: { type: "string" }, description: "非空字符串数组" },
          },
        },
        ai_review: {
          type: "object",
          description: "intentional-change 必需；corrective 可选。complete 按 Schema 复核，NEEDS_REVISION 不可收口。",
          required: ["verdict", "findings_ref"],
          properties: {
            verdict: { type: "string", enum: ["APPROVED", "NEEDS_REVISION"] },
            findings_ref: { type: "string", description: "非空" },
          },
        },
        conclusion: {
          type: "object",
          description: "六字段结论：problem/approach/scope 必填非空；estimate/verify/risk 可缺省；open_decisions 可选",
          required: ["problem", "approach", "scope"],
          properties: {
            problem: { type: "string" },
            approach: { type: "string" },
            scope: { type: "string" },
            estimate: { type: "string" },
            verify: { type: "string" },
            risk: { type: "string" },
            open_decisions: {
              type: "array",
              items: {
                type: "object",
                required: ["question", "options"],
                properties: {
                  question: { type: "string" },
                  options: { type: "array", minItems: 1, items: { type: "string" } },
                  default: { type: "string" },
                },
              },
            },
          },
        },
        approval_scope: APPROVAL_SCOPE_JSON_SCHEMA,
      },
    },
    field_notes: {
      verify_agent: "reason/focus_refs 必填非空（focus_refs 为非空字符串数组）",
      ai_review: "intentional 必需、corrective 可选；存在时需 verdict（枚举）+ 非空 findings_ref；intentional 提交时不可用 NEEDS_REVISION",
      conclusion: "problem/approach/scope 必填非空字符串；estimate/verify/risk 可选字符串；open_decisions 可选数组，每项 question 非空、options 非空字符串数组（≥1）、default 可选字符串",
      approval_scope: "可选；缺失或非法不阻断人工门（自动批转人工门）；字段 shape 以 approval_scope_schema 为准，语义见 contracts/references/analysis-approval-scope-contract.md",
      gate: "draft facts 禁止含 gate；gate 仅由 analysis run 在 Gate PASS 后注入 complete 输入",
    },
    optional_fields: ["ai_review", "conclusion", "approval_scope"],
    approval_scope_schema: APPROVAL_SCOPE_JSON_SCHEMA,
    gate_facts: {
      additional_required: ["gate"],
      gate: {
        type: "object",
        required: ["result", "reasons_ref"],
        properties: {
          result: { type: "string", enum: ["PASS"] },
          reasons_ref: { type: "string", description: "openspec/changes/<ref>/logs/analysis-gate-result.json" },
        },
      },
      note: "draft facts 禁止含 gate 段；gate 只由 analysis run 在 Gate PASS 后注入 complete 输入。",
    },
    metadata_keys: {
      "analysis.change_kind": "change_kind",
      "analysis.change_ref": "change_ref",
      "analysis.verify_agent.recommendation": "verify_agent.recommendation",
      "analysis.verify_agent.reason": "verify_agent.reason",
      "analysis.verify_agent.focus_refs": "JSON 数组",
      "analysis.ai_review.verdict": "存在 ai_review 时写入",
      "analysis.ai_review.findings_ref": "存在 ai_review 时写入",
      "analysis.conclusion": "规范化 JSON；>2048B 时写 conclusion-ref/v1 指针（facts 必须位于 openspec/changes/<change_ref>/analysis-handoff.json）",
      "analysis.approval_scope": "存在时写入",
      "analysis.gate.result": "complete 写入",
      "analysis.gate.reasons_ref": "complete 写入",
      "analysis.source": "complete 写入",
      [INTAKE_FACTS_METADATA_KEY]: "rondo analysis intake --facts 写入（analysis-intake/v1），不参与 Gate metadata digest",
    },
    templates: {
      corrective: {
        facts: templateFacts("corrective", "change-corrective-0000"),
        artifacts: templateArtifacts("corrective", "change-corrective-0000"),
      },
      intentional: {
        facts: templateFacts("intentional", "change-intentional-0000"),
        artifacts: templateArtifacts("intentional", "change-intentional-0000"),
      },
      note: "模板骨架对齐 openspec/schemas/*/templates 与实测布局（含 design/spec/review/analysis-handoff）；intentional 的 ai_review.verdict=NEEDS_REVISION 为安全占位，专业复核通过后改 APPROVED 再 stage/Gate；格式以模板/preflight 为准，禁止读历史 Change 当范例。",
    },
    intake_schema: {
      schema_version: ANALYSIS_INTAKE_SCHEMA_VERSION,
      metadata_key: INTAKE_FACTS_METADATA_KEY,
      command: "rondo analysis intake --issue <id> --workspace-id <id> [--facts <file>]",
      required: ["schema", "tfs_id", "source_revision", "suggested_goal", "candidates"],
      optional: ["tfs_changed_at", "body_excerpt", "body_blank_template", "open_questions"],
      candidate_required: ["repo_id", "repo_path", "commit", "scope", "evidence"],
      scope_enum: ["in_gap", "no_gap", "unknown"],
      evidence_item: { path: "repo 相对 POSIX 路径，禁止穿越", note: "非空事实说明", lines: "[start, end]（可选，正整数）" },
      validity: "读取时核验 tfs.id/来源版本一致、repo_id/repo_path 匹配 repo-context、commit 存在且为 HEAD 祖先、证据路径在 commit 存在且 commit..HEAD 未改动；否则 usable=false 且 fallback_required=true。",
      read_response: {
        fields: ["usable", "fallback_required", "first_intake", "reasons"],
        first_intake: "metadata 无 analysis.intake_facts → first_intake=true（原因：尚无 analysis.intake_facts（首次准入/未落账正常）），准入轮走 rondo analysis triage；存在但非法/过期/依赖漂移 → first_intake=false，维持具体 reasons。",
        fallback_required: "仅正式分析轮消费：true 才完整探索，false 仅增量核验；不替代 Analysis Gate 证据。",
      },
      optional_in_triage: "--facts 在 analysis triage 可选：仅在无需深度探索已有可核验事实时传入；省略不写 analysis.intake_facts，正式分析按 fallback_required 正常探索。",
      contract: "contracts/references/analysis-intake-facts-contract.md",
    },
    triage_schema: {
      schema_version: ANALYSIS_TRIAGE_SCHEMA_VERSION,
      command: "rondo analysis triage --issue <key-or-id> --workspace-id <id> --decision-file <decision.json> [--facts <intake-facts.json>] [--registry-config <file>] [--dry-run]",
      required: ["schema", "tfs_id", "decision", "note", "rationale", "facts", "evidence_refs"],
      optional: ["tfs_changed_at", "unknowns", "candidate_repositories", "open_questions", "supersedes", "resume_ref"],
      decision_enum: ["eligible", "needs_human", "unsupported"],
      field_rules: {
        schema: ANALYSIS_TRIAGE_SCHEMA_VERSION,
        tfs_id: "必须等于 Issue metadata tfs.id",
        tfs_changed_at: "如提供必须等于 Issue metadata tfs.changed_at",
        note: "非空完整评论文本，以 /note 开头；正文完全相同按顶层评论幂等复用",
        rationale: "非空字符串",
        facts: "非空字符串数组",
        evidence_refs: "非空字符串数组",
        unknowns: "可选字符串数组",
        candidate_repositories: "可选：非空字符串或对象数组（只记录，不触发源码探索）",
        open_questions: "needs_human 必填非空字符串数组；其余可选",
        supersedes: "可选 null 或非空字符串（原样透传评论）",
        resume_ref: "可选 null 或非空字符串（原样透传评论）",
        unknown_fields: "一律拒绝（exit 2 零写）",
      },
      scope: "v1 支持 bot 共享工作区与个人工作区；个人区在 Multica 写入前执行 TFS 持有标/PAT owner 守卫，影子仍零写 noop。",
      shadow_noop: "metadata 含 tfs.bot_state → 零写 PASS noop exit 0。",
      entry_statuses: ["backlog", "todo", "in_progress", "blocked"],
      handoff_targets: {
        eligible_bug: "Bug Fix Agent（精确名称唯一解析）→ 单次 issue update status=todo + assignee（不带 --no-start），预期 Run agent_id 匹配",
        eligible_requirement: "runtime.delivery_squad_id → 单次 issue update status=todo + assignee（不带 --no-start），预期 Run squad_id 匹配",
        needs_human: "保持负责人，status=blocked（--no-start）",
        unsupported: "保持负责人；校验工作区状态表 unsupported 的 category ∈ cancelled|closed 后写 unsupported（--no-start）",
      },
      idempotency: "已存在同正文 /note 评论复用不重发；Issue 已处于目标态不重复写；响应不确定仅回读判定，部分到位/未见唯一预期 Run → UNKNOWN（exit 3），禁止二次盲写。",
      contract: "contracts/references/analysis-intake-facts-contract.md",
      handoff_contract: "analysis/references/multica-handoff-contract.md",
      exit_codes: { "0": "PASS/NOOP/dry-run", "2": "FAIL（前置/校验/目标不可解析；零写或按步骤报告）", "3": "UNKNOWN（写入不确定/回读不一致/预期 Run 未确认）", "64": "用法错误" },
    },
    commands: Object.fromEntries(Object.entries(ANALYSIS_HELP)),
    exit_codes: { "0": "PASS/NOOP/dry-run", "2": "FAIL", "3": "UNKNOWN", "64": "用法错误" },
    contracts: [
      "contracts/references/analysis-conclusion-contract.md",
      "contracts/references/analysis-open-decisions-contract.md",
      "contracts/references/analysis-approval-scope-contract.md",
      "contracts/references/analysis-source-contract.md",
      "contracts/references/analysis-intake-facts-contract.md",
    ],
  };
}
