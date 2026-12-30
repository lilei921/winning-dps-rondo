# Rondo 晚间自动化执行详细设计

> 2026-12-30 · 评审稿 · 代码基线 `dev@f95326f`（Rondo 1.2.61）  
> [业务方案](./Rondo-晚间自动化执行方案.md) · [开发计划](./Rondo-晚间自动化执行开发计划.md) · [研发交付生命周期](../02-multica-delivery-lifecycle-design.md)

晚间调度负责把一次已授权的工作交接推迟到指定夜晚，在可用的服务器上分批启动，并让成员次晨查清结果。需求批准、Bug 准入、研发、验证、PR 和收口继续使用现有流程。本文定义拟实现的行为，平台能力以目标安装版本的验证结果为准。

## 1. 一次预约如何完成

例如，成员下午在原 Issue 评论“同意当前方案，今晚执行”。Delivery Lead 先登记批准，再预约当晚执行，白天不 Mention Engineer。晚间由 Rondo 复核批准版本和服务器，保留 Delivery Squad 为 Owner，向 Engineer 发出一次真实 Mention。次晨成员从原 Issue 查看 Run 和 PR，决定审查、补充条件或继续等待。

试点由 Lead 和试点负责人选择已批准的优化需求、有复现依据的 Bug。现场支持、仍在讨论的新功能和复杂返工由人工协调。CLI 只检查可核实的来源、授权和执行条件。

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

### 2.1 路由依据

| 工作 | 可核实的进入条件 | 启动前准备及唯一启动入口 |
| --- | --- | --- |
| 已批准的 TFS 需求 | Delivery Squad 持有，原状态为 `todo` 或 `in_progress`，当前批准有效，允许开工 | 保留 Squad Owner，以 `--no-start` 恢复 `in_progress`，原生 Mention Engineer |
| 等待准入的 Bug | Wayfinder 持有，处于待准入的 `todo` 或等待补充的 `blocked`，成员明确请求继续准入，补充依据可追溯 | 保留 Wayfinder，静默恢复 `todo`，向当前 Owner 发一次经验证的 `issue rerun` |
| 已交接的 Bug | Bug Fix Agent 持有，原状态为 `todo` 或 `in_progress`，能关联到有效的 Wayfinder 交接记录且可安全继续 | 保留 Bug Fix Agent，静默恢复 `in_progress`，向当前 Owner 发一次经验证的 `issue rerun` |

### 2.2 批准与执行时间

[workitem approve](../rondo/src/commands/workitem/approve.ts) 登记批准并静默退出 `analysis_review`。同一条评论同时批准和预约时，先确认批准再预约。预约失败保留批准，Lead 告知未预约成功，不改成立即交接。

| Lead 确认的成员意图 | 对预约的操作 | 对业务授权的操作 |
| --- | --- | --- |
| 取消今晚执行 | 撤销指定预约，按第 4 节恢复 | 保留批准，同晚可凭新评论预约 |
| 撤销批准或暂停研发重新讨论 | 停止未派发预约 | 原批准失效，回到审核，恢复须有新的明确批准 |
| 实质修订 | 停止未派发预约 | 先使原批准失效，再协调修订。新版本提交审核后重新批准 |

Lead 通过现有批准入口的拟新增选项撤回决定，撤回与登记批准互斥，无需提供 Commit、验证或豁免参数。

```bash
rondo workitem approve --issue <issue> --revoke <approval-comment-id> --comment-id <withdrawal-comment-id>
```

CLI 校验原批准仍为当前决定、撤回评论属于同一 Issue 且由真实成员在批准之后发出。复用 `analysis.human_approval`，将 `decision` 置为 `revoked`，保留原批准引用和 Source，记录 `revoked_by_comment_id`。重新批准的评论须晚于撤回。重放旧批准或旧撤回均不得改变当前决定。

需求已有预约时，在第 4.1 节的锁内先写并回读撤回决定，再取消预约并恢复状态。撤回落库后即使流程中断，旧批准也不能通过共享授权检查，重放只补未完成步骤。已有 Attempt 时先核实是否启动，已启动的工作由 Lead 协调停止或修订，不自动取消 Run。

**业务条件与执行身份分开校验。**

- 从 [requirement-guard.ts](../rondo/src/commands/analysis/requirement-guard.ts) 复用来源、`analysis.gate.result`、TFS ID、收口冲突和批准评论回读，直接调用 [readApprovedVerifyDecision](../rondo/src/commands/delivery/verify-decision.ts) 校验完整 Source、独立验证决定和豁免。预约绑定批准评论 ID，派发时要求仍为同一次批准。复用同一批准评论不得改写决定或版本的现有约束。
- 从 [Bug 授权](../rondo/src/commands/bug/authorization.ts) 复用来源、已固定范围和交付冲突检查。核实 [apply-decision](../rondo/src/commands/delivery/handoff.ts) 的原生交接来源、目标、Run 与当前工作项的对应关系。仅有 Owner、任意历史 Assignment 或自由文本 `/note` 均不足以证明交接。无法区分人工指派和有效交接时，暂停该直达路径，由 Lead 协调 Wayfinder 复核，禁止把进行中的修复退回准入。
- 只接受当前 Workspace 内 `source=tfs` 且已完成初始化的根 Issue。排除 `source=issue` 的补录、来源不明和 `tfs.intake_pending=true`。在预约与派发时复用 [TFS 同步](../rondo/src/commands/tfs/reconcile-workitem.ts) 的关联校验，同一 TFS 工作项命中多个 Issue 时暂停相关候选并列出冲突。已取消、已收口、`unsupported`、`in_review`、`finalize.pending`、`delivery.tfs_written=true`、未确认外部写入或身份冲突均不得自动开工。已有 Candidate 按已有事实接续，已有 PR 按原审查或明确授权的恢复流程处理。预约不授予返工权限。
- 当前预约或取消 Run 仅在 Task、Agent、Issue、Workspace 全部匹配时排除自身。其他在途 Run 不能忽略。真正研发仍检查实际执行者、活跃 Run 和业务状态，不向开工白名单加入 `scheduled`。停放期间用原业务状态复核预约阶段，同时要求实时状态仍为 `scheduled`。

目标版本必须实测真实 Mention、Owner 保持、两条 Bug 的启动方式及来源回读。不可用的路径保持关闭，不用普通文本模拟 Mention，不自动改派 Owner，也不在一次交接失败后换入口补发。

### 2.3 Wayfinder 后续交接

首次派发核实直接目标。Wayfinder 接受 Bug 后，`apply-decision` 在发出 Assignment 前还要核实 Bug Fix 的实际绑定。两处调用同一套服务器检查（第 7 节），后续交接不新增 Attempt。

1. 通过原生 Run 来源将当前 Wayfinder 工作关联到本次预约。优先匹配已确认的 `run_id`。若当前 Run 先于确认写回启动，使用第 3.2 节的关联证据。无法判明来源时先核查，不把它当作普通交接继续。
2. 在固定控制服务器的共用锁内重新读取准入依据、Owner、来源版本、目标 Runtime、在线状态、Daemon 和冲突 Run。确认未暂停且可安全接续后，沿用原生单次交接及新 Run 回读。保留可追溯的父子交接引用供 Bug Fix 开工复核。
3. 目标不可用时保留已记录的准入结论和 Wayfinder 指派，在原 Issue 说明阻塞。条件恢复后，Lead 协调 Wayfinder 核实原结论与交接结果，确认未交接且授权仍有效才继续。恢复时按原请求引用核对夜间来源，不因换了 Wayfinder Run 而丢失约束。结果不明只回读。

上述约束跟随本次工作来源，跨过 05:30 仍适用。普通日间交接不因当前时钟或同一 Issue 的历史预约改变行为。若平台不能可靠关联后续 Run，暂不开放该自动交接路径。

## 3. 事实与存储

### 3.1 两类夜间 Metadata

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

**字段约束**

| 字段 | 写入和校验规则 |
| --- | --- |
| `night`、`request_comment_id` | 两类记录必填。按窗口开始日及原 Issue 的预约评论关联。不能只按 Issue 关联 |
| `requested_at`、`route` | 预约必填。使用原成员评论时间，路由只取 `engineer`、`wayfinder`、`bug_fix` |
| `approval_ref` | 需求必填，须与当前有效批准引用相同 |
| `handoff_run_id` | 已交接 Bug 必填，核对本次有效的 Wayfinder 交接。待准入 Bug 由预约评论关联补充依据 |
| `original_status`、`original_assignee_type`、`original_assignee_id` | 预约必填。原状态须符合第 2.1 节，原 Owner 仅用于识别漂移 |
| `hold_reason`、`cancel_comment_id` | 仅在需人工处理的冲突或撤销预约时分别写入。取消优先，保留原冲突依据 |
| `claimed_at`、`target_agent_id`、`target_runtime_id` | Attempt 必填，时间须落在对应 night 内。目标取自派发前核实结果 |
| `correlation_ref` 或 `run_baseline` | 待核查期间按第 3.2 节选择一种可恢复的关联依据，与 Attempt 同写。基线使用完整 Run ID，空历史存空数组 |
| `run_id`、`closed_by_comment_id` | 分别引用唯一目标 Run 或经核实的未启动结案决定，两者互斥 |

解析时校验必要字段、类型和引用归属。预约损坏仅隔离该项，若无法确定是否占额或属于哪晚，按第 5.3 节暂停。

| 持久化事实 | 含义 | 允许的下一步 |
| --- | --- | --- |
| 当前预约无 Attempt | 尚未占额 | 复核后派发或取消 |
| 有 Attempt，缺少 `run_id` 和 `closed_by_comment_id` | 交接待核查，含写入后进程中断 | 仅回读或按第 6 节人工处置 |
| 有 `run_id` | 已确认创建目标 Run | 查询原生执行结果及后续交付 |
| 有 `closed_by_comment_id` | 已核实未发生交接，成员授权终止本次尝试 | 保留当晚占额，下一晚可重新预约 |

旧 Dispatch 与下一晚的新预约可短暂并存，分别按各自的日期和请求 ID 处理。只保存当前恢复所需信息，不复制完整批准、PR、Priority、评论正文或历史数组。

### 3.2 关联与容量

首选平台支持的稳定关联标识，在启动前随 Attempt 保存，启动返回的 Run ID 也须回读核实。必须覆盖“请求已生效、响应丢失、进程重启”。仅在成功响应中返回 ID 无法单独覆盖这个场景。

如果需要差集，先验证分页、目标 Agent、触发来源和并发干扰，再将足以排除旧 Run 的最小基线随 Attempt 一次写入。不能仅凭时间、最后一个 ID 或新增数量认领。确需完整基线时只在待核查期间保留，确认或人工结案时同次写入结果并移除临时字段。

按目标版本实测整个 Issue 的 Metadata 限额，以已遇到的 8 KB 场景测试，包含已有批准、PR 和后续交付写入。容量不足且没有可靠的精简关联方式时不启动，不截断基线或删除业务事实。

### 3.3 替换与审计

预约、取消、交接结果和人工处置在原 Issue 写静默 `/note`，包含 night、预约评论 ID、事件及必要的 Run 或处置引用。仅接受来自已验证控制身份的审计记录，按预约 ID 和事件回读去重，不因审计写入失败重发启动信号。暂缓只记录首次出现或变化的原因。

同一 Issue 只保留一笔当前预约。取消且状态恢复完成后，无 Attempt 可凭新评论同晚重约。过期未派发的预约不滚动，下一晚明确重约时若仍停放且现场一致，沿用最初可恢复状态。已有 Attempt 要等窗口结束、交接有定论且无在途工作或未确认副作用后才可替换。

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

以固定服务器上所有相关进程共享的目录按 Workspace 互斥。预约、取消、派发、恢复、在约需求撤回、夜间下游交接及 Keeper 的实际改绑共用同一把锁。一次命令只获取一次锁，内部复用已加锁的操作。锁内重读，忙时明确返回 `NOOP/busy`，不能报告预约或取消成功。进程正常退出释放锁，异常残锁经核实进程和现场后人工解除。不做跨机抢锁。

锁无法阻止 UI、原生触发器或其他客户端改写。关键写入前核对 Issue 身份、状态、Owner、来源和授权，写后回读，存在平台条件写能力时优先使用。发现漂移就停止相关操作，保留外部决定。若平台无法排除交接期间的其他启动入口，须在隔离验证中明确限制并关闭冲突入口后再启用。

### 4.2 写入与并发

[Multica Client](../rondo/src/clients/multica.ts) 的 `confirmedWrite` 在响应不明且未读到目标值时可能再次写入。夜间操作按下表选择调用方式。

| 操作 | 响应不明时的处理 |
| --- | --- |
| 只读查询 | 允许有界重试。缺页、超时不能解释为空结果 |
| 预约、撤销、批准失效、Attempt 及确认记录 | 先按请求 ID 和生命周期回读。已生效不重写。仅确认未写入且前置事实未变时才允许恢复。Attempt 是否落库不明时暂停 |
| 静默状态写入 | 重新核对原状态、Owner、当前授权和 Run。发现外部推进则保留现场，不能直接重试覆盖 |
| Mention、Rerun、启动型 Assignment | 发一次，之后只核查实际 Run。禁止在客户端或上层调用中重发 |
| 审计评论 | 按写前基线、控制身份和事件唯一认领。不确定时查证，不重复发布 |

**取消生效点**为锁内持久化并回读取消引用。成员发出评论后，Lead 确认前仍可能存在排队延迟。登记 Attempt 前和发信号前检查较新的成员请求及关联的 Lead Run。存在未处理的直接请求时，在写 Attempt 前暂缓，写入后则不发信号并进入核查，由 Lead 识别意图并在原线程确认处理结果。CLI 只核对请求与处理引用，不用关键词判断撤销。无法核实先后顺序时不自动启动。

若启动信号已经发出，按实际交接结果处理，不能承诺撤回已发请求。同一请求在确认取消后不得再生成 Attempt。

### 4.3 预约与取消

1. **预约。** Lead 明确执行夜晚。CLI 验证评论属于当前 Issue、作者是有效成员、时间与请求有效，拒绝已过期窗口及旧评论覆盖新意图。按第 2 节校验后先写预约并回读，再以 `--no-start` 设为 `scheduled`，核实 Owner 未变。此状态属于 `unstarted`，独立关闭 Auto-start，验证普通同步、评论与 Mention 的实际行为。
2. **重放。** 同一评论只恢复中断的原操作。仅当原业务现场和授权仍一致、未取消、无 Attempt 且尚未完成停放时补写状态。一旦已回读到成功登记的审计事件，或无法区分登记中断和外部改动，就不再补写。已取消、已交接或已被外部推进的 Issue 不重新停放。已有有效预约时拒绝另一条预约覆盖，使用过的评论不得另约新夜晚。

3. **取消。** 核对请求 ID、真实成员身份及原评论时序。无 Attempt 时先写取消引用并回读，随即排除该预约，再按下表恢复。已写取消引用的同一请求重放只补齐恢复。已有 Attempt 时按第 6 节核查，不直接改状态。
4. **重约。** 未占额且恢复已完成时，新的成员评论可同晚重约，重新校验当前阶段。旧取消和旧预约重放均不得影响新意图。当晚已占额时返回已确认 Run、待核查或已结案事实。

| 取消后回读现场 | 恢复动作 |
| --- | --- |
| 仍为 `scheduled` 且 Owner、授权与原业务阶段一致 | 静默恢复原状态 |
| 已恢复或已被外部推进 | 保留当前状态和 Owner，回读确认后结束 |
| 仍为 `scheduled`，Owner 已变 | 保留新 Owner。Lead 与当前负责人确定下一阶段，使用原生静默状态操作恢复 |
| 仍为 `scheduled`，批准已撤回 | 无其他冲突时静默回到 `analysis_review`，修订交接沿用既有流程 |
| 并发变化、冲突 Run 或多项冲突 | 停止自动恢复，Lead 核实并协调，优先保护人工决定 |

已撤销但仍停放时返回 `UNKNOWN` 并说明“预约已取消，状态待恢复”，列入晨间清单。Lead 处理后重放原取消命令，核实已离开停放状态才能报告恢复完成。不得为恢复状态而写 Owner。

### 4.4 允许的状态迁移

图中节点表示可从 Issue、预约和 Attempt 推导的阶段。Multica 只新增 `scheduled`。

```mermaid
stateDiagram-v2
    [*] --> Original
    Original --> Scheduled: 登记预约
    Scheduled --> Scheduled: 临时暂缓
    Scheduled --> Hold: 业务冲突
    Scheduled --> Cancelled: 未派发取消
    Hold --> Cancelled: 人工取消
    Cancelled --> Original: 恢复或确认当前阶段
    Scheduled --> Attempt: 持久化占额
    Attempt --> Confirmed: 唯一目标 Run
    Attempt --> Unknown: 结果不明
    Unknown --> Confirmed: 回读确认
    Unknown --> Closed: 核实未启动并授权结案
    Closed --> Original: 安全恢复
    Confirmed --> Delivery: 沿用业务交付
```

临时暂缓可在下轮复核。`hold_reason` 存在时需处理冲突并取消原预约后重约。Attempt 之后只允许核查和适用的人工处置，恢复原阶段也不退还当晚额度。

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

1. 验证入口并获取锁，检查第 5.3 节的暂停状态，按实际时间核对窗口。读取当晚所有 Attempt 和预约。优先验证原生 Metadata 查询能否完整覆盖两类记录和所有状态，必要时采用全状态分页并在本地筛选。不能只查 `scheduled`。读不全、额度不可信或扫描期间数据不一致时停止本轮，禁止按零处理。
2. 按第 6 节核查未确认交接。统计当晚及当前半小时段占额，达到任一上限即停止。按原生 Priority、预约时间、Issue 标识稳定排序，仅选当晚有效、未取消、未暂停、仍停放且无当晚 Attempt 的预约。
3. 逐项回读授权与路由、在途 Run、交付冲突、可接续条件、实际 Agent → Runtime → Daemon 绑定。可解释的在途 Run 或临时环境不可用时，暂缓该项并检查下一项。授权漂移、来源冲突或无法解释的执行记录交人工处理，在预约上写入并回读 `hold_reason`，后续轮次排除此请求，待成员取消后重新预约。保留当前业务状态，不强制改成 `blocked`。
4. 核实关联证据和容量，重新核对时间段及额度，写入并回读一笔 Attempt。写入结果不明时停止本轮，先核实该写入，无论如何不能继续选择第二单。
5. 按第 2 节静默准备状态并回读。发信号前再次检查暂停状态、窗口、所属时段、未处理请求、目标绑定和并发变化。如已跨段、越过截止点或现场改变，不启动，保留 Attempt 进入核查。否则只调用一次选定的原生启动入口。
6. 有界回读目标 Run，按第 6 节确认或保留待核查，结束本轮。锁仅覆盖控制操作，不等待研发结束。Dry Run 使用相同只读判断，列明候选、额度与原因，结果仅代表查询时刻。

### 5.3 跨轮次暂停

| 故障范围 | 执行规则 |
| --- | --- |
| 单笔 Attempt 已确认持久化，只有启动结果不明，其他查询可信 | 该 Issue 保留占额并隔离，其他候选可在后续时段继续 |
| Attempt 是否落库未知、全局查询不完整、额度不可信、疑似重复交付、越权、错绑或互斥失效 | 暂停该 Workspace 的新增派发，包括已排队的 Dispatcher 和夜间下游启动。允许只读核查和受控处置 |

优先实测平台暂停能否同时拦截 Schedule、Run now 和已排队控制 Run。若不能覆盖全部入口（含夜间下游交接），在固定服务器的共享锁目录使用按 Workspace 隔离的持久暂停标记。只记录暂停原因和时间，预约和额度仍以原 Issue 为准。

- 控制进程在锁内检查暂停状态，发启动信号前再检查。发生全局异常时在释放锁前置为暂停，后续进程不得因时间跨日、锁释放或 API 恢复而自动清除。异常退出留下的锁按第 4.1 节核查，清锁前先冻结入口。
- 暂停状态无法读取或无法持久化时停止新增启动，由管理员停用平台入口并处置在途控制 Run。试点须证明进程重启后仍能阻止新增派发，否则不得开放无人值守。
- 管理员按开发计划第 5.3 节完成核对后显式解除暂停。不得用自动重发验证恢复。

## 6. 交接确认与人工恢复

### 6.1 创建与领取分开核实

确认交接时要求唯一关联本次启动，匹配 Workspace、Issue、目标 Agent 及原生触发来源。已分配 Runtime 时核对实际位置。排队 Run 尚未分配位置时可记录唯一 `run_id` 并显示“已入队，执行位置待核实”。

**实际执行入口负责领取后的检查。** 夜间目标 Run 在专业工作开始前调用共享的 Rondo 身份与环境检查，核实当前 Task、Agent、Workspace、实际 Runtime、Daemon 和对应交接。Wayfinder 在调查及交接前检查。Engineer 和 Bug Fix 在准备可写工作树及首次工程写入前检查。复用现有执行授权入口，避免每个 Skill 实现一遍。

校验失败停止受影响的操作，记录实际位置和原因。确认错绑时按第 5.3 节暂停，控制端读取执行异常后不得继续放行。目标机无法直接访问控制端时，须在启用前验证原生告警或控制端回读路径。即使当晚额度已满或已过 05:30，也不依赖下一次 Dispatcher 唤醒来保护本次执行。

### 6.2 结果不明与人工结案

| 现场 | 操作 |
| --- | --- |
| 请求超时，但能唯一关联目标 Run | 补记 `run_id` 并回读，清理临时基线，禁止重发 |
| 查不到 Run、多个可能 Run、来源不符或证据缺失 | 保留 `UNKNOWN`，核实原始触发、队列、历史 Run、分支、Commit 和 PR。重复交付疑似时暂停新增派发 |
| 有明确证据证明从未交接 | 成员在原 Issue 明确授权终止该次尝试，Lead 执行 `nightly-reconcile --close-unstarted` |
| 已有 Run 但研发失败、PR 不明或需要返工 | 保留 Run 引用，按现有研发、PR 核查与授权流程处理，不作为未启动结案 |

普通 `nightly-reconcile` 只能补记唯一确认结果，不发启动信号。人工结案要求绑定当前请求、核实晚于 Attempt 的真实决定评论和明确未启动证据，例如平台确认拒绝且未入队，或完整的控制 Run 执行记录能证实进程在发信号之前退出。Lead 核实人工判断和证据引用，CLI 验证评论归属、请求身份、时序及可回读的冲突事实，不解析评论作业务裁决。仅有空列表、超时或成员希望重试均不充分。发现可能属于本次交接的 Run、排队请求或外部交付冲突时拒绝结案。

结案先写入 `closed_by_comment_id` 并回读，再按取消相同的漂移保护恢复本次控制操作造成的停放或准备状态。重放只补齐未完成步骤，不删除 Attempt、不释放当晚额度。下一晚可凭新评论预约。无法确认的现场继续保留并人工核查。

控制进程在 Attempt 后明确决定不发信号时，在原 Issue 留下带请求引用的处置依据。若进程意外退出且无法证明是否调用过启动入口，仍按 UNKNOWN 处理。

## 7. Keeper 与服务器策略

沿用 [Keeper](../agents/keeper-agent/instructions.md) 和现有单个 Autopilot，统一调用 [runtime reconcile](../rondo/src/commands/runtime/reconcile.ts)。管理员在同一 Trigger 配置中覆盖晚间准备和晨间回切时点。每次执行按当前时间选策略，延迟 Run 不沿用计划触发时的目标。

### 7.1 配置示例

`RONDO_NIGHTLY_POLICY` 由同一 Workspace 的控制入口共享。示例为每晚一单的试点配置。

```json
{
  "timezone": "Asia/Shanghai",
  "window": {"start": "19:30", "end": "05:30"},
  "keeper_window": {"start": "18:30", "end": "08:30"},
  "max_issues_per_night": 1,
  "control_daemon_id": "<server-daemon-id>",
  "allowed_server_daemon_ids": ["<server-daemon-id>"]
}
```

`RONDO_RUNTIME_POLICY` 仅列需要自动协调的 Agent。以下是单个 Agent 的配置示例。

```json
{
  "Engineer": {
    "primary_runtime_id": "<personal-runtime-id>",
    "fallback_runtime_id": "<server-runtime-id>",
    "nightly_runtime_id": "<server-runtime-id>"
  }
}
```

- 未配置夜间策略时保持普通主备行为，关闭夜间写入口。策略已提供但非法时禁止夜间启动和不确定的改绑，不回退到个人机。校验窗口包含关系、额度为 1 至 3 的整数、控制 Daemon 在允许列表内。
- `control_daemon_id` 限定固定写入口，`allowed_server_daemon_ids` 限定实际执行服务器。Lead 和 Keeper 固定在控制服务器，不纳入改绑。试点所有需要控制锁的进程使用同一台服务器上持久、权限受限的 `RONDO_NIGHTLY_LOCK_DIR`。不同机器上的同名路径不能提供互斥。
- 服务器优先窗口内，配置了 `nightly_runtime_id` 的 Agent 只选择该目标。目标不可用则保留绑定并暂缓相关交接。窗口外按 primary/fallback。没有夜间目标的普通策略项保持原主备逻辑。固定服务器绑定不需要主备项。派发和下游交接都要独立回读当前在线绑定和允许范围。

### 7.2 改绑与跨机接续

- **改绑看 Agent 的全部在途工作。** 在共用锁内重查当前绑定、排队与活跃 Run、待确认写入及仍依赖本机的任务。目标相同则不写。无法安全改绑时保留原绑定，晨间回切同样处理。改绑结果不明时只回读，不迁移或中断 Run。
- **接续看本 Issue。** 能确认尚未开工且远端输入完整的新任务无需检查无关个人目录。已开工的工作须证明所需提交、Candidate 和交付事实可从服务器恢复。仅有本地成果或接续依据不明时暂缓。个人机离线本身不能证明安全或不安全。

| 判断事项 | 可核实依据 | 证据不足时 |
| --- | --- | --- |
| 当前绑定与服务器 | 原生 Agent、Runtime、Daemon 归属及在线状态 | 不切换、不派发 |
| 在途工作与未确认写入 | Agent 全部排队、运行、等待目录和恢复中的 Run，相关 Attempt 与交付记录 | 保留绑定，等待核查 |
| 全新工作 | 无研发开工记录，远端批准工件或 Bug 证据及仓库输入齐全 | 无法区分既有研发时按接续核查 |
| 已开工任务 | 远端 Candidate、Commit、PR、已确认交接记录及可用的 Checkout 恢复证据 | 仅有远端分支不能证明没有更新的本地成果。无法核实时暂缓跨机接续 |

平台看不到个人目录时，试点优先选已固定在服务器、尚未开工或已明确完成远端交接的任务。晨间有在途工作则保留绑定，下一次协调时再核实。

## 8. 执行说明与晨间反馈

实施时只在对应入口保留以下说明。方法沿用 [native-workspace](../skills/native-workspace/SKILL.md) 和 [pull-request](../skills/pull-request/SKILL.md)，不新增夜间 Skill。

| 入口 | 面向执行者的内容 |
| --- | --- |
| [Delivery Lead](../agents/delivery-lead/instructions.md) | 按成员意图选择立即交接、预约或取消。批准并预约时先登记批准，再用 `nightly-book` 预约，反馈两项结果。用 `nightly-cancel` 撤销指定预约。撤回批准时按第 2.2 节登记失效。预约期间不提前交接。核查或获明确授权终止未启动尝试时使用 `nightly-reconcile`。 |
| Nightly Dispatch Prompt | 执行一次 `rondo workitem nightly-dispatch`，简要报告结果和需要人工处理的事项。 |
| Engineer、Wayfinder、Bug Fix Agent | `scheduled` 期间保留成果并等待调度。夜间 Run 在开工前按第 6.1 节确认执行环境。 |
| Keeper | 沿用现有执行说明。 |

晨间按预约评论逐项列出派发事实、当前执行与交付结果、下一步和原始引用。以 Issue 后续 Run、PR 和 Finalize 为准。Wayfinder 已结束、Bug Fix 仍在执行时显示修复中。发现同一 TFS 工作项关联多个 Issue 时保留明细并标记冲突。

| Issue | 派发事实 | 当前结果 | 下一步 |
| --- | --- | --- | --- |
| DF-101 | 已确认 Run | PR 待审查 | Human Review |
| DF-102 | 已确认 Run | Bug Fix 执行中 | 等待结果 |
| DF-103 | 已占额，待核查 | 启动响应丢失 | 核查队列、Run 和 PR |
| DF-104 | 未派发 | 额度已满 | 白天处理或重新预约 |

示例为扩量后的一个夜晚。4 笔预约，3 笔 Attempt，2 笔确认，1 笔待核查。按预约 ID 去重，核对 Attempt 总数等于已确认、待核查和人工终止之和。取消和未派发单独可见，PR 数与需人处理数作为可重叠的观察值。报告只读，不自动补发、重约、验收或合并。

按 TFS 工作项另计唯一数量，保留每条预约及重复关联明细。至少展示预约、已确认交接、可审 PR、未放行、需人处理五项。已取消且无 Attempt 的预约单列，不计入未放行。每笔预约应归入未派发取消、未放行或已有 Attempt 之一。审计缺失时列出具体缺口，不以零填补。
