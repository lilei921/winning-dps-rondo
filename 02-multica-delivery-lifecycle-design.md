# Multica 研发交付生命周期设计方案

> Version: 1.6.15  
> Date: 2026-11-28  
> Status: 仓内现行设计基线；真实环境验收见 [07](07-multica-openspec-implementation-roadmap.md)  
> 上位规范：[01](01-multica-openspec-design-guideline.md)；专业契约：[03](03-workitem-analysis-design.md)、[04](04-engineer-development-design.md)、[05](05-openspec-schema-implementation-design.md)、[06](06-method-skill-library-implementation-design.md)。

<a id="delivery-scope"></a>

## 1. 文档定位与目标

以一个 Multica Issue 组织工作、原生 Assignment / Run / Comment / @mention 协作；Requirement 在确有工程增量时使用一个 OpenSpec Change，Bug 直接诊断修复。Human 负责需要授权的决定；专业 Agent 负责语义结果；Rondo 负责确定性校验、执行及事实登记。生命周期不是新的 Workflow Runner，不将专业步骤投影成子 Issue 或 Stage。

## 2. 总体架构

| 对象 | 责任 |
|---|---|
| TFS Sync Agent | 按 WIQL 同步 TFS 来源至 Multica |
| Wayfinder Agent | 准入判断、记录 Decision、执行交接 |
| Delivery Squad | Requirement 的协作容器；Delivery Lead + Workitem Analyst + Feature Agent + Engineer |
| Delivery Lead | 语义协调、Human Approval 登记、原生交接与异常处理 |
| Workitem Analyst | 现有功能需求与问题分析、工程增量判断、必要 OpenSpec 准备 |
| Feature Agent | 新增业务功能需求探索、Human 多轮协同设计、必要 OpenSpec 准备 |
| Engineer | 获批 Change 的实施、验证、研发工件发布及 PR |
| Bug Fix Agent | 独立 Bug 诊断、修复、验证和 PR；不使用 OpenSpec |
| PR Status Sync Agent | 巡检已登记 PR，按事实触发最终收口及必要 TFS 子任务规划 |
| Keeper | Workspace Runtime 主备协调；不参与业务交付 |
| Independent Verification | Human 决策。需求和 Bug 收口时均跳过独立验收结果检查（见 §9） |

实际注册、绑定及 Autopilot 以 [provisioning.json](workspace-config/provisioning.json)、[Agent Instructions](agents/) 和 [Squad Instructions](squads/squad-instructions.md) 为准。角色没有隐式全局权限。

```mermaid
flowchart TD
  T[TFS Work Item] --> W[Wayfinder]
  W -->|accepted: Bug| B[Bug Fix Agent]
  W -->|accepted: Requirement| L[Delivery Squad / Lead]
  L -->|现有功能需求| A[Workitem Analyst]
  L -->|新增业务功能| FA[Feature Agent]
  FA <-->|多轮协同设计| HU[Human]
  FA -->|无需工程增量| N
  FA -->|有工程增量且设计明确| R
  W -->|needs_human| H[blocked]
  W -->|unsupported| U[unsupported]
  A -->|无需工程增量| N[普通 Comment / 语义协调]
  A -->|有工程增量| R[analysis_review]
  R -->|Human Approval| E[Engineer]
  E --> P[PR Preparation / Materialization]
  B --> P
  P --> I[in_review]
  I -->|全部 completed| F[Workitem Finalize / 适用 Gate]
  I -->|abandoned| X[停止 / Human 决定]
  F -->|收口成功| D[done]
```

## 3. 公共运行机制

<a id="delivery-gates"></a>

- 原生 Issue Status、Assignment、Run、Comment 为 Delivery Truth。一个 Issue 的状态不等于某个 Run 已成功；新 Run 是否启动按原生实际结果确认。Lead 完成本轮协调后退出，不持续轮询等待。
- Gate 是现有 Rondo 硬条件，不是独立执行角色。语义判断不可由字段存在、关键词或固定 Prompt 序列代替。
- `PASS` 表示当前操作已确认成功；`FAIL` 表示已确认条件不满足；`UNKNOWN` 表示必要事实无法确认。失败修正实际原因，未知先回核，不绕过授权或重复未知副作用。
- 已有可信事实按需复用，外部写入结果不明时回读确认。Human 评论触发的 Run 按当前线程回复；普通说明与正式 Decision / Approval 区分。单 Issue CLI 默认从当前 Multica Task Context 取身份；批量 Autopilot 的后续命令显式传入 Issue。

<a id="delivery-stage"></a>

正常协作不创建 Development Sub-Issues、Task Set 或原生 Stage。需要独立验证时按实际可用成员交接；无合适成员报告能力缺口。

## 4. TFS Sync 与 Wayfinder 准入

### 4.1 来源同步

TFS Sync Agent 直接执行 `rondo workitem sync-issue --wiql "<query>"`，WIQL 由其 [instructions.md](agents/tfs-sync-agent/instructions.md) 维护。Rondo 读取 TFS Work Item、更新来源及附件等必要信息；使用 Project 级配置与来源身份避免重复 Issue。自动入口创建或同步至 Wayfinder，遵循原生启动契约。已确认成功的写入不回滚；来源变化对已生效交付的影响由当前事实和 Human 决定，不覆盖有效下游工作。

<a id="delivery-intake"></a>

### 4.1.1 Wayfinder

准入仅核实 Business Scope、Repository Discovery、Processing Capability：
- 业务属于支持范围；定位能够支撑后续处理的仓库即可，不要求确定最终全部修改文件或完整根因。
- Bug 支持；Requirement 支持当前业务与工程能力范围内的需求分析、设计及研发。
- 已授权的远程只读 MCP、Resource label 及源码作为证据；可信已有 Decision 可复用，按变化增量重评。

在当前 Issue 使用 `/note` 记录 Decision、依据、来源版本和必要 Evidence。确认已登记后执行 `rondo workitem apply-decision --decision <accepted|needs_human|unsupported>`。

| Decision | 后续 |
|---|---|
| accepted | 按 TFS 来源类型交给 Bug Fix Agent 或 Delivery Squad；确认原生交接结果 |
| needs_human | 保留 Wayfinder 指派，进入 blocked；说明待确认事项 |
| unsupported | 保留 Wayfinder 指派，进入 unsupported；明确依据 |

暂时故障或证据不足不等同 unsupported。明确直接指派不强制补 Wayfinder；各下游仍需其自身适用的授权和质量条件。

### 4.2 Issue Status

| Status | 语义 |
|---|---|
| todo | 已同步待准入/工作启动 |
| in_progress | 获准的专业执行 |
| analysis_review | 当前固定工程契约等待 Human Approval |
| in_review | 实际 PR 已全部登记，等待外部 PR 终态 |
| blocked | 关键事实、授权、异常或 PR 恢复待处理 |
| unsupported | 已确认不在支持/授权范围 |
| done | 已确认最终收口；仅残留 pending 时按恢复路径清理 |

原生其他状态按平台配置使用，不建立第二套状态机。无工程增量时 Analyst 普通 Comment，不由文档推断或强制写入 done/TFS 状态。

## 5. Analysis 与审核提交

<a id="section-5-3"></a>

Delivery Lead 按实际业务意图选择专业成员：Workitem Analyst 分析现有功能需求与问题，Feature Agent 与 Human 协同探索和设计新增业务功能。两者按 [03](03-workitem-analysis-design.md) 判断工程增量：无增量回流普通 Comment；有增量且需求与方案明确后提交工程契约审核；关键事实或授权不足时澄清或报告实际阻断。

Feature Agent 复用当前 TFS Requirement 与原 Issue 的 Comment / Thread、@mention、Run。正常多轮沟通保持 `in_progress`，每轮记录实际结论与待决事项后结束，由 Human @mention 继续；不新增状态、子 Issue 或会话服务。正式审核与研发仍使用既有 TFS ID、Change Identity、Gate、Human Approval 和交付契约。

`rondo openspec submit-review` 完成确定性检查、固定版本发布与审核状态确认。Gate 及工程契约见 [05 §8](05-openspec-schema-implementation-design.md#openspec-schema-section-15)，专业摘要与异常处理见 [03 §12](03-workitem-analysis-design.md#analysis-section-12)。

<a id="human-analysis-review"></a>

## 6. Human Analysis Review

Human 审核对象为固定 `analysis.source`；Lead 理解真实 Human 评论及附加条件。明确批准时调用：

```bash
rondo workitem approve --comment-id <id> --commit <sha> --verify-required <true|false> [--waive-tasks <refs>]
```

批准须对应当前审核 Commit；豁免必须是 Human 明确批准的完整任务集合。CLI 登记 `analysis.human_approval`、回读并将适用 Requirement 转入 in_progress，不自行启动 Run。Lead 根据决定原生 @mention Engineer。拒绝时不推进研发；Human 要求实质修订时，Lead 确认修订授权，按需使用 `multica issue status <issue> in_progress --no-start` 恢复审核中的 Issue，确认后原生 @mention 原专业成员定向修改并重新提交固定审核版本。修订期间不依据待替换版本登记批准或派发研发；新版本须获得明确批准。模糊授权先澄清。专业 Gate PASS 不能替代 Human Approval，普通建议不能视为批准。

<a id="development-materialization"></a>

## 7. Development Runtime

Engineer 以当前 Issue 的获批 Change 为工作对象，使用 `rondo openspec read` 读取批准版本。需要本地仓时使用 native-workspace，使用实际 Task workdir 中的根仓和业务仓。完整授权 Scope 与实际 PR 集合分离，不按技术栈或每个 Task 创建 Run。跨 Runtime 依赖固定 Git 来源、已登记事实和可获取的 Candidate，而不是旧 Run 本地目录。

<a id="development-execution"></a>

## 8. Development Completion

Engineer 对获批 Change 的真实实现、验证、Code Review、Tasks 进度、研发工件发布与 PR 负责；Bug Fix Agent 对直接 Bug 修复负责。Materialize 前必须满足适用完成条件，具体工程质量、发布顺序及 PR 契约由 [04](04-engineer-development-design.md) 维护，Tasks 与豁免语义见 [05 §6](05-openspec-schema-implementation-design.md#task-identity-contract)。

<a id="independent-verification"></a>

## 9. Independent Verification

Workitem Analyst 或 Feature Agent 按 [03 §10](03-workitem-analysis-design.md#analysis-section-10) 提出专业建议，Human 决定，Lead 负责理解决定及协调。Requirement 通过 `workitem approve --verify-required true|false` 登记明确决定；独立 Bug 消费已有 `verify_agent.required` 字符串事实。数据类型及批准绑定见 [01 §1.8](01-multica-openspec-design-guideline.md#issue-metadata-design)。独立验收应针对真实候选版本与批准要求，不替代开发侧验证和 Code Review，也不默认新增 Stage 或工件。

当前未配置 Verify Agent，Rondo 尚不能核验独立验收结果。PR Materialize 不依赖独立验收结果。需要独立验收时由 Human 协调。

[Finalize Prepare](rondo/src/commands/delivery/finalize.ts) 对需求和 Bug 采用相同规则。需求的 `analysis.human_approval.verify_agent_required=true` 或 Bug 的 `verify_agent.required="true"` 时，保留原值，跳过独立验收结果检查并输出 `steps.independent_verification.status="skipped"`。其他检查通过后可继续自动收口，收口成功不代表已通过独立验收。

[需求 Gate](rondo/src/commands/delivery/requirement-mode.ts) 仍校验分析结果、审批记录和批准版本。[Bug Gate](rondo/src/commands/bug/finalize-facts.ts) 仍校验仓库范围、回归验证、开发侧验证、Code Review 和候选版本。

## 10. PR Preparation 与 Materialization

Bug 和 Requirement 共用 pull-request Skill，专业输入、准备和物化契约由 [04 §9](04-engineer-development-design.md#development-section-09) 维护。全部适用 PR 已登记才进入 in_review；PR 合并由 Human 或授权外部机制完成，不属于 Lead 或 Engineer 的职责。

<a id="pr-status-sync"></a>

## 11. PR Status Sync 与异常

PR Status Sync Agent 直接执行 `rondo pr reconcile-status`。常规扫描 in_review / blocked；按需恢复 done 中残留 finalize.pending。以 Issue `pr` 中已经登记的仓库和 PR 身份查询 TFS；不依赖全量仓库映射。

| 已确认结果 | 行为 |
|---|---|
| active 或部分 completed | noop；不反复写评论、改变流向或唤醒 |
| 全部 completed | 确认适用状态后登记/复用 finalize.pending，返回 finalize / resume_finalize |
| abandoned | 停止受影响交付，保留事实并等待 Human |
| unknown | 核实原因，未确认前不推进 |

Human 明确要求恢复 abandoned PR 时，Lead 核实范围，调用 `rondo pr resume --comment-id <id> --next REWORK|RECREATE_PR`。REWORK 使受影响的准备事实失效；RECREATE_PR 只在 Candidate 未变化且证据有效时解除已确认 abandoned 的外部身份。Bug 混合状态需要 Human 决策。CLI 不启动 Run；由原生状态操作和交接继续授权工作。不自行丢弃其他有效 PR。

<a id="delivery-finalization"></a>

## 12. Workitem Finalize

### 12.1 收口与恢复

PR Status Sync Agent 对 finalize / resume_finalize 调用 [workitem-finalize](skills/workitem-finalize/SKILL.md)：

- Bug：`workitem finalize --phase prepare --issue <KEY>` → `workitem writeback --issue <KEY>` → `workitem finalize --phase complete --issue <KEY>`。无 OpenSpec Archive、无 TFS 子任务规划。
- Requirement：`rondo repo prepare-archive --issue <KEY>` 返回实际根仓；同一分析根仓 URL / branch 的本轮 Issue 可复用。依次 Prepare、Writeback、Complete，使用实际 root_repo。
- Prepare 核验已登记 PR 的真实终态、适用 Change / 交付事实，并准备必要 Archive；TFS Writeback 成功后才 Complete。Requirement 归档使用固定分析来源，具体工程契约见 [05 §9](05-openspec-schema-implementation-design.md#openspec-schema-section-16)。
- Prepare 返回 PASS/prepared、Writeback 非 Inspect 的实际操作 PASS、Complete PASS/done 才继续或确认完成。已 done 且残留 pending 按恢复命令清理，不重新推进交付。失败或未知先核实当前结果，保留已成功副作用和工作区。

### 12.2 Requirement TFS 子任务与估时

以批准版本的 tasks.md 和实际 PR 业务 Commit 为输入。先使用 `rondo workitem writeback --issue <KEY> --root-repo "<root_repo>" --inspect`；saved_plan=true 则复用，不重新规划。否则 PR Status Sync Agent 依据 approved_tasks 和 commits 作语义归并，Rondo 校验与物化。

- 合理归并为 1–5 个子任务，数量不超过可用未占用的唯一真实业务 Commit 数；任务必须有准确且互不重复的总结。
- 每项估时 0.5–4 小时；source_refs 引用批准任务编号；每个任务至少关联一个真实 Commit，所有任务之间 Commit 不重复。使用 Inspect 返回 owners 为空的 Commit、repo_key 和完整 SHA；冲突时不迁移/删除外部关联。
- JSON 计划格式：`{"tasks":[{"summary":"任务总结","estimate_hours":2,"source_refs":["1.1"],"commits":[{"repo_key":"winning-dps-df-example","sha":"<完整SHA>"}]}]}`。通过 `--task-plan <plan.json>` 提交；确定性计划登记在 `delivery.tfs_task_plan`，恢复复用既有计划。
- TFS 子任务创建时 `OriginalEstimate = RemainingWork = estimate_hours`，不写 `CompletedWork`；关闭时保留 `OriginalEstimate`，设置 `RemainingWork=0`、`CompletedWork=OriginalEstimate`。按估计回填完成工时是现有管理约定，不是实际投入的测量。Rondo 核对工时、准确仓库身份、Commit 独占、父子关联及真实外部状态；不以 OpenSpec Task 数量直接生成 TFS Task。
- Bug 跳过子任务；未知来源类型停止。写回已确认后才写 `delivery.tfs_written`，Complete 再确认必要的外部真实状态。

<a id="final-completion"></a>

### 12.3 最终完成

TFS Writeback 的业务目标：

| 对象 | 目标状态 |
|---|---|
| Requirement 父项 | 已解决 |
| Requirement 子任务 | 已关闭 |
| 独立 Bug 工作项 | 活动 |

父项写回须有本次交付评论，状态及评论经确认后才登记 `delivery.tfs_written`。Bug 不创建子任务或写入其工时。TFS 状态与 Multica `done` 不等价。

Complete 在适用 Prepare、已确认 PR 和 TFS 回写的基础上再次核实必要外部真实状态（Requirement 含 Archive 与子任务）。Rondo 按已确认事实模板化生成 Final Delivery Summary，发布至当前 Issue；已有同一摘要时按正文认领并复用，不以摘要引用缺失为由重复发布。`delivery.summary_comment_id` 仅为已发布 Comment 的引用，不能替代真实交付事实。摘要成功生成/复用后才设置 Issue `done`，并清除 `finalize.pending`；已 done 的残留 pending 按恢复契约清理。未知结果不能单凭 Metadata PASS 或手工设 done 推进。实现见 [writeback.ts](rondo/src/commands/tfs/writeback.ts)、[requirement-tasks.ts](rondo/src/commands/tfs/requirement-tasks.ts)、[summary.ts](rondo/src/commands/delivery/summary.ts)、[finalize.ts](rondo/src/commands/delivery/finalize.ts)。

<a id="delivery-facts"></a>

## 13. 跨阶段事实

数据格式、Key 及写入 Owner 统一见 [01 §1.8](01-multica-openspec-design-guideline.md#issue-metadata-design)。交付协调消费已经确认的跨阶段事实；专业结论与证据引用使用现有 Comment，工程正文与外部事实分别由 OpenSpec/Git 和 TFS 持有。

<a id="runtime-reconcile"></a>

## 14. 黑灯计划：Keeper Runtime 自动协调

Keeper 为 Squad 外基础设施 Agent，固定服务器 Runtime、计划单并发，Autopilot run_only，直接调用 `rondo runtime reconcile`。管理员维护各 Workspace 的 `RONDO_RUNTIME_POLICY` JSON Object：Agent Name → {primary_runtime_id, fallback_runtime_id}；两个 ID 必须不同，Keeper 不参与自动改绑。模板和维护说明见 [.claude/skills/rondo-sync/config/runtime-policy.md](.claude/skills/rondo-sync/config/runtime-policy.md)。

| Primary | Fallback | 动作 |
|---|---|---|
| online | 任意 | 目标 Primary |
| offline | online | 目标 Fallback |
| offline | offline | FAIL，保留绑定 |
| 未知或无法核实 | 任意 | UNKNOWN，保留绑定 |

CLI 一次读取 Agent / Runtime 列表，按准确名称与 ID 校验；当前已为目标时不写；成功响应确认即结束，未知响应回读，不重复写。单 Agent 错误不阻断其他有效项；`--dry-run` 只预览。允许不同 Provider，模型配置兼容性由管理员评估。代码未实现 Run 迁移或活跃 Run 门禁，不声称一定不打断已有运行；实际平台行为和 PoC 见 [07](07-multica-openspec-implementation-roadmap.md)。

配置建议按当前 provisioning 的 schedule_note：Asia/Shanghai 08:00–10:00、17:00–19:00，每十分钟；人工启用 Trigger，先完成 PoC。Run 调度、恢复、并发保持 Multica 原生负责，不新增监控服务或业务恢复 Agent。

## 独立 Issue 的 TFS 需求登记与成果补录（TFS Record Agent）

Human 在非 TFS 来源的独立 Issue 中 @mention TFS Record Agent。按本次请求决定登记范围，不改变 Issue 状态、Owner、正文或 OpenSpec，不触发正式研发和 Finalize。Agent 独立运行，不加入 Squad，不设 Autopilot，不新增 Skill。

### 需求登记

- `mode=requirement` 适用于 `backlog / todo / in_progress / analysis_review / blocked / in_review / done`。Inspect 和执行均跳过 PR、Commit 与任务校验。首次仅创建一个需求，指派当前 PAT 账号，回读确认“已建议”。不得创建任务、登记工时或推进状态。
- 业务诉求写入需求描述，已确认的实施或设计方案按需写入 `Winning.Demand.Analysis`。已有登记需求仅补充空白分析或已识别的空模板，按 TFS Revision 条件写入并回读。相同内容跳过，不同内容停止，不回退状态。
- 首次创建与成果补录共用父项身份和未确认创建恢复机制。确认关联后清除父项创建标记，初始状态和请求的方案回读确认后，`tfs.record_plan` 才精简为 `mode/type/project/parent_id`。后续明确请求成果补录时，核对原关联、父项状态及无子项，按真实成果校验后再固定成果计划。禁止反向切换或绕过未确认创建。

### 成果补录

仅接受 `in_review / done` 的独立 Issue，包含 Human 要求补录为需求的真实缺陷修复。以下任务、工时、Commit 与解决需求的规则只适用于成果补录。

- `rondo workitem record --inspect --mode delivery [--issue <key-or-id>] [--pr-url <url>] [--commit-url <url>]` 只读返回当前 Issue、评论、已有父项、固定计划与已核验 completed PR 或直接交付 Commit 候选和既有归属。无显式 Issue 时用原生 Runtime 上下文。无需 Checkout；OpenSpec 存在时 Agent 按需读取真实工程契约。
- `rondo workitem record --plan <plan.json> [--issue <key-or-id>]` 使用配置的 TFS_PROJECT，直接补录计划含 `title/description/tasks`，复用已登记需求时以 TFS 父项为准，仅提交 `mode=delivery`、任务及交付信息，按需提供 `pr_urls/commit_urls`；CLI 固定类型为 `需求`，输入无需 `type`，显式非需求类型拒绝，每项任务含 `summary/description/estimate_hours`，代码研发必填 `commits[{repo_key,sha}]`，可选 `completed_hours`。新建父需求及子任务统一指派当前 PAT 对应账号，恢复不重新指派。计划可选 fields（父需求）及 task_fields（所有子任务），以 TFS Reference Name 为键、JSON 标量为值；用于传递业务字段、Area/Iteration、Tags、排期等，不覆盖 CLI 管理字段，实际日期由 Agent 填写并随计划固定。TFS 负责业务字段规则及规范化，CLI 校验输入结构和管理字段边界、回读核心创建事实，不逐项比较普通业务字段；决定 Commit 策略的现场支持分类字段必须回读确认；现场支持已有任务和每次新建任务回读时确认分类及无计划外 Commit，异常停止后续创建；父项已关联、尚无任何子项且无未确认创建时，可仅修正 task_fields，不改变研发事实或需求字段。首次补录自动纳入已登记 PR；未登记可补充真实 PR URL。已有外部写入或未确认创建时，恢复及 Inspect 使用固定计划内的 PR/Commit 范围，不追加后来登记的成果；固定现场支持计划与后来登记的 PR 冲突时，两者均停止并报告冲突，不改变分类或计划。直接交付可提供 TFS Commit URL，CLI 核验完整 SHA、真实仓库与实际改动，Agent 根据 Issue 真实研发事实确认交付归属；不凭 Run Duration 生成工时。成果补录至少一项真实任务，1–5 项、0.5–4 小时/项为建议而非门禁；代码研发每项任务至少关联一个已核验的真实 Commit，任务数不得超过可用 Commit 数，同一 Commit 全局独占；无可用 Commit 不创建父项或子任务。现场支持使用 `fields["Microsoft.VSTS.CMMI.RequirementType"]="支持单"` 与 `task_fields["Microsoft.VSTS.Common.Discipline"]="环境搭建/现场支持"`，两者同时匹配才免除 Commit 要求，不允许 PR/Commit 交付成果，任务 `commits` 可缺省或为空。Agent 根据真实工作及支持成果规划任务和工时，CLI 确认分类，复用父子任务创建、工时及收口；固定计划不得改变 Commit 校验策略。实际工时有明确依据时填写 completed_hours，否则估算回填。

### 关联与恢复

- 首次外部写入前固定 `tfs.record_plan`，父项描述同时写稳定身份及 Issue 引用；已有 source=issue、固定计划和 tfs.id 时直接回读，不再依赖可编辑描述；未关联时查询描述并核对稳定身份，不写技术性 Tag；已有关联但不属于本补录计划的父项不自动修改。成果补录时，子任务复用现有稳定身份创建、父子关系、Commit 独占及工时回读能力，不依赖 OpenSpec。代码研发复用 link-commits 确认每个 Commit 的正向关联和反向独占归属（含恢复），确认后才关闭任务，全部任务完成后解决需求；需求目标已解决、已完成任务已关闭（RW=0，CW 为已确认实际工时或 OE 估算回填），不降级已验证/关闭父项。
- 回读确认父项后登记 `source=issue` 及 `tfs.id/type/url`；TFS 同步创建的 Issue 继续使用 `source=tfs`，不新增 `tfs.source`。已有冲突来源不覆盖，保留 Issue 原状态和交付事实。Sync 在 Workspace 内按 tfs.id 查找关联并核实 tfs.url（原生同步未完成初始化的恢复除外），按 source 判断来源；已关联但 source 缺失且含补录身份时返回 UNKNOWN。父项创建至 Metadata 写回的窗口由父项描述稳定身份保护，不创建反向 Issue。非 TFS 来源不覆盖原正文。重复触发复用固定计划和既有 TFS 记录，部分失败仅恢复缺失操作；恢复须执行 `rondo workitem record --mode <mode>`，与原计划模式不一致时停止。计划内 pending_create 仅在创建前记录父项（0）或子项序号，父项在完整关联写回确认后、子项在创建确认后或明确拒绝时清除；未知且查无稳定身份时停止，人工核实无写入后才清除该标记。不盲目 POST。同步跳过非 TFS 来源关联或尚无关联但含描述身份的父项，不占用 50 项同步额度；独立 Issue 不进入正式 Finalize。
- 同一 Issue 登记与补录必须串行；正式部署前验证各适用状态下的原生 @mention、需求初始状态与分析字段写入、运行时串行性、TFS 2018 描述身份查询、需求及子任务必填字段、人员归属，未验证前不启用生产补录。无需新增状态机或第三事实库。

第一阶段不自动认领无本补录身份的既有父项，不增加批量补录或独立状态机；按真实场景验证后再扩展。正式研发管理规则及原有 TFS Writeback 保持不变。
