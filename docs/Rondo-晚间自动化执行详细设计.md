# Rondo 晚间自动化执行详细设计

> 2026-12-30 · 评审稿 · 代码基线 `dev@f95326f`（Rondo 1.2.61）  
> [业务方案](./Rondo-晚间自动化执行方案.md) · [开发计划](./Rondo-晚间自动化执行开发计划.md) · [研发交付生命周期](../02-multica-delivery-lifecycle-design.md)

晚间调度负责把一次已授权的工作交接推迟到指定夜晚，在可用的服务器上分批启动，并让成员次晨查清结果。需求批准、Bug 准入、研发、验证、PR 和收口继续使用现有流程。本文定义拟实现的行为，平台能力以目标安装版本的验证结果为准。

## 1. 一次预约如何完成

例如，成员下午在原 Issue 评论“同意当前方案，今晚执行”。Delivery Lead 先登记批准，再预约当晚执行，白天不 Mention Engineer。晚间由 Rondo 复核批准版本和服务器，保留 Delivery Squad 为 Owner，向 Engineer 发出一次真实 Mention。次晨成员从原 Issue 查看 Run 和 PR，决定审查、补充条件或继续等待。

```mermaid
flowchart TD
    H["成员在原 Issue 预约或取消"] --> L["Delivery Lead 确认意图"]
    L --> B["Rondo 登记预约或撤销预约"]
    B --> I["原 Issue 的预约事实与状态"]
    A["Nightly Dispatch 定时触发"] --> D["Rondo 复核预约、授权和额度"]
    I --> D
    K["Keeper 协调服务器绑定"] --> R["当前 Runtime"]
    R --> D
    D -->|条件不足| W["暂缓或交人工处理"]
    D -->|通过| T["先登记 Attempt，再发一次启动信号"]
    T --> C{"能否确认目标 Run"}
    C -->|能| E["关联 Run，沿现有流程交付"]
    C -->|不能| U["保留现场，只核查不重发"]
    W --> M["晨间清单"]
    E --> M
    U --> M
```

| 责任方 | 唯一职责 |
| --- | --- |
| Human | 批准方案、选择执行时间、取消、确认异常处置，审查和合并 PR，验收 Bug 修复效果 |
| Delivery Lead | 理解成员意见、区分立即执行与预约、调用命令、反馈处理结果 |
| Wayfinder / Engineer / Bug Fix Agent | 分别负责准入决策、获批需求研发、缺陷诊断与修复 |
| Rondo CLI | 核验可回读事实，执行预约、计额、交接、恢复及报告，计算 Runtime 目标并执行安全改绑 |
| Keeper | 调用 `rondo runtime reconcile`，报告切换结果和需人工处理的异常 |
| Multica | 持有 Issue、Comment、Assignment、Run、Runtime 和 Autopilot，负责原生触发与排队 |

只新增一个 `Nightly Dispatch` Autopilot 和一个 `scheduled` 状态。复用原 Issue、现有 Agent 和 Skill。无需独立调度服务、数据库、审批桥或额外的 Issue Wakeup。

## 2. 可预约的工作与交接方式

预约和派发使用同一个阶段判断。CLI 从当前事实推导路由，预约时记录，派发时比对。路由变化后停止该预约，交 Lead 协调，不静默换人或换任务。

| 工作 | 可核实的进入条件 | 启动前准备及唯一启动入口 |
| --- | --- | --- |
| 已批准的 TFS 需求 | Delivery Squad 持有，原状态为 `todo` 或 `in_progress`，当前批准有效，允许开工 | 保留 Squad Owner，以 `--no-start` 恢复 `in_progress`，原生 Mention Engineer |
| 等待准入的 Bug | Wayfinder 持有，处于待准入的 `todo` 或等待补充的 `blocked`，成员明确请求继续准入，补充依据可追溯 | 保留 Wayfinder，静默恢复 `todo`，向当前 Owner 发一次经验证的 `issue rerun` |
| 已交接的 Bug | Bug Fix Agent 持有，原状态为 `todo` 或 `in_progress`，能关联到有效的 Wayfinder 交接记录且可安全继续 | 保留 Bug Fix Agent，静默恢复 `in_progress`，向当前 Owner 发一次经验证的 `issue rerun` |

**批准与预约分别生效。** [workitem approve](../rondo/src/commands/workitem/approve.ts) 已能登记批准并静默退出 `analysis_review`。预约失败时保留批准，告知成员未预约成功，不自动改成立即研发。成员撤销批准或要求修订时先撤销未派发预约，如需修订则按现有流程修订、重新批准，再由新评论预约。

**业务条件与执行身份分开校验。**

- 从 [requirement-guard.ts](../rondo/src/commands/analysis/requirement-guard.ts) 复用来源、`analysis.gate.result`、TFS ID、收口冲突和批准评论回读，直接调用 [readApprovedVerifyDecision](../rondo/src/commands/delivery/verify-decision.ts) 校验完整 Source、独立验证决定和豁免。预约绑定批准评论 ID，派发时要求仍为同一次批准。复用同一批准评论不得改写决定或版本的现有约束。
- 从 [Bug 授权](../rondo/src/commands/bug/authorization.ts) 复用来源、已固定范围和交付冲突检查。核实 [apply-decision](../rondo/src/commands/delivery/handoff.ts) 的原生交接来源、目标、Run 与当前工作项的对应关系。仅有 Owner、任意历史 Assignment 或自由文本 `/note` 均不足以证明交接。无法区分人工指派和有效交接时，暂停该直达路径，由 Lead 协调 Wayfinder 复核，禁止把进行中的修复退回准入。
- 仅对当前 Workspace 的 TFS 根 Issue 开放。已取消、已收口、`unsupported`、`in_review`、`finalize.pending`、`delivery.tfs_written=true`、未确认外部写入或身份冲突均不得自动开工。已有 Candidate 按已有事实接续，已有 PR 按原审查或明确授权的恢复流程处理。预约不授予返工权限。
- 当前预约或取消 Run 仅在 Task、Agent、Issue、Workspace 全部匹配时排除自身。其他在途 Run 不能忽略。真正研发仍检查实际执行者、活跃 Run 和业务状态，不向开工白名单加入 `scheduled`。

目标版本必须实测真实 Mention、Owner 保持、两条 Bug 的启动方式及来源回读。不可用的路径保持关闭，不用普通文本模拟 Mention，不自动改派 Owner，也不在一次交接失败后换入口补发。

## 3. 事实与存储

### 3.1 两类 Metadata

外层沿用 `Record<string,string>`，值为紧凑 JSON 字符串。以下展示解码后的示例。原 Issue 上的 `request_comment_id` 标识一次预约，作用域为 Workspace 和 Issue。所有涉及旧预约的操作都按这个 ID 比对。

**`nightly.reservation` 保存成员意图、授权引用和恢复依据。**

```json
{
  "night": "2026-12-30",
  "request_comment_id": "comment-41",
  "requested_at": "2026-12-30T09:35:00Z",
  "route": "engineer",
  "approval_ref": "comment-40",
  "original_status": "in_progress",
  "original_assignee_type": "squad",
  "original_assignee_id": "squad-1"
}
```

`requested_at` 取成员评论时间。需求保存 `approval_ref`，已交接 Bug 保存经 PoC 证实可回读的 `handoff_run_id`，待准入 Bug 使用预约评论关联补充依据。原 Owner 仅用于识别漂移。仅在需要人工处理的冲突时写 `hold_reason`，取消时增加 `cancel_comment_id`，时间、作者回读原评论。

**`nightly.dispatch` 保存一次启动尝试（Attempt）。**

```json
{
  "night": "2026-12-30",
  "request_comment_id": "comment-41",
  "claimed_at": "2026-12-30T19:30:12+08:00",
  "target_agent_id": "engineer-1",
  "target_runtime_id": "runtime-1",
  "run_id": "run-73"
}
```

| 持久化事实 | 含义 | 允许的下一步 |
| --- | --- | --- |
| 当前预约无 Attempt | 尚未占额 | 复核后派发或取消 |
| 有 Attempt，缺少 `run_id` 和 `closed_by_comment_id` | 交接待核查，含写入后进程中断 | 仅回读或按第 6 节人工处置 |
| 有 `run_id` | 已确认创建目标 Run | 查询原生执行结果及后续交付 |
| 有 `closed_by_comment_id` | 已核实未发生交接，成员授权终止本次尝试 | 保留当晚占额，下一晚可重新预约 |

两个结果字段互斥。按日期和预约 ID 关联两类事实，非法或矛盾的记录不得当成空记录。只保存当前恢复所需信息，不复制完整批准、PR、Priority、评论正文或历史数组。

### 3.2 关联与容量

首选平台支持的稳定关联标识，在启动前随 Attempt 保存，启动返回的 Run ID 也须回读核实。必须覆盖“请求已生效、响应丢失、进程重启”。仅在成功响应中返回 ID 无法单独覆盖这个场景。

如果需要差集，先验证分页、目标 Agent、触发来源和并发干扰，再将足以排除旧 Run 的最小基线随 Attempt 一次写入。不能仅凭时间、最后一个 ID 或新增数量认领。确需完整基线时只在待核查期间保留，确认或人工结案时同次写入结果并移除临时字段。

按目标版本实测整个 Issue 的 Metadata 限额，以已遇到的 8 KB 场景测试，包含已有批准、PR 和后续交付写入。容量不足且没有可靠的精简关联方式时不启动，不截断基线或删除业务事实。

### 3.3 替换与审计

预约、取消、交接结果和人工处置在原 Issue 写静默 `/note`，包含 night、预约评论 ID、事件及必要的 Run 或处置引用。仅接受来自已验证控制身份的审计记录，按预约 ID 和事件回读去重，不因审计写入失败重发启动信号。暂缓只记录首次出现或变化的原因。

同一 Issue 只保留一笔当前预约。取消后无 Attempt 可凭新评论同晚重约。过期未派发的预约不滚动，下一晚明确重约时若仍停放且现场一致，沿用最初可恢复状态。已有 Attempt 要等窗口结束、交接有定论且无在途工作或未确认副作用后才可替换。

覆盖前先确认旧记录的审计摘要可回读，再更新预约。旧 Dispatch 按自身 night 独立计额，保留到新 Attempt 写入时才替换。进程在两个 Key 更新之间退出也不能把旧 Run 算给新预约。历史报告按审计引用回查，证据缺失时标明不完整。

## 4. 命令与写入边界

```bash
rondo workitem nightly-book --issue <issue> --comment-id <request> --night <YYYY-MM-DD>
rondo workitem nightly-cancel --issue <issue> --request-comment-id <request> --comment-id <cancel>
rondo workitem nightly-dispatch [--dry-run]
rondo workitem nightly-reconcile --issue <issue> --request-comment-id <request>
rondo workitem nightly-reconcile --issue <issue> --request-comment-id <request> --close-unstarted --comment-id <decision>
rondo workitem nightly-report --night <YYYY-MM-DD> [--issue <issue>]
```

沿用 Rondo 结果约定。已确认操作返回 `PASS/0`，重放或无事可做返回 `NOOP/0`，前置条件明确不满足返回 `FAIL/2`，关键事实或写入结果无法确认返回 `UNKNOWN/3`，用法错误返回 64。返回相关 Issue、night、请求引用、原因、Run 及必要的下一步。只读报告和 Dry Run 不写锁、业务事实或评论，不触发 Run。

### 4.1 固定写入入口

试点将 Delivery Lead 和 Keeper 固定在本 Workspace 的同一受控服务器，排除自身自动改绑。四个可写命令先核实 Workspace、实际 Task/Agent、Runtime、固定 Daemon 和策略。预约、取消、人工结案由 Lead 依据本 Issue 的真实成员评论发起。普通核查只允许固定入口的 Lead 或受控派发过程补记。真实派发还须证明来自指定 Nightly Dispatch Autopilot，普通 Lead Run 即使在同一服务器也不能调用。身份无法验证就不写入。

以固定服务器上所有相关进程共享的目录按 Workspace 互斥。预约、取消、派发、恢复及 Keeper 的实际改绑共用同一把锁。锁内重读，忙时明确返回 `NOOP/busy`，不能报告预约或取消成功。进程正常退出释放锁，异常残锁经核实进程和现场后人工解除。不做跨机抢锁。

锁无法阻止 UI、原生触发器或其他客户端改写。关键写入前核对 Issue 身份、状态、Owner、来源和授权，写后回读，存在平台条件写能力时优先使用。发现漂移就停止相关操作，保留外部决定。若平台无法排除交接期间的其他启动入口，须在隔离验证中明确限制并关闭冲突入口后再启用。

### 4.2 预约与取消

1. **预约。** Lead 明确执行夜晚。CLI 验证评论属于当前 Issue、作者是有效成员、时间与请求有效，拒绝已过期窗口及旧评论覆盖新意图。按第 2 节校验后先写预约并回读，再以 `--no-start` 设为 `scheduled`，核实 Owner 未变。此状态属于 `unstarted`，独立关闭 Auto-start，验证普通同步、评论与 Mention 的实际行为。
2. **重放。** 同一评论只恢复中断的原操作。仅当原业务现场和授权仍一致、未取消、无 Attempt 且尚未完成停放时补写状态。一旦已回读到成功登记的审计事件，或无法区分登记中断和外部改动，就不再补写。已取消、已交接或已被外部推进的 Issue 不重新停放。已有有效预约时拒绝另一条预约覆盖，使用过的评论不得另约新夜晚。
3. **取消。** 核对请求 ID 与当前预约相同，取消评论明确针对该预约且不早于预约。无 Attempt 时先持久化取消引用并回读，随后只在仍为 `scheduled`、原 Owner 和业务事实一致且无冲突 Run 时静默恢复原 Status。若已恢复则幂等结束。若外部改派、改状态或改变授权，只撤销预约并说明需协调的现场，不写 Owner，不覆盖最新进度。中断后同一取消可补齐剩余恢复。
4. **重约。** 未占额且取消已处理完毕时，成员可用新的评论建立新预约，重新校验当前阶段。旧取消和旧预约重放均不得影响新意图。当晚已占额时返回已确认 Run、待核查或已结案事实，不代为取消 Run。

## 5. 晚间派发

### 5.1 时间、额度和并发

统一使用 `Asia/Shanghai`，按执行时刻确定所属窗口。窗口包含开始、不包含结束。例如，12 月 31 日 00:10 仍属于 12 月 30 日开始的夜晚。

| 约束 | 口径 |
| --- | --- |
| 派发窗口 | 每日 19:30 至次日 05:30，最后一个计划触发点为 05:00 |
| 每个半小时 | 每 Workspace 每个自然半小时段最多一个 Attempt。19:30 和 19:50 同段，20:00 进入下一段 |
| 每晚 | 每 Workspace 试点 1 单，扩量后最多 3 单。同一 Issue 同晚最多一个 Attempt |
| 计额时点 | Attempt 持久化即占额。已确认、待核查、人工终止和后续 Run 取消均不退额。暂缓、预检失败和取消未派发预约不占额 |
| 运行并发 | 由 Daemon、Runtime、Agent 实际槽位共同限制。Wayfinder 后续交给 Bug Fix 不再占 Issue 额度，仍消耗 Run 槽位 |

Schedule、Run now、延迟执行和顺序重入使用相同口径。用 `claimed_at` 归属半小时段，不按调用次数计数。05:30 停止新增派发，已入队或执行中的任务继续。

### 5.2 一次调度

1. 验证入口并获取锁，按实际时间核对窗口。读取当晚所有 Attempt 和预约。优先验证原生 Metadata 查询能否完整覆盖两类记录和所有状态，必要时采用全状态分页并在本地筛选。不能只查 `scheduled`。读不全、额度不可信或扫描期间数据不一致时停止本轮，禁止按零处理。
2. 按第 6 节核查未确认交接。统计当晚及当前半小时段占额，达到任一上限即停止。按原生 Priority、预约时间、Issue 标识稳定排序，仅选当晚有效、未取消、未暂停、仍停放且无当晚 Attempt 的预约。
3. 逐项回读授权与路由、在途 Run、交付冲突、可接续条件、实际 Agent → Runtime → Daemon 绑定。可解释的在途 Run 或临时环境不可用时，暂缓该项并检查下一项。授权漂移、来源冲突或无法解释的执行记录交人工处理，在预约上写入并回读 `hold_reason`，后续轮次排除此请求，待成员取消后重新预约。保留当前业务状态，不强制改成 `blocked`。
4. 核实关联证据和容量，重新核对时间段及额度，写入并回读一笔 Attempt。写入结果不明时停止本轮，先核实该写入，无论如何不能继续选择第二单。
5. 按第 2 节静默准备状态并回读。发信号前再次检查窗口、所属时段、目标绑定和并发变化。如已跨段、越过截止点或现场改变，不启动，保留 Attempt 进入核查。否则只调用一次选定的原生启动入口。
6. 有界回读目标 Run，按第 6 节确认或保留待核查，结束本轮。锁仅覆盖控制操作，不等待研发结束。Dry Run 使用相同只读判断，列明候选、额度与原因，结果仅代表查询时刻。

**写入可见性是额度成立的前提。** 试点要验证写后跨进程可见、列表分页和查询延迟。若索引滞后则采用已证实完整的读取路径。Attempt 写入无法查明或发生系统性读取异常时，按开发计划的暂停步骤冻结新增派发，不能把下一次定时触发当作自动恢复。

## 6. 交接确认与人工恢复

确认 Run 必须唯一关联本次启动，匹配 Workspace、Issue、目标 Agent、触发来源与实际执行环境。平台尚未分配 Runtime 的排队 Run 可凭唯一关联记录 Run ID，标明待核实执行位置。领取后核对实际 Runtime，错绑时暂停新增派发。确认 Run 只说明交接已发生。

| 现场 | 操作 |
| --- | --- |
| 请求超时，但能唯一关联目标 Run | 补记 `run_id` 并回读，清理临时基线，禁止重发 |
| 查不到 Run、多个可能 Run、来源不符或证据缺失 | 保留 `UNKNOWN`，核实原始触发、队列、历史 Run、分支、Commit 和 PR。重复交付疑似时暂停新增派发 |
| 有明确证据证明从未交接 | 成员在原 Issue 明确授权终止该次尝试，Lead 执行 `nightly-reconcile --close-unstarted` |
| 已有 Run 但研发失败、PR 不明或需要返工 | 保留 Run 引用，按现有研发、PR 核查与授权流程处理，不作为未启动结案 |

普通 `nightly-reconcile` 只能补记唯一确认结果，不发启动信号。人工结案要求绑定当前请求、核实晚于 Attempt 的真实决定评论和明确未启动证据，例如平台确认拒绝且未入队，或完整的控制 Run 执行记录能证实进程在发信号之前退出。Lead 核实人工判断和证据引用，CLI 验证评论归属、请求身份、时序及可回读的冲突事实，不解析评论作业务裁决。仅有空列表、超时或成员希望重试均不充分。发现可能属于本次交接的 Run、排队请求或外部交付冲突时拒绝结案。

结案先写入 `closed_by_comment_id` 并回读，再按取消相同的漂移保护恢复本次控制操作造成的停放或准备状态。重放只补齐未完成步骤，不删除 Attempt、不释放当晚额度。下一晚可凭新评论预约。无法确认的现场继续保留并人工核查。

## 7. Keeper 与服务器策略

沿用 [Keeper](../agents/keeper-agent/instructions.md) 和现有单个 Autopilot，统一调用 [runtime reconcile](../rondo/src/commands/runtime/reconcile.ts)。管理员在同一 Trigger 配置中覆盖晚间准备和晨间回切时点。每次执行按当前时间选策略，延迟 Run 不沿用计划触发时的目标。

- `RONDO_NIGHTLY_POLICY` 为 Workspace 共享配置，包含时区、派发窗口、服务器优先窗口（18:30 至次日 08:30）、`max_issues_per_night` 和允许的服务器 Daemon。未启用夜间能力的 Workspace 维持原有行为。
- `RONDO_RUNTIME_POLICY` 仅为需自动改绑的 Agent 增加可选 `nightly_runtime_id`。窗口内按指定目标协调，窗口外采用 primary/fallback。固定在服务器的 Agent 无需伪造主备。派发统一核实当前 Workspace 中实际绑定、在线状态和 Daemon 白名单，不依赖 Keeper 上一次输出。
- **改绑看 Agent 的全部在途工作。** 在共用锁内重查当前绑定、排队与活跃 Run、待确认写入及仍依赖本机的任务。目标相同则不写。无法安全改绑时保留原绑定，晨间回切同样处理。改绑结果不明时只回读，不迁移或中断 Run。
- **接续看本 Issue。** 能确认尚未开工且远端输入完整的新任务无需检查无关个人目录。已开工的工作须证明所需提交、Candidate 和交付事实可从服务器恢复。仅有本地成果或接续依据不明时暂缓。个人机离线本身不能证明安全或不安全。

## 8. 执行说明与晨间反馈

实施时只在对应入口保留以下说明。方法沿用 [native-workspace](../skills/native-workspace/SKILL.md) 和 [pull-request](../skills/pull-request/SKILL.md)，不新增夜间 Skill。

| 入口 | 面向执行者的内容 |
| --- | --- |
| [Delivery Lead](../agents/delivery-lead/instructions.md) | 按成员意图选择立即交接、预约或取消。批准并预约时先登记批准，再用 `nightly-book` 预约，反馈两项结果。用 `nightly-cancel` 撤销指定预约。预约期间不提前交接。核查或获明确授权终止未启动尝试时使用 `nightly-reconcile`。 |
| Nightly Dispatch Prompt | 执行一次 `rondo workitem nightly-dispatch`，简要报告结果和需要人工处理的事项。 |
| Engineer、Wayfinder、Bug Fix Agent | 当前 Issue 为 `scheduled` 时保留成果，等待调度，不推进专业执行。 |
| Keeper | 沿用现有执行说明。 |

晨间按预约评论逐项列出派发事实、当前执行与交付结果、下一步和原始引用。以 Issue 后续 Run、PR 和 Finalize 为准。Wayfinder 已结束、Bug Fix 仍在执行时显示修复中。发现同一 TFS 工作项关联多个 Issue 时保留明细并标记冲突。

| Issue | 派发事实 | 当前结果 | 下一步 |
| --- | --- | --- | --- |
| DF-101 | 已确认 Run | PR 待审查 | Human Review |
| DF-102 | 已确认 Run | Bug Fix 执行中 | 等待结果 |
| DF-103 | 已占额，待核查 | 启动响应丢失 | 核查队列、Run 和 PR |
| DF-104 | 未派发 | 额度已满 | 白天处理或重新预约 |

示例为扩量后的一个夜晚。4 笔预约，3 笔 Attempt，2 笔确认，1 笔待核查。按预约 ID 去重，核对 Attempt 总数等于已确认、待核查和人工终止之和。取消和未派发单独可见，PR 数与需人处理数作为可重叠的观察值。报告只读，不自动补发、重约、验收或合并。
