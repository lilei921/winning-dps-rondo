# Rondo 晚间自动化执行详细设计（评审稿）

> - 日期：2026-12-30
> - 状态：Draft，供设计评审；**不代表功能已经实现或生产可用**
> - 上游方案：[Rondo 晚间自动化执行方案（解读稿）](./Rondo-晚间自动化执行方案.md)
> - 当前代码基线：`dev` / `d2ac452`，Rondo `1.2.61`
> - 原方案参考基线：`dev 1.2.60` / `234c344`
> - 设计约束：Native First、Deterministic First、No Third Truth Store、One Rule One Owner、最小充分
> - 目标环境：Multica 实际安装版本、Server/CLI/Daemon/Rondo 版本须在 P0 阶段回读，不能用当前在线文档代替现网验收

---

## 0. 评审入口

### 0.1 本设计要交付的完整能力

本设计覆盖从白天预约到次晨对账的完整闭环：

1. Human 在原 Issue 明确预约或取消，Delivery Lead 登记并回读确认。
2. Issue 通过 `scheduled / 待调度` 停放，不误启动、不改变原审批事实。
3. Nightly Dispatch 每 30 分钟运行一次，每轮每个 Workspace 最多派发一个 Issue，每晚最多三个。
4. 派发前重新核对预约、授权版本、路由、冲突 Run、目标 Runtime 与服务器身份。
5. 通过单次原生启动信号交接给 Engineer、Wayfinder Agent 或 Bug Fix Agent。
6. 对交接结果进行 Run 回读；结果不明时占住额度，禁止自动重发。
7. Keeper 在受控时段协调夜间服务器绑定；不安全时不切换、不派发、不迁移活跃 Run。
8. 次晨按原 Issue、Run、PR 和预约事实生成对账清单，人工审查、补充或重新预约。
9. 全流程具备幂等、审计、故障恢复、回滚和分阶段验收设计。

### 0.2 建议评审通过的核心决策

| 决策 | 本设计建议 | 评审影响 |
| --- | --- | --- |
| D1. 事实保存 | 只使用原 Issue Status、Assignment、Metadata、Comment、Run；不新增数据库、调度服务或 Bot Workspace | 符合现有事实归属，历史审计依赖 Issue Comment 与 Run |
| D2. 夜间状态 | 新增 `scheduled / 待调度`，Category=`unstarted`，并显式关闭该状态的 Auto-start | 仅设置 Category 不够；Auto-start 关闭必须回读验收 |
| D3. 控制面 | 复用 Delivery Lead，新增 `Nightly Dispatch` Autopilot；试点期 Delivery Lead 常驻固定 Server Runtime | 预约、取消、派发和恢复写都在同一服务器执行；不新增研发 Agent 或控制服务 |
| D4. 并发一致性 | 采用“固定服务器单写者 + Workspace 本地互斥锁 + 禁止非受控真实写入”，不假设 Autopilot 天然不重叠 | book/cancel/dispatch/reconcile 共用一把锁；首版不做跨服务器故障切换，锁冲突时安全退出 |
| D5. 交接方式 | 先以 `--no-start` 准备 Status/Assignee，再用一次 `issue rerun` 启动当前目标 Agent | 三条路由使用同一个启动入口；须 PoC 验证无历史 Run 的 Issue 也可 rerun |
| D6. Owner 语义 | `scheduled` 期间保留原 Owner；派发时才交接给目标 Agent | Requirement 派发后 Owner 变为 Engineer，不再保持 Delivery Squad |
| D7. 计额口径 | 一旦持久化 Dispatch Attempt 即占一个 Issue 名额；确认、UNKNOWN、后续取消均不退额 | 防止超时重发和跨午夜超额 |
| D8. 结果不明 | 同一预约只允许一次派发尝试；UNKNOWN 只做回读恢复，不自动发起第二次交接 | 宁可次晨人工处理，不追求自动重试可用性 |
| D9. Keeper | 夜间服务器策略与现有 primary/fallback 灾难恢复策略分离；首版不做主动 Run 迁移 | 需扩展夜间策略和安全检查；不能复用“primary 在线即切回”的旧逻辑 |
| D10. 晨间结果 | Metadata 保存当前恢复事实，`/note` Comment 保存事件审计，Rondo 动态生成晨间报告 | 不建立平行报表库，不依赖 Autopilot Run result 一定可读取 |

如 D5 或 D6 不通过，交接章节必须整体调整，不能只改文档中的 Agent 名称。

### 0.3 上线前的 P0 阻塞项

以下任一项未通过，不得启用生产 Trigger。P0-A 是开发前的平台能力 PoC；P0-B 是相应实现完成后的验收门禁，不要求在代码尚未开发时伪造实现证据：

| 编号 | 阶段 | 必须验证的能力 | 通过证据 |
| --- | --- | --- | --- |
| P0-1 | A | `scheduled` 创建、Category、Auto-start 关闭及配置回读 | UI/API/CLI 回读均证明该状态为 parked；Status/Assignment/Metadata 写入口不误启动研发，预约/取消所需的 Lead Mention Trigger 单独验证 |
| P0-2 | A | `issue update --no-start` 后，以 `issue rerun` 对无历史 Run 的 Issue 创建唯一目标 Agent Run | 三条路由分别获得新 Run ID，目标 Agent、Owner、Status 正确 |
| P0-3 | A | Run 列表的 JSON 字段、分页、attribution、Active 过滤，以及 Run ID 基线的 Metadata 容量 | 能完整保存并回读交接前基线；零个、一个、多个新 Run 均可区分，不依赖未验证的时钟高水位 |
| P0-4 | A+B | A：Delivery Lead 固定 Runtime、Daemon 身份和允许列表可核实；B：四个新命令的执行环境硬门禁 | 非批准服务器和人工本地执行真实 book/cancel/dispatch/reconcile 均在任何写入前 FAIL；固定 Lead 配置通过解析与 doctor 验收 |
| P0-5 | B | 同一服务器上 schedule、Run now、book/cancel/dispatch 重入被互斥 | 并发故障注入只产生一个 Dispatch Attempt 和一个新 Run；取消返回后不会再被派发 |
| P0-6 | A | Autopilot `run_only`、Cron、IANA 时区、Runtime 离线 skipped、下一轮重入 | 目标安装版本的 help、配置回读和真实 Run history |
| P0-7 | A+B | 平台改绑权限和活跃 Run 行为；实现后的本地成果门禁与模式仲裁 | 活跃 Run 不被迁移或打断；无法核实本地成果时按 FAIL；延迟普通 Run 不得夜间回切 |
| P0-8 | A | 服务器 Rondo、Multica CLI、Git/TFS、构建与验证环境可用 | 隔离 Issue 完成一次真实 PR，不只通过静态检查 |
| P0-9 | A | Daemon/Runtime/Agent 三层并发及多 Daemon 叠加行为 | 压测不超过配置；四个 Workspace 共享容量有据可查 |
| P0-10 | B | 全新进程从持久化 Baseline 恢复 UNKNOWN，不会自动重发，晨间可发现并对账 | 在“已创建 Run、响应丢失”和“未创建 Run、响应丢失”两种现场分别验证 |

---

## 1. 背景与现状差距

### 1.1 可复用的现有实现

| 现有能力 | 实现位置 | 本设计复用方式 |
| --- | --- | --- |
| Human Approval 登记与真实成员评论校验 | `rondo/src/commands/workitem/approve.ts` | 保持审批与预约分离，不另写批准逻辑 |
| 批准版本一致性检查 | `rondo/src/commands/delivery/verify-decision.ts`、`analysis/source.ts` | 预约和派发前复核完整 `AnalysisSource` |
| Issue/Comment/Metadata 读取与写后回读 | `rondo/src/clients/multica.ts` | 保存预约、取消与 Dispatch Attempt |
| `setStatusNoStart` / `assignNoStart` | `rondo/src/clients/multica.ts` | 停放、取消及启动前准备 |
| 带启动信号写入后禁止盲目重试 | `rondo/src/clients/multica.ts` | 交接 UNKNOWN 处理 |
| 交接前后 Run 基线比较模式 | `rondo/src/commands/delivery/handoff.ts` | 抽取通用 Run Baseline/Readback；不直接复用其路由与 NOOP |
| Bug 来源及活跃 Run 查询形状 | `rondo/src/commands/bug/authorization.ts` | 抽取只读校验，不直接复用 Run 内授权结论 |
| Runtime/Workspace 上下文解析 | `rondo/src/clients/runtime-context.ts` | 确定 Workspace、Server 与 CLI |
| Keeper 主备协调 | `rondo/src/commands/runtime/reconcile.ts` | 扩展独立的 Nightly Mode，保留原有灾难恢复语义 |
| Workflow/Autopilot 受管供给 | `workspace-config/provisioning.json`、`workspace/provision.ts` | 增加状态与 Autopilot；Trigger 仍由管理员验收后启用 |
| 统一结构化输出与退出码 | `rondo/src/cli/output.ts`、`cli/errors.ts` | `PASS/NOOP/FAIL/UNKNOWN` 与 `0/2/3/64` |
| Mock CLI 与写入丢失故障注入 | `rondo/test/mock-multica.cjs`、`multica-write-confirm.test.mjs` | 增加夜间并发和 UNKNOWN 测试 |

### 1.2 当前不具备的能力

1. 没有 `scheduled` 状态、预约记录、取消记录、夜间窗口和晚间额度。
2. 没有跨 Issue 候选筛选与单轮派发命令。
3. 现有 `apply-decision` 限定 Wayfinder 身份，Requirement 只路由 Delivery Squad，不能直接作为夜间派发器。
4. 现有 Handoff NOOP 依据 Owner 与历史 Run，不能区分不同夜间预约。
5. Metadata 与 Status 不是一个事务，平台 CLI 没有已证实的 CAS/ETag；必须采用单写者与可恢复顺序。
6. Autopilot 文档没有承诺单实例或 schedule/Run now 不重叠，必须自行互斥。
7. Keeper 当前只看 Runtime online/offline，没有夜间优先、活跃 Run、UNKNOWN 写入和本地成果门禁。
8. 没有晨间预约对账报告。
9. `scheduled` 的 Auto-start 关闭不能仅靠 TypeScript 配置推断；当前公开 CLI 文档未证实该开关可由 CLI 管理。

### 1.3 已确认的平台边界

- 自定义状态不会自动继承 `backlog` 的特殊停放语义。
- `--no-start` 只抑制本次请求，不是 Issue 的持久暂停开关。
- `scheduled` 的 Auto-start 关闭不能抑制独立 Comment/Mention Trigger；仅记录审计时使用 `/note`。
- Run only 不创建 Issue；Runtime 不可用时本轮 skipped；失败后由下一日程重新筛选，不自动重试上一次调度 Run。
- 一个 Issue 可以有多个 Run；Run 完成不等于 Issue 完成，也不等于外部 PR 没有重复副作用。
- Run only 的最终 result 不能假设总能通过通用 CLI 回读，因此夜间审计必须主动写入原 Issue。
- 一个 Daemon 可服务多个 Workspace；每个 Workspace 有独立 Runtime 对象，但 Daemon 槽位共享。
- 有效并发同时受 Daemon、Runtime、Agent 三层限制，多 Daemon 的池不会自动合并。

---

## 2. 范围与非目标

### 2.1 本期范围

- TFS 来源的已批准 Requirement。
- 证据已补充、待 Wayfinder 准入的 Bug。
- 已准入、尚未修复或可安全继续的 Bug。
- 每 Workspace 独立预约、取消、派发、额度、审计和晨间报告。
- 夜间固定服务器执行、Keeper 受控改绑、共享 Daemon 排队。
- 原有研发、验证、PR、PR Status Sync、Finalize 和人工合并流程。

### 2.2 明确不做

- 不根据沉默、普通建议或 Gate PASS 自动批准。
- 不自动合并 PR，不代替 Human 验收 Bug 修复效果。
- 不新增独立 Bot Workspace、审批桥、夜间研发 Agent、调度数据库或调度微服务。
- 不做跨 Workspace 状态同步、评论镜像或统一夜间额度。
- 不同时启用 Issue Wakeup 与 Nightly Dispatch 派发同一工作。
- 不自动迁移、取消或重跑活跃 Run。
- 不自动把未派发预约滚动到下一晚。
- 不在首版实现 Dispatcher 跨服务器 HA、自动偷锁或自动清理 UNKNOWN。
- 不用 Issue 数上限冒充 Token 成本硬预算。

---

## 3. 总体架构

```mermaid
flowchart LR
    H[Human] -->|真实预约/取消评论| I[原 Multica Issue]
    I --> L[Delivery Lead]
    L --> B[Nightly Book/Cancel<br/>Rondo CLI]
    B --> M[Issue Metadata + scheduled<br/>所有准备写入均 no-start]

    A[Nightly Dispatch Autopilot<br/>run_only / 每30分钟] --> D[Nightly Dispatch CLI<br/>固定服务器 + Workspace Lock]
    M --> D
    K[Keeper Nightly Mode] --> R[目标 Agent Runtime 绑定]
    R --> D

    D --> G{授权/版本/Run/Runtime/额度复核}
    G -->|不安全| X[暂缓或 blocked<br/>记录原因，不发启动信号]
    G -->|通过| C[持久化 Dispatch Attempt<br/>占住当晚额度]
    C --> P[no-start 准备 Status/Assignee]
    P --> O[一次 issue rerun]
    O --> Q[Multica Run 队列<br/>Daemon/Runtime/Agent 并发]
    Q --> E[Engineer]
    Q --> W[Wayfinder Agent]
    Q --> F[Bug Fix Agent]
    E --> PR[PR + 人工审查]
    W --> F
    F --> PR
    PR --> S[原有 PR Status Sync / Finalize]

    D --> N[/note 审计与晨间报告/]
    N --> I
```

### 3.1 职责归属

**控制面部署不变量**：试点期 Delivery Lead 常驻本 Workspace 唯一批准的 Server Runtime，普通预约/取消 Run 与 Nightly Dispatch Run 都落在同一 Daemon。这样本地 Workspace Lock 才能覆盖所有夜间事实写入。不得从个人电脑直接执行真实 `book/cancel/dispatch/reconcile`；若未来要求 Delivery Lead 白天回到个人机，必须先把这些命令转发到同一固定服务器执行，首版不引入该转发协议。

| 组件 | 唯一职责 | 不负责 |
| --- | --- | --- |
| Human | 批准、预约、取消、补充证据、PR 审查合并、UNKNOWN 处置 | 不由系统推断其沉默意图 |
| Delivery Lead | 理解自然语言意图，调用确定性命令，反馈结果 | 不手工拼 Metadata，不凭语义绕过 Gate |
| Rondo Nightly Commands | 校验、状态写入、互斥、计额、交接、回读、报告 | 不实现研发专业判断 |
| Multica | Issue/Run/Assignment/Comment/Autopilot/Runtime 事实与队列 | 不承担 Rondo 的夜间业务额度 |
| Keeper | 夜间 Runtime 绑定与安全检查 | 不决定 Issue 是否批准，不恢复研发工作 |
| Engineer/Wayfinder/Bug Fix | 按既有专业流程实施、准入或修复 | 不在 `scheduled` 状态直接研发 |
| Daemon | 执行槽位与排队 | 不负责 Issue 每晚额度，不保证费用上限 |

---

## 4. 夜间窗口、时间与计数口径

### 4.1 Night Window

夜间窗口以**开始日期**命名：

```text
night = YYYY-MM-DD
[night 19:30:00, night+1 05:30:00)
timezone = Asia/Shanghai
```

示例：

```text
night=2026-12-30
开始：2026-12-30T19:30:00+08:00
结束：2026-12-31T05:30:00+08:00（不包含）
```

规则：

1. 跨午夜不重置额度。
2. 19:30 含起点，05:30 含停止点；05:30 触发只允许返回 `NOOP/outside_window`。
3. 已入队或正在执行的 Run 继续，05:30 不取消。
4. Cron Jitter、Scheduler 延迟和 Runtime skipped 不改变窗口定义；CLI 以实际执行时间再次判断。
5. `night` 是业务字段，不能通过 Run 的自然日创建时间反推。
6. 首版固定 `Asia/Shanghai`，时间 helper 仍集中实现并单测，禁止各命令自行加减本地日期。

### 4.2 三种计数不能混淆

| 计数 | 单位 | 口径 |
| --- | --- | --- |
| 每轮放行 | Issue | 每次 Dispatcher 临界区最多一个 Dispatch Attempt |
| 每晚额度 | Issue | 当前 Workspace、当前 night 已持久化的 Dispatch Attempt 数，含 confirmed 与 UNKNOWN |
| 瞬时并发 | Run | 由 Daemon、Runtime、Agent 三层最小可用槽位决定 |

以下均**不占**晚间 Issue 额度：

- 预约、重复预约 NOOP、取消未派发预约；
- 预约或派发前的确定性校验失败；
- Runtime 暂不可用且尚未写 Dispatch Attempt 的暂缓；
- 无候选、窗口外、额度已满、锁被其他 Dispatcher 持有。

以下均**占**晚间 Issue 额度：

- 已确认产生 Run 的派发；
- 已写 Attempt 但尚未确认 Run 的 UNKNOWN；
- 已派发后又被人工取消的 Run；
- 已准备 Status/Assignee 但启动结果不明的现场。

### 4.3 排序

候选按以下稳定顺序处理：

1. Multica Issue 原生 Priority：高优先级优先；具体枚举映射从平台读取并固定测试。
2. `reservation.requested_at` 升序。
3. Issue Identifier 字典序，作为确定性 tie-breaker。

不复制 Priority 到预约 Metadata，不允许 Delivery Lead 通过自然语言任意插入数值优先级。

---

## 5. Status 与路由设计

### 5.1 新增状态

```yaml
key: scheduled
name: 待调度
category: unstarted
auto_start: false
```

`auto_start=false` 是独立安全配置，不由 `category=unstarted` 推导。

`scheduled` 表达“已登记今晚执行意图”，不表达：

- Requirement 已批准；
- Bug 已准入；
- Run 已创建；
- 研发已经开始；
- PR 已完成。

### 5.2 预约期间不变的事实

- 原 Owner 与 `assignee_type`。
- `analysis.source`、`analysis.human_approval`。
- Bug 的既有 Wayfinder Decision、证据、范围和验证事实。
- Git、PR、Finalize 等现有事实。
- 原 TFS 工作项身份与来源关系。

### 5.3 三条派发路由

| Route | 预约前要求 | 派发准备状态 | 派发后 Owner | 后续流程 |
| --- | --- | --- | --- | --- |
| `engineer` | Requirement 当前批准与完整固定版一致 | `in_progress` | Engineer | Engineer 仅实施获批 Change |
| `wayfinder` | Bug 尚无有效 accepted Decision，现场补充请求可追溯 | `todo` | Wayfinder Agent | 重新核实准入；accepted 后走现有 Bug 交接 |
| `bug_fix` | Bug 已有有效 accepted Decision，尚未开始或可安全继续 | `in_progress` | Bug Fix Agent | 沿用有效证据、范围与现有 Bug Gate |

路由由 Rondo 根据 `tfs.type`、Decision、批准和当前事实确定，**不提供 `--route` 参数让 LLM 自由选择**。

### 5.4 状态迁移

```mermaid
stateDiagram-v2
    [*] --> Original: 原研发等待阶段
    Original --> Scheduled: 预约成功 / no-start
    Scheduled --> Original: 未派发取消 / no-start
    Scheduled --> Scheduled: 暂时环境不可用 / 不写Attempt
    Scheduled --> Blocked: 永久授权或事实冲突 / no-start
    Scheduled --> Prepared: 写Attempt + no-start准备
    Prepared --> Running: 单次rerun并确认新Run
    Prepared --> Unknown: 启动或回读结果不明
    Unknown --> Running: 只读回读唯一认领Run
    Unknown --> Unknown: 未确认，禁止重发
    Running --> Review: 原有研发与PR流程
    Review --> [*]
```

其中 `Original`、`Prepared`、`Running`、`Unknown` 是说明性语义，不新增同名 Status Key。实际平台只新增 `scheduled`；其余使用原生状态和 `nightly.dispatch` 恢复事实。

### 5.5 防止停放状态被其他入口唤醒

1. 所有预约、取消和准备写入分别使用 `--no-start`。
2. `sync-issue` 维持现有行为：普通存量 Issue 重复同步不改 Status/Owner，不激活预约。
3. 审计 Comment 统一以 `/note` 开头，不使用真实 Mention。
4. Delivery Lead 在 `scheduled` 上只处理预约、取消、查询，不直接 @mention 研发角色。
5. Engineer、Wayfinder Agent、Bug Fix Agent Instructions 增加防线：若当前 Issue 为 `scheduled` 且并非有效夜间交接 Run，只报告“等待夜间派发”，不得修改代码、Git、PR 或交付事实。
6. 不将 `scheduled` 简单加入现有 `assertBugStart`、`approvedIdentity` 白名单；必须先恢复目标状态，再由实际 Run 使用既有授权检查。

---

## 6. Issue Metadata 数据契约

### 6.1 设计原则

- 新增两个 Key：`nightly.reservation`、`nightly.dispatch`。
- 外层仍为 `Record<string,string>`，内部为 JSON Object 字符串。
- Reservation 表示 Human 执行意图与恢复依据。
- Dispatch 表示一次外部启动副作用的恢复事实，不是另一套研发状态机。
- 只保留当前/最近一次预约；历史不数组化写入 Metadata，历史事件通过 `/note` Comment 和 Run 查询。
- 不存 Token、PAT、完整评论正文、OpenSpec 正文、模型费用或可从原生对象直接读取的 Priority。

### 6.2 `nightly.reservation`

```json
{
  "night": "2026-12-30",
  "reservation_id": "<workspace-id>:<issue-id>:2026-12-30",
  "requested_by": "<human-member-id>",
  "requested_at": "2026-12-30T17:35:00+08:00",
  "request_comment_id": "<comment-id>",
  "route": "engineer",
  "approved_source": {
    "repo_url": "<root-repo-url>",
    "branch": "<branch>",
    "commit": "<40-char-sha>",
    "change_ref": "<change-ref>"
  },
  "return_snapshot": {
    "status": "in_progress",
    "assignee_id": "<original-owner-id>",
    "assignee_type": "squad"
  },
  "cancelled_at": "<optional-iso8601>",
  "cancel_comment_id": "<optional-comment-id>"
}
```

字段规则：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `night` | 是 | 夜间窗口开始日期 |
| `reservation_id` | 是 | 确定性业务标识，不使用随机 UUID |
| `requested_by` | 是 | 真实 Human Member ID，不接受 Agent |
| `requested_at` | 是 | 预约评论时间转 ISO 8601 |
| `request_comment_id` | 是 | 原 Issue 上的预约依据 |
| `route` | 是 | `engineer/wayfinder/bug_fix` |
| `approved_source` | Requirement 必填 | 完整固定版，不只保存 SHA；Bug 省略 |
| `return_snapshot` | 首次预约必填 | 原状态、Owner 与类型；重新预约时保留最初可恢复语义 |
| `cancelled_at/cancel_comment_id` | 取消时必填 | 保留取消审计，扫描时排除 |

缺少、非法或冲突的必要字段一律按 FAIL/UNKNOWN，不得默认解释为有效授权。

### 6.3 `nightly.dispatch`

```json
{
  "night": "2026-12-30",
  "reservation_id": "<workspace-id>:<issue-id>:2026-12-30",
  "attempt_id": "<workspace-id>:<issue-id>:2026-12-30:1",
  "claimed_at": "2026-12-30T19:30:12+08:00",
  "dispatcher_run_id": "<autopilot-run-id>",
  "target_agent_id": "<engineer-agent-id>",
  "target_runtime_id": "<server-runtime-id>",
  "prepared_status": "in_progress",
  "prepared_assignee_id": "<engineer-agent-id>",
  "run_baseline": {
    "captured_at": "2026-12-30T19:30:11+08:00",
    "run_ids": ["<full-run-uuid-before-handoff>"]
  },
  "run_id": "<optional-confirmed-run-id>",
  "confirmed_at": "<optional-iso8601>",
  "event_comment_id": "<optional-note-comment-id>"
}
```

解释：

- `attempt_id` 在首次启动信号前持久化；首版每 Issue 每晚只允许 `:1`。
- 有 Attempt 即占额度。
- `run_id` 与 `confirmed_at` 同时存在才表示 Run 已确认。
- Attempt 存在而 Run 未确认表示需要回读恢复；不能解释成“未执行”。
- `dispatcher_run_id` 用于追查本次调度 Run；无法取得时省略，不伪造。
- `target_runtime_id` 固定派发时核实的目标现场，后续晨间报告可对比实际 Run。
- `run_baseline` 在写 Attempt 前完整查询，并与 Attempt 在同一次 Metadata 写入中持久化；`run_ids` 包含交接前当前 Issue 的全部 Full Run UUID，空历史则保存空数组。进程重启后的 Reconcile 只能使用该持久化基线，不依赖内存或本机时钟重建。
- Baseline 过长或 Run 列表无法完整分页时不得启动；首版不擅自改为“最近一个 Run ID/创建时间高水位”。若后续要压缩基线，必须另行 PoC 排序、分页和时钟语义。
- 不另写 `dispatched/dispatching/dispatch_unknown` 第二套业务状态枚举；由原生 Status、Run 与上述字段组合判定。

### 6.4 生命周期与历史

1. 首版每 Issue 每 night 只存在一代 Reservation；同晚取消后不重约，因此确定性 `reservation_id` 在同晚不会复用于另一代意图。
2. 新一晚重新预约可覆盖旧 Reservation，但要求旧 Attempt 已有明确 Run 且该 Run 已终态，或旧预约无 Attempt。
3. 旧 Attempt UNKNOWN 时禁止覆盖，必须先人工核查。
4. 覆盖前发布一条 `/note`，引用旧 `reservation_id/attempt_id` 与新请求 Comment。
5. 历史报告通过事件 Comment 中的稳定标记和 Run ID 对账，不在 Metadata 中无限增长 history。

建议 Comment 机器标记：

```text
/note [nightly:v1] event=booked night=2026-12-30 reservation_id=...
/note [nightly:v1] event=dispatch_confirmed night=2026-12-30 attempt_id=... run_id=...
/note [nightly:v1] event=dispatch_unknown night=2026-12-30 attempt_id=...
/note [nightly:v1] event=cancelled night=2026-12-30 reservation_id=...
```

`nightly:v1` 只是 Comment 识别标记，不建立通用 Metadata Schema Registry。

---

## 7. CLI 详细设计

### 7.1 命令总览

```bash
rondo workitem nightly-book --issue <KEY|ID> --comment-id <ID> --night <YYYY-MM-DD>
rondo workitem nightly-cancel --issue <KEY|ID> --comment-id <ID>
rondo workitem nightly-dispatch [--dry-run]
rondo workitem nightly-reconcile --issue <KEY|ID>
rondo workitem nightly-report --night <YYYY-MM-DD> [--issue <KEY|ID>]
```

设计说明：

- `book/cancel` 由固定 Server Runtime 上的 Delivery Lead 在真实 Human 评论驱动下调用。
- `dispatch` 只由同一 Runtime 上受控 Nightly Dispatch Run 调用；Human 可使用 `--dry-run`，不能直接执行真实派发。
- `reconcile` 只回读和补记已确认事实，绝不发启动信号；凡可能补写 `run_id/confirmed_at` 的执行也在同一固定 Runtime 上并获取同一把锁。
- `book/cancel/dispatch/reconcile` 共用 Workspace Lock；锁内必须重新读取 Reservation、Attempt、Status/Owner，不能只使用加锁前的数据。
- `report` 默认只读，可给晨间成员或管理员使用。
- 所有命令支持全局 `--output json`，诊断走 stderr。

### 7.2 通用输出与退出码

```json
{
  "result": "PASS | NOOP | FAIL | UNKNOWN",
  "action": "booked | cancelled | dispatched | reconciled | report | skipped",
  "issue": "DF-123",
  "night": "2026-12-30",
  "reservation_id": "...",
  "attempt_id": "...",
  "run_id": "...",
  "reason": "optional-machine-readable-reason",
  "next": "optional-next-action"
}
```

| Result | 退出码 | 语义 |
| --- | --- | --- |
| PASS | 0 | 操作或只读检查已确认完成 |
| NOOP | 0 | 幂等重放、无候选、窗口外、额度满、Dispatcher 正忙，无新副作用 |
| FAIL | 2 | 明确不满足前置条件，未产生未确认启动副作用 |
| UNKNOWN | 3 | 写入或 Run 结果无法确认；禁止自动重发 |
| 用法错误 | 64 | 参数、JSON 或命令形态错误 |

### 7.3 `nightly-book`

#### 输入与权限

- Issue 必须属于当前 `MULTICA_WORKSPACE_ID`，无父 Issue，来源与 `tfs.type` 合法。
- `--comment-id` 必须属于同一 Issue，`author_type=member`，有真实 `author_id` 和时间。
- Delivery Lead 负责判断评论确实表达“指定夜晚执行”；CLI 负责验证身份、事实与状态，不试图用关键词代替语义判断。
- `night` 必须显式给出，避免午夜附近把“今晚”解释到错误窗口。
- 真实执行前验证 Delivery Lead 身份、Workspace、固定 Daemon、策略和版本；随后获取 Workspace Lock，在锁内重新读取 Issue 和 `nightly.*` 后再做下述校验。锁被持有时返回 NOOP，由 Lead 告知稍后以同一 Comment 重查，不能在锁外继续写入。

#### Requirement 校验

1. `tfs.type` 为 Requirement/需求。
2. 已有 `analysis.human_approval.decision=approved`。
3. 当前 `analysis.source` 与批准内完整 Source 一致。
4. 批准 Comment 仍存在且属于当前 Issue。
5. 预约时重新固定 `approved_source`。
6. 当前不在 `in_review/done/unsupported`，无 `finalize.pending`，无冲突活跃 Run。

批准与预约可使用同一条 Human 评论，但必须先执行现有 `workitem approve`，再执行 `nightly-book`；预约命令不修改批准。

#### Bug 校验

1. `tfs.type=Bug`，TFS 来源身份完整。
2. 无冲突活跃 Run、无 `finalize.pending`、不在 `in_review/done/unsupported`。
3. 无有效 accepted Decision：路由 `wayfinder`，预约评论作为补充证据意图的引用，不在白天替 Wayfinder 作准入结论。
4. 有有效 accepted Decision：路由 `bug_fix`，核对现有证据、范围和当前状态是否允许安全继续。
5. 已有未确认外部写入、候选版本或 PR 身份冲突时拒绝预约。

#### 写入顺序

```text
验证固定执行环境
→ 获取 Workspace Lock
→ 锁内重新读取并校验
→ 写 nightly.reservation
→ 回读 Reservation
→ setStatusNoStart(scheduled)
→ 回读 Status、Owner、Reservation
→ 发布 /note booked
→ 输出 PASS
→ 释放锁
```

这样即使中断，也只会出现“Reservation 已写但尚未 scheduled”，Dispatcher 不会选中；同一命令可用同一 Comment 安全恢复。

#### 幂等与重复预约

- 同 Issue、同 night、同 Comment、同内容重放时，先区分登记中断与后续生命周期：
  - Reservation 有效、未取消、无 Attempt，且 Status 已为 `scheduled`：NOOP。
  - 上述条件相同，但 Status 仍等于 `return_snapshot.status`：允许补齐中断的 `scheduled` 写入，回读后 NOOP。
  - 已取消、已有 Attempt、已 `blocked` 或已进入后续研发阶段：只返回当前状态的 NOOP，**禁止再改回 `scheduled`**。
  - Status 与上述可恢复现场均不符：FAIL，交人工核查，不猜测覆盖。
- 同 Issue、同 night 仍存在有效 Reservation 时使用不同 Comment：FAIL/`active_reservation`，不静默替换意图；如不再执行可先取消，但同晚不能重约。
- **首版每 Issue 每 night 至多一代 Reservation。同晚取消后不允许重新预约**：原预约 Comment 重放只返回取消后的 NOOP，新 Comment 返回 FAIL/`rebook_next_night`；须待下一晚用新 Human Comment 建立新 Reservation。这样无需引入代际 ID，也能防止旧取消 Comment 取消新预约或晨间历史混算。
- 上一晚无 Attempt 的预约，在 05:30 后可用新 Comment 重新预约新 night；保留原始 Return Snapshot，不把 `scheduled` 当作恢复目标。
- 已有 Attempt 的同 Issue 同 night 不允许重新预约第二次。

### 7.4 `nightly-cancel`

1. 验证固定 Server Runtime 和 Delivery Lead 身份，获取与 Dispatcher 相同的 Workspace Lock。
2. 在锁内校验真实 Human 取消 Comment，并重新回读 Reservation、Attempt、Issue Status/Owner 和相关 Run。取消 Comment 必须属于同一 Issue，且时间不早于当前 Reservation 的 `requested_at`。
3. **无 Attempt**：先写入 `cancelled_at/cancel_comment_id` 并回读，形成取消 Tombstone；再用 `setStatusNoStart` 恢复 Return Snapshot，若 Owner 已漂移则用 `assignNoStart` 恢复，最终回读 Status/Owner/Reservation；Requirement 批准保留。
4. **Attempt 已确认且有 Run**：返回 FAIL/`already_dispatched`，附 Run ID；是否取消 Run 由 Human 另行决定。
5. **Attempt 未确认**：返回 UNKNOWN，附 Attempt ID；禁止恢复 Status/Owner 或再次派发。
6. 同一取消 Comment 重放时，若 Tombstone 已写但恢复未完成，则只完成剩余恢复；全部一致才返回 NOOP。旧 Comment 不能取消后续新一晚预约；首版禁止同晚重约，因此不存在旧取消作用于同晚新代际的入口。
7. 在输出前释放锁；任何取消分支都不得在锁外修改 `nightly.*`、Status 或 Owner。

取消采用“**先持久化取消 Tombstone，再恢复 Status/Owner**”。由于 Dispatcher 与取消同锁且会排除 cancelled Reservation，Tombstone 写入后即使进程崩溃，旧预约 Comment 重放也只能返回 NOOP，不会把 Issue 重新设为 `scheduled`；同一取消 Comment 可完成剩余恢复。取消成功返回后，不存在 Dispatcher 使用旧候选继续写 Attempt 的窗口。

### 7.5 `nightly-dispatch`

#### 执行身份硬门禁

在扫描和任何写入前验证：

1. 当前 Agent 是当前 Workspace 唯一 Delivery Lead，当前 Run 来自批准的 Nightly Dispatch Autopilot；无法核实 Trigger 来源时，至少同时验证 Autopilot 专用服务身份与固定 Runtime。
2. 当前 `MULTICA_WORKSPACE_ID` 与配置一致。
3. 当前 `MULTICA_DAEMON_ID` 在 `allowed_server_daemon_ids` 中。
4. 当前 Rondo/Multica CLI 版本符合启用清单。
5. `RONDO_NIGHTLY_POLICY` 合法。
6. `--dry-run` 可在其他环境只读运行，但必须明确输出未执行写入。

不满足即 FAIL，不能先写锁文件或 Metadata 再发现环境不受控。

#### 互斥锁

- 锁目录由 `RONDO_NIGHTLY_LOCK_DIR` 指定，位于固定服务器本地。
- 锁名包含 `workspace_id`，只作互斥，不保存业务事实。
- 获取锁后才扫描候选、计算额度、写 Attempt 和交接；整个临界区同步执行。
- `book/cancel/dispatch/reconcile` 的真实写入全部经过同一把锁，并在锁内重读；个人 Runtime、其他 Daemon 和其他服务器上的同名命令在写入前 FAIL。
- 锁已被活跃进程持有：本次 `NOOP/nightly_control_busy`，不得绕过锁继续执行。
- 发现 stale lock：首版返回 `UNKNOWN/stale_lock`，不自动偷锁；管理员核实 PID 和现场后清理。
- 固定服务器不可用时不切到另一台继续派发，避免本地锁失效。
- Autopilot schedule、Run now 和同一服务器上的重复 CLI 均经过同一把锁。
- 所有命令以 `finally` 释放已持有的锁；业务 UNKNOWN 不代表锁可永久保留，释放锁也不清除 Attempt 或取消 Tombstone。

#### Dry Run

只输出：

- 当前 night、窗口状态、已用额度；
- 候选顺序；
- 每个候选的 Gate 结果；
- 计划选择的 Issue、Route、目标 Agent/Runtime；
- 不写锁、Metadata、Status、Comment，不触发 Run。

### 7.6 `nightly-reconcile`

1. 在固定 Server Runtime 获取 Workspace Lock，读取 Attempt 及其持久化 `run_baseline.run_ids`；缺失或非法基线按 UNKNOWN 处理，禁止用内存或创建时间猜测。
2. 查询当前 Issue 完整 Run 历史，使用持久化基线计算差集。
3. 若可唯一确认 Attempt 对应的新 Run：写入 `run_id/confirmed_at` 并回读，输出 PASS。
4. 若仍是零个或多个可能 Run：输出 UNKNOWN，保留 Attempt，不更改 Status/Owner。
5. 即使确定没有 Run，也不自动清除 Attempt、不恢复预约、不再次启动；输出人工下一步。
6. 若发现重复 Run 或重复 PR：输出 UNKNOWN/`duplicate_delivery_suspected`，触发暂停条件。

首版 Attempt 关联以“交接前 Run ID 基线 + 目标 Agent + 新 Run + 时间/attribution”综合判定；不能仅凭当前 Owner 或任意历史 Assignment Run。

### 7.7 `nightly-report`

报告只读聚合以下来源：

- `nightly.reservation` / `nightly.dispatch`；
- Issue 当前 Status、Owner、Priority；
- Issue Run 历史与状态；
- `pr` Metadata 和已登记 PR 链接；
- 夜间 `/note` 事件；
- TFS ID（用于跨 Issue 去重和冲突检测）。

输出分类见第 13 节。发现同一 TFS ID 对应多个 Issue 时不自动合并事实，单列 `identity_conflict`。

---

## 8. 夜间派发算法

### 8.1 主流程

```text
验证执行身份、固定 Daemon、策略和版本
获取 Workspace Lock
计算当前 night；不在窗口则 NOOP
全量分页读取当前 Workspace 所有 Issue（不按 Status 过滤，含 done/closed）及 nightly.dispatch
构造额度与恢复集合：当前 night 的全部 Attempt，与 Issue 当前 Status 无关
先对集合内未确认 Attempt 做恢复检查：按持久化 Baseline 回读 Run，可补记确认事实，绝不启动
统计当晚 Attempt 数（confirmed + UNKNOWN + 后续取消）；>=3 则 NOOP
单独构造候选集合：仅 scheduled、当晚有效、未取消、无 Attempt 的 Issue
候选集合排除已有 Attempt；scheduled Reservation 非法时转 blocked，任何 Dispatch 元数据若无法判定 night/Attempt 则按 UNKNOWN 停止，不得忽略
按 Priority、requested_at、Issue Key 排序
for candidate in candidates:
    重新读取 candidate，避免使用扫描后的陈旧事实
    复核 Reservation、批准/准入、路由、Owner、Status
    查询冲突 Active/Pending Run
    复核目标 Agent 当前 Runtime、Runtime online、Daemon 允许列表
    if 永久授权/事实冲突:
        no-start 转 blocked，保留 Reservation，发布 /note
        continue
    if 暂时环境不可用:
        发布去重后的 /note deferred（或仅在报告中记录）
        continue
    完整记录 Run Baseline（全部 Full Run UUID）
    将 run_baseline 与 nightly.dispatch Attempt 一次性写入并回读（此刻占额度）
    no-start 更新为目标 Status + Assignee，并回读
    调用一次 issue rerun
    按已持久化 Baseline 回读并唯一认领新 Run
    if 确认:
        写 run_id/confirmed_at，发布 /note，输出 PASS
    else:
        保留无 run_id 的 Attempt，发布 /note，输出 UNKNOWN
    结束本轮
未派发任何候选则 NOOP，并输出各候选原因
释放锁
```

额度统计和 UNKNOWN 恢复不得只扫描 `scheduled`：Issue 在准备后已经变为 `todo/in_progress`，后续也可能进入 `in_review/done`。两类查询集合必须分离，否则既会突破每晚三单，也会漏掉需要恢复的 Attempt。

### 8.2 为什么允许跳过暂时不可用候选

- 每轮仍最多一个 Attempt。
- 避免一个 Runtime 暂时不可用的高优先级任务阻塞整晚其他有效预约。
- 永久冲突转 `blocked` 后不再反复扫描。
- UNKNOWN 不自动重试；其他 Issue 是否继续取决于 Run 查询是否仍可信：
  - 仅单 Issue 结果不明且平台查询整体可用：其他候选可在后续轮次继续。
  - Run/Metadata API 整体不可信：本轮 UNKNOWN，停止所有写入。

### 8.3 Gate 分类

| Gate | 暂时失败，可下轮复核 | 永久/需人工，停止该预约 |
| --- | --- | --- |
| 夜间窗口 | 尚未开始或已结束，NOOP | 非当晚预约不进入候选 |
| 批准版本 | — | Source 漂移、批准缺失、批准 Comment 不存在 |
| Bug 路由 | — | 类型未知、Decision 冲突、阶段不可恢复 |
| Run 冲突 | 已有活跃 Run 时可选择等待，但首版建议直接 blocked 以防误交接 | 存在无法解释的冲突 Run 必须 blocked |
| Runtime | Server Runtime offline、Daemon 暂不可用 | Runtime 未绑定、绑定到个人机且夜间策略不允许 |
| 凭证/环境 | 临时网络读失败按 UNKNOWN，不写 Attempt | 权限不足、工具缺失、版本不兼容 |
| Metadata | — | 必要字段缺失、JSON 非法、Reservation/Attempt 冲突 |

任何读取失败都不能当成“无冲突”“无 Run”或“未预约”。

### 8.4 启动与回读的精确边界

1. Attempt 写入之前必须完成所有可完成的校验。
2. Attempt 写入之后不再把任何异常称为“肯定未启动”。
3. `--no-start` 准备写入完成后必须回读 Status/Assignee，避免错误目标被 rerun。
4. `issue rerun` 全晚每预约最多调用一次。
5. 回读新 Run 是有界只读操作，可采用短间隔最多三次；它不是重新交接。
6. 零个新 Run、多个新 Run、响应丢失、目标 Agent 不符均为 UNKNOWN。
7. 确认的是“Run 已创建且目标正确”，不是研发成功，也不等待研发完成。

---

## 9. 交接与下游防重复

### 9.1 采用统一 Rerun 入口的原因

现有原生路径存在差异：

- Requirement 通常由 Lead @mention Engineer，Owner 可保持 Squad。
- Bug accepted 使用 `status=todo + assignee` 的原子 Assignment Trigger。
- 从自定义 parked 状态恢复到 `todo/in_progress` 的 Run attribution 可能不同。

若夜间分别模拟这些入口，回读规则和故障组合会显著增加。本设计统一为：

```text
issue update --status <target> --assignee-id <target-agent> --no-start
multica issue rerun <issue-id>
```

优点：

- 三条路由只有一次启动入口。
- 目标 Owner 与实际 Run Agent 一致，可继续使用现有 Run 内授权检查。
- 不依赖 CLI 是否能创建“真实 Mention”。
- 避免把 Assignment Run 的 attribution 规则误用于 Status/Mention Run。

必须在 P0 验证 `issue rerun` 对无历史 Run 的 Issue 的语义；若目标版本不支持，则改用经过 PoC 的原生 Assignment/Status Trigger，但仍需保持“一次准备、一次启动、一种回读契约”，不得多入口混用。

### 9.2 Run 认领

交接前记录并**随 Attempt 持久化**：

- 当前 Issue 全部 Full Run UUID（空历史也必须保存空数组）；
- 基线捕获时间、Attempt ID、目标 Agent；
- 如平台支持，记录 Trigger/Comment/Attribution 识别信息。

目标 Agent 既有 Run ID 已包含在上述集合中，不另建第二份基线。基线必须在 `issue rerun` 前可从全新进程回读。

交接后新 Run 必须同时满足：

1. 不在交接前基线中；
2. `issue_id` 与目标 Issue 一致；
3. `agent_id` 与目标 Agent 一致；
4. 创建时间与 Attempt 相符；
5. attribution/trigger 与选定启动方式兼容；
6. 数量恰好一个。

不能仅因“Owner 已是目标 + 存在任意历史 Run”返回 NOOP。

### 9.3 下游副作用

- 调度幂等不等于 PR exactly-once；现有平台也明确不保证外部副作用 exactly-once。
- 继续复用 `pr` Metadata 中稳定 `repo_key`、Candidate、PR ID/URL 和 Materialize 回读。
- Engineer/Bug Fix 在新 Run 开始时先读取已有交付事实；已有有效 Candidate/PR 时按现有恢复路径处理，不重新创建。
- UNKNOWN 核查必须同时查 Run、分支、Commit、PR，不允许只查 Run。
- 发现重复 PR 时禁止自动删除或关闭其中一个，保留证据并人工处理。

---

## 10. Keeper 与 Runtime 设计

### 10.1 策略分离

现有 `RONDO_RUNTIME_POLICY`：

```json
{
  "Engineer": {
    "primary_runtime_id": "<personal-runtime>",
    "fallback_runtime_id": "<server-runtime>"
  }
}
```

扩展可选 `nightly_runtime_id`：

```json
{
  "Engineer": {
    "primary_runtime_id": "<personal-runtime>",
    "fallback_runtime_id": "<server-runtime>",
    "nightly_runtime_id": "<server-runtime>"
  },
  "Wayfinder Agent": {
    "primary_runtime_id": "<personal-runtime>",
    "fallback_runtime_id": "<server-runtime>",
    "nightly_runtime_id": "<server-runtime>"
  },
  "Bug Fix Agent": {
    "primary_runtime_id": "<personal-runtime>",
    "fallback_runtime_id": "<server-runtime>",
    "nightly_runtime_id": "<server-runtime>"
  }
}
```

规则：

- Delivery Lead 试点期常驻固定 Server Runtime，但**不加入 Keeper 的 primary/fallback/nightly 策略**，避免用两个相同 Runtime ID 伪作主备并触发现有配置校验。由平台固定绑定和 `rondo doctor --require nightly` 断言其实际 Runtime/Daemon；发现漂移时 FAIL，Keeper 不自动改绑 Lead。
- 普通 Mode 只在 Nightly Control Window 之外维持 primary/fallback 语义；控制窗口内即使被旧 Cron 或延迟 Run 触发，也必须 NOOP，不能回切个人机。
- Nightly Mode 只在 `keeper_control_window` 内选择 `nightly_runtime_id`，窗口外 NOOP；不因 Personal Runtime 在线而切回个人机，也不让延迟旧 Run 在白天重新切回服务器。
- 普通与 Nightly Keeper Run 均在固定服务器上获取同一把 Workspace Keeper Lock；Cron 错开只用于减少竞争，不能代替按实际执行时间仲裁和互斥。
- Keeper 自身仍不参与改绑，固定服务器 Runtime，Max Concurrent Tasks=1。
- 未配置 `nightly_runtime_id` 的 Agent 不在夜间自动切换，相关预约不派发。
- Dispatcher 不读取 Keeper 的 Agent→Runtime 映射，只独立核实目标 Agent 当前 Runtime 属于允许的 Server Daemon。

### 10.2 Nightly Policy

Delivery Lead 与 Keeper 共用的 `RONDO_NIGHTLY_POLICY`（同一 Workspace 配置源，不在两处维护不同时间）：

```json
{
  "timezone": "Asia/Shanghai",
  "window": {
    "start": "19:30",
    "end": "05:30"
  },
  "keeper_control_window": {
    "start": "18:30",
    "end": "08:30"
  },
  "max_issues_per_night": 3,
  "allowed_server_daemon_ids": ["<daemon-a>"],
  "required_agents": [
    "Delivery Lead",
    "Engineer",
    "Wayfinder Agent",
    "Bug Fix Agent"
  ]
}
```

- 每轮一个 Issue 是代码固定约束，不在首版开放配置。
- Cron 间隔由 Trigger 管理，不在 Policy 重复维护。
- `window` 只控制 Issue 派发；`keeper_control_window` 控制 Runtime 仲裁，首版为 `[18:30, 次日08:30)`，覆盖夜间准备和晨间运行尾部。普通 Keeper Mode 在该窗口内 NOOP，Nightly Dispatch 仍只认 `window`。
- `allowed_server_daemon_ids` 是执行环境白名单，不是第二份 Agent Runtime 映射。
- 多 Daemon 时可列多个 ID，但 Dispatcher 自身固定其中一个；各 Agent 可使用同机其他受控 Daemon，容量须单独预算。

### 10.3 切换安全条件

Nightly Mode 改绑前逐 Agent 核实：

1. 目标 Runtime 存在、唯一、属于当前 Workspace 且 online。
2. 当前绑定与目标相同则 NOOP。
3. 当前 Agent 无无法安全处理的活跃、已派发、等待目录或恢复中的 Run。
4. 无该 Agent 相关未确认 Nightly Attempt。
5. 无当前 Issue 所需的未发布本地成果；无法核实时 FAIL，不猜。
6. 目标 Runtime 的 Rondo、模型、Git/TFS、凭证和构建环境已经验收。
7. 写入响应不确定时只回读 Agent，不重复改绑。

首版采取保守策略：**不能证明安全就不切换、不派发**。个人电脑已关机且无法核实本地成果时，不以“offline”替代安全证明；这可能导致预约未派发，晨间必须明确报告。

### 10.4 活跃 Run 与本地成果边界

- 不通过数据库修改 Runtime，不手工迁移 Run。
- 若目标平台已验证原生“queued/deferred 可迁移、running/dispatched 留原 Runtime”，可在后续版本放宽首版保守门禁；首版不依赖该行为。
- Runtime 改绑不会迁移未提交代码、CLI Session 或本地目录。
- 可跨机继续的 Issue 必须已有固定 OpenSpec/Git/Issue/PR 事实；只有本地文件的工作不允许夜间接续。
- 晨间切回个人 Runtime 同样执行安全检查；服务器仍有活跃 Run 时保持服务器绑定，等待下一次安全窗口。

### 10.5 Dispatcher 与目标 Agent 的 Runtime 复核

每次候选派发前实时查询：

```text
Target Agent
→ current runtime_id
→ Runtime online
→ Runtime daemon_id ∈ allowed_server_daemon_ids
→ Runtime/Agent/Workspace 与目标 Issue 一致
```

Keeper 的历史输出不能代替这一次实时检查。目标仍是 Personal Runtime 或无法确认时，不写 Attempt。

---

## 11. Autopilot 与受管配置

### 11.1 Nightly Dispatch

| 配置 | 值 |
| --- | --- |
| Agent | 复用 Delivery Lead |
| Autopilot Name | Nightly Dispatch |
| Mode | `run_only`（实际 CLI 字面量以目标版本 help 为准） |
| Runtime | 固定批准的 Server Runtime |
| Trigger 时区 | `Asia/Shanghai` |
| 执行频率 | 每 30 分钟 |
| 业务上限 | 每轮 1 Issue，每晚 3 Issue |
| 失败重试 | 不依赖 Autopilot 自动重试；下一轮重新筛选有效预约 |

建议 Prompt 保持 Thin Adapter：

```text
完成一次当晚预约派发，最多确认一个新研发交接。

仅处理仍有效的预约，不批准方案、不代替研发执行、不重发结果不明的交接。

最后输出本轮派发结果及需要人工处理的事项。
```

具体 CLI、锁、Metadata、Gate 和路由算法均不写入 Prompt。

### 11.2 Trigger 设计

为精确覆盖 19:30–05:00，可使用四个 Schedule：

```cron
30 19 * * *
0,30 20-23 * * *
0,30 0-4 * * *
0 5 * * *
```

全部显式使用 `Asia/Shanghai`。05:30 不配置新派发 Trigger；即使其他手工/延迟触发落到 05:30，CLI 时间 Gate 仍返回 NOOP。

Provision 只负责 Autopilot 对象；**不因 manifest 中出现 `schedule_note` 就视为 Trigger 已创建**。管理员在 P0 和隔离验收后创建并回读 Trigger。

### 11.3 Keeper Nightly Autopilot

复用 Keeper Agent，新增独立 Nightly Autopilot，通过薄 Prompt 表达“按夜间服务器策略协调 Runtime”。两种 Mode 共用 Keeper Lock，并按**实际执行时间**检查 `keeper_control_window`；仅错开 Cron 不足以防止延迟 Run 回切。

首版调度建议：

- 18:30、18:45、19:00、19:15：Nightly Mode。
- 普通 Keeper Mode 在 `[18:30, 次日08:30)` 一律 NOOP；移除当前普通 Keeper 的 19:00 Trigger，其他日程也必须经过该时间 Gate。
- 08:30 起：普通 Mode 安全切回；有活跃 Run 时保持绑定。
- 具体 Cron 在 PoC 后固化；普通/Nightly Mode 竞争、旧 Cron 重入和延迟普通 Run 均须通过互斥与仲裁验收。

### 11.4 Manifest 与状态供给

需要修改：

- `workspace-config/provisioning.json`：`workflow.statuses` 增加 `scheduled`，`autopilots` 增加 Nightly Dispatch 与 Keeper Nightly。
- `rondo/src/clients/required-statuses.ts`：增加 `scheduled`。
- `rondo/src/commands/workspace/provision.ts`：如扩展 Autopilot 字段，必须同步 Manifest 类型和供给逻辑。
- Auto-start 关闭：若目标版本无 CLI/API 管理能力，由管理员在 UI 配置，并通过 `doctor` 或人工证据验收；不得伪造 provision 已管理该字段。

---

## 12. 容量、凭证与成本

### 12.1 试点配置

| 层级 | 初值 | 说明 |
| --- | --- | --- |
| Workspace Nightly | 每轮 1 Issue，每晚 3 Issue | Rondo 业务限额，跨午夜不重置 |
| Daemon | `MULTICA_DAEMON_MAX_CONCURRENT_TASKS=3` | 同一 Daemon 的所有 Workspace 共享 |
| Server Runtime | 建议并发 3 或按实际容量进一步收紧 | Runtime 下所有 Agent 共享，首版至少纳入验收 |
| 专业 Agent | Engineer/Bug Fix/Analyst 等每实例 1 | 避免同 Agent 多任务争用；不改变同 Issue 原生串行规则 |
| Dispatcher | 每 Workspace 单写者 | Autopilot 自身并发不作为互斥保证 |
| 模型网关 | 按现有 RPM/TPM 与预算能力配置 | 费用硬限制必须由服务端提供 |

示例：

```bash
MULTICA_DAEMON_MAX_CONCURRENT_TASKS=3
```

理论并发：一个 Daemon×3=3；同机四个 Daemon×3=12。不能只按物理机名称推断实际容量。

### 12.2 服务器与凭证

- 每个 Workspace 使用独立 Runtime 注册和明确的凭证注入。
- 不允许跨 Workspace 复用 Runtime ID 或默认 Profile 猜测身份。
- TFS PAT、Git 凭证、Multica Token 只存在平台 custom_env/密钥管理，不写 Metadata、Comment、Overlay 或 stdout。
- Dispatcher 只能读写本 Workspace Issue/Agent/Runtime；权限不足直接 FAIL，不使用个人 PAT 代理提权。
- 业务仓、根仓、构建缓存和临时目录按 Workspace/Run 隔离；验证实际账号和目录权限。
- 所有服务器安装同一获批 Rondo 版本；启用前记录 Multica Server/CLI/Daemon、底层模型 CLI 和 Git/TFS 工具版本。

### 12.3 成本观测

每晚记录：Issue 数、实际 Run 数、排队时长、模型限流、Token 用量、CPU/内存峰值和构建时长。

并发为 1 仍可能持续消耗 Token；每晚 3 Issue 只减少请求机会，不构成金额保证。

---

## 13. 审计、晨间报告与告警

### 13.1 事件审计

以下状态变化发布 `/note`：

- booked、rebooked、cancelled；
- dispatch_confirmed、dispatch_unknown；
- blocked、deferred（相同 Issue+night+reason 只记一次，避免每 30 分钟刷屏）；
- reconcile_confirmed、identity_conflict、duplicate_suspected。

每条至少包含 night、Issue、Reservation/Attempt ID、原因、Run/PR 引用（如存在）。Comment 创建沿用“写前基线 + 新 Comment 唯一认领”，响应丢失时不盲目重发。

### 13.2 晨间分类

每条 Reservation 必须且只能有一个 `primary_category`。按以下优先级判定，满足前一项后不再落入后续分类；`identity_conflict`、`duplicate_suspected`、`external_write_unknown` 等作为独立 `alerts[]`，不与主分类混算：

| 优先级 | 主分类 | 判定依据 | 处理 |
| --- | --- | --- | --- |
| 1 | `cancelled_before_attempt` | 已取消且无 Attempt | 已恢复原阶段，不进入未派发 |
| 2 | `unknown` | Attempt 无 confirmed Run、Run 不可唯一认领，或已确认 Run 的外部写入结果仍不明 | 先查 Run/分支/Commit/PR，禁止重发 |
| 3 | `running_or_queued` | Attempt 已确认，Run 活跃或已入队未执行 | 保留现场，禁止重复派发 |
| 4 | `completed` | 按现有 Finalize 事实确认已收口 | 正常归档，不重复推进 |
| 5 | `pending_pr` | 已登记有效 PR，等待人工审查 | Human 审查并决定是否合并 |
| 6 | `needs_supplement` | blocked、研发失败、缺证据/环境/授权/验证条件，或 Run 结束但无 PR 且未收口 | 负责人补充后明确继续方式；可有无 Attempt |
| 7 | `not_dispatched` | 当晚 Reservation 仍有效、无 Attempt，且不属于 blocked/取消/UNKNOWN | 白天处理，或下一晚用新 Comment 重新预约；附 deferred 原因 |

因此，blocked 且无 Attempt 归入 `needs_supplement`，不重复计入 `not_dispatched`；已入队未执行归入 `running_or_queued`。身份冲突和重复疑似仍保留原分类，同时通过 Alerts 单列并触发暂停，不能被分类或 TFS 去重隐藏。

### 13.3 报告汇总

每个 Item 至少包含 `issue`、`tfs_id`、`primary_category`、`alerts`、`reservation_id`、`attempt_id`、`attempt_state`、`run_id` 和 PR 引用。汇总示例：

```json
{
  "result": "PASS",
  "night": "2026-12-30",
  "workspace_id": "<id>",
  "summary": {
    "reserved": 5,
    "attempts": 4,
    "dispatched_confirmed": 3,
    "unconfirmed_attempts": 1,
    "cancelled_before_attempt": 0,
    "not_dispatched": 1,
    "unknown": 1,
    "running_or_queued": 1,
    "pending_pr": 1,
    "needs_supplement": 1,
    "completed": 0,
    "identity_conflicts": 0,
    "duplicate_suspected": 0
  },
  "items": []
}
```

该例表示：一个有效预约未派发，一个 Attempt 未确认，三个已确认 Run 分别处于执行中、待审 PR、需要补充，主分类合计为五。

必须满足以下不变量：

```text
reserved = cancelled_before_attempt + not_dispatched + unknown
         + running_or_queued + pending_pr + needs_supplement + completed

attempts = dispatched_confirmed + unconfirmed_attempts
```

`unknown` 还可能包含“Run 已确认但外部写入不明”，所以不能用 `unknown` 代替 `unconfirmed_attempts` 计算 Attempt 数。

除上述汇总公式外，还必须执行 Item 级跨口径校验：

```text
attempts = count(Items where attempt_id is present)
unconfirmed_attempts = count(Items where attempt_id is present
                               and attempt_state = unconfirmed)
```

- `cancelled_before_attempt`、`not_dispatched` 必须 `attempt_state=none` 且无 `attempt_id`。
- `unknown`、`running_or_queued` 必须有 Attempt；后者必须 `attempt_state=confirmed`。
- `needs_supplement`、`pending_pr`、`completed` 可有无 Attempt，但必须显式保存 `attempt_state=none/unconfirmed/confirmed`；无 Attempt 却有人工 PR 或完成现场时，以 `external_origin=manual_or_existing` 说明，不得反推存在夜间 Attempt。
- 任一 Item 的 `attempt_id/run_id/attempt_state/primary_category` 不满足上述组合时，报告数据质量校验 FAIL，不能输出看似闭合的汇总。

因此，“分类称未派发但存在 Attempt”或“无 Attempt 的 blocked 被计入 Attempt 数”都会直接验收失败。

Issue 维度先按上述不变量对账；TFS 维度再按 `tfs_id` 分组统计唯一工作项。相同 TFS ID 对应多个 Issue 时保留全部 Items、增加 `identity_conflict` 告警和独立分组结果，不自动合并或删除任何一条，确保冲突不会破坏 Issue 维度的数量闭合。

### 13.4 告警与暂停

以下情况立即暂停新增派发：

- 重复 Run、重复 PR 或重复交付疑似；
- 越权执行、跨 Workspace 写入；
- Status/Metadata/Comment 异常回写；
- 非允许 Daemon 上发生真实派发；
- Run 查询整体不可信或锁文件异常。

告警入口首版使用 Issue `/note`、Autopilot Run 输出和晨间报告；不另建监控服务。生产可将 UNKNOWN 输出接入既有告警平台。

---

## 14. 异常处理矩阵

| 场景 | 系统行为 | 是否占额度 | 是否允许自动重试 |
| --- | --- | --- | --- |
| 重复同一预约 Comment | 仅登记中断可补齐 scheduled；已取消、Attempt、blocked 或后续阶段只返回现状，不改状态 | 否 | 同命令按生命周期幂等恢复 |
| 同晚不同预约 Comment | 有效预约返回 active_reservation；已取消返回 rebook_next_night | 否 | 不自动处理 |
| 未派发取消 | 恢复原 Status/Owner，保留批准 | 否 | 同一取消可幂等恢复 |
| 已确认派发后取消 | 返回 Run，交 Human 决定 | 是 | 不自动取消 Run |
| Attempt UNKNOWN 后取消 | 返回 UNKNOWN | 是 | 不恢复、不重发 |
| 批准后 OpenSpec 修订 | blocked，停止该预约；须重新批准 | 否 | 首版同晚不重约，下一晚用新 Comment 预约 |
| 普通存量 Issue 重复同步 | 不改 Status/Owner | 否 | 原同步幂等 |
| Runtime offline | deferred，不写 Attempt | 否 | 下一轮复核 |
| Agent 未绑定 Server Runtime | deferred 或配置 FAIL，不写 Attempt | 否 | 等 Keeper/管理员修复 |
| Active Run 冲突 | blocked/待核查，不写 Attempt | 否 | 不自动交接 |
| Attempt 已写，进程在 rerun 前崩溃 | 保留 UNKNOWN，后续只读核查 | 是 | 禁止第二次 rerun |
| rerun 已创建 Run，响应丢失 | 回读唯一 Run 后确认 | 是 | 禁止重发，只允许回读恢复 |
| 回读零个新 Run | UNKNOWN | 是 | 不自动重发 |
| 回读多个可能 Run | UNKNOWN/重复疑似 | 是 | 暂停并人工核查 |
| 研发 Run 失败 | 走原研发恢复和人工边界 | 已占 Issue 额度 | 不新增夜间派发 |
| 05:30 后仍在队列 | 保留并等待执行 | 是 | 不取消 |
| 05:30 后仍无 Attempt | 晨间未派发 | 否 | 不自动滚入下一晚 |
| stale lock | UNKNOWN，暂停该 Dispatcher | 视已有 Attempt 而定 | 不自动偷锁 |
| 多 Daemon 超容量 | 配置/压测失败，暂停扩量 | 不适用 | 先拆分容量预算 |

---

## 15. 代码与资产改造清单

### 15.1 新增 Rondo 模块

```text
rondo/src/commands/workitem/nightly/
  model.ts              # Reservation、Attempt、解析与结构校验
  window.ts             # Night Window、时区、排序、额度口径
  policy.ts             # RONDO_NIGHTLY_POLICY 解析与验证
  lock.ts               # 固定服务器 Workspace 互斥，不含业务事实
  gates.ts              # 预约/派发只读 Gate 与失败分类
  book.ts               # nightly-book
  cancel.ts             # nightly-cancel
  dispatch.ts           # nightly-dispatch 主流程
  reconcile.ts          # nightly-reconcile
  report.ts             # nightly-report
  *.test.ts             # 对应单测
```

如评审认为文件过细，可合并为小数量模块；**不新增独立运行时服务或数据库**。

### 15.2 修改现有模块

| 文件 | 改造 |
| --- | --- |
| `rondo/src/index.ts` | 注册五个命令 |
| `rondo/src/clients/multica.ts` | 抽取/补充 Issue List、Active Runs、Rerun、Run Readback、Autopilot 身份核验等受控封装 |
| `rondo/src/clients/required-statuses.ts` | 登记 `scheduled` |
| `rondo/src/commands/delivery/handoff.ts` | 抽取可复用 Run Baseline 类型/只读 helper；保持原 `apply-decision` 行为不变 |
| `rondo/src/commands/delivery/verify-decision.ts` | 提取不含“必须已有活跃 Engineer Run”的纯批准复核 |
| `rondo/src/commands/runtime/reconcile.ts` | 增加 Nightly Mode 和安全检查，保持普通 Mode 默认兼容 |
| `rondo/src/commands/doctor/*` | 增加 `nightly` 检查：状态、Auto-start、策略、Runtime、Daemon、版本、Trigger 与冲突 Wakeup |
| `rondo/COMMANDS.md` | 新命令、输出、退出码和运维边界 |
| `rondo/test/mock-multica.cjs` | 增加预约、锁、rerun、Run 分页和响应丢失场景 |

### 15.3 Agent 与配置资产

```text
agents/delivery-lead/instructions.md
agents/delivery-lead/nightly-dispatch-prompt.md       # 或统一 autopilot-prompt 命名
agents/keeper-agent/instructions.md
agents/keeper-agent/nightly-autopilot-prompt.md
agents/engineer/instructions.md
agents/wayfinder-agent/instructions.md                # 以实际目录名为准
agents/bug-fix-agent/instructions.md
workspace-config/provisioning.json
workspace-config/workspaces/<slug>.json               # 仅保存非敏感供给/ overlay 事实
.claude/skills/rondo-sync/config/runtime-policy.json.example
```

- Delivery Lead 增加预约/取消语义映射和命令使用约束。
- 研发角色增加 `scheduled` 防误执行防线。
- Keeper 增加 Nightly Mode，业务 Gate 不进入 Keeper Instructions。
- 真实 Runtime/Daemon ID 在目标 Workspace 回读后配置，不使用文档示例值。

### 15.4 设计文档同步

评审通过并实施后同步：

- `01-multica-openspec-design-guideline.md`：Status 与 Metadata 正式归属。
- `02-multica-delivery-lifecycle-design.md`：夜间预约、派发和晨间恢复主流程。
- `07-multica-openspec-implementation-roadmap.md`：PoC、实施和验收状态。
- 本详细设计只作为专项方案，不与主文档长期维护两套冲突规则。

---

## 16. 测试设计

### 16.1 单元测试

| 领域 | 必测用例 |
| --- | --- |
| Night Window | 19:29/19:30、05:29/05:30、跨午夜、跨月、Cron 延迟、显式 night |
| Reservation | 合法解析、缺字段、非法 JSON、错误 Source、Return Snapshot、取消 |
| Book | 同 Comment 重放、不同 Comment、批准缺失、版本漂移、Bug 三路由、写入中断恢复；已取消/Attempt/blocked 重放不得回到 scheduled；同晚取消后禁止重约 |
| Cancel | 无 Attempt、confirmed、UNKNOWN、旧 Comment 不能取消新预约、取消 Tombstone 中断恢复、取消与派发互斥 |
| Quota | confirmed/UNKNOWN/cancelled Run 均计额；deferred/FAIL 不计额；跨午夜不重置；Issue 离开 scheduled 后仍计额 |
| Sort | Priority、requested_at、稳定 tie-breaker |
| Dispatch | 每轮最多一个、连续四个预约最多三个 Attempt、永久 blocked、临时 deferred、API 不可信停止 |
| Run Readback | 零个、一个、多个、新 Agent 不符、attribution 不符、分页、全新进程读取持久化 Baseline |
| Lock | book/cancel/dispatch/reconcile 重入、schedule/Run now 竞争、取消与派发竞争、stale lock、锁释放 |
| Keeper | Nightly/普通 Mode 隔离、普通 Keeper 19:00 旧日程与延迟 Run 在控制窗口 NOOP、双离线、活跃 Run、UNKNOWN、目标相同 NOOP |
| Report | 七类主分类唯一归属、队列中、TFS 分组与身份冲突、Alerts 独立、汇总公式与 Item 跨口径校验；覆盖无 Attempt 的 blocked、未派发却存在 Attempt 的反例 |

### 16.2 CLI 集成与故障注入

使用现有 `mock-multica.cjs` 模式注入：

1. Reservation 写成功、响应丢失。
2. Status 写成功、响应丢失。
3. Attempt 写成功后进程退出。
4. no-start 准备成功、rerun 未调用。
5. rerun 未创建 Run、响应丢失。
6. rerun 已创建 Run、响应丢失。
7. Run 已创建但列表分页延迟，随后只读恢复。
8. 两个 Dispatcher 同时启动，只有一个获得锁。
9. Run now 与 schedule 同时触发。
10. Comment 已创建但响应丢失，不能重复发审计。
11. Keeper agent update 已改绑但响应丢失，不重复写。
12. 非允许 Daemon、错误 Workspace、非服务身份在任何写入前 FAIL。
13. 取消与派发并发：两者只能串行；取消成功返回后不得再出现 Attempt 或 Run。
14. no-start 准备完成、rerun 结果不明后杀死进程，由全新进程凭持久化 Baseline 恢复，不得第二次 rerun。
15. 连续四个有效预约且已派发 Issue 离开 `scheduled`，第四单仍被晚间额度阻止。
16. 普通 Keeper 在控制窗口内延迟执行或与 Nightly Mode 并发，不得把 Agent 回切个人机。
17. 取消 Tombstone 已写但 Status 尚未恢复时进程退出：Dispatcher 不得选中，旧预约 Comment 重放不得重新停放，同一取消 Comment 可完成恢复。
18. 同晚取消后用新 Comment 重约必须 FAIL；旧取消 Comment 不得影响下一晚新预约。

### 16.3 隔离 Workspace PoC

#### A. Requirement

- 固定 Change 并获得真实 Human 批准。
- 预约后白天无 Run、无代码变化。
- 修订 Change 后旧批准不得派发。
- 重新批准后夜间只产生一个 Engineer Run。
- 产出真实 PR、验证结果和剩余风险。

#### B. 未准入 Bug

- 补充日志与复现步骤后预约。
- 夜间到 Wayfinder，不直接到 Bug Fix。
- accepted 后沿现有交接进入 Bug Fix；needs_human 时晨间明确缺什么。

#### C. 已准入 Bug

- 夜间直接恢复到 Bug Fix。
- 既有证据、仓库范围和验证事实不丢失。
- 已存在 PR/Candidate 时恢复而不是重复创建。

#### D. 取消与异常

- 未启动取消恢复原阶段和批准。
- 已启动取消不擅自改状态。
- 服务器不可用、响应丢失、重复触发、锁冲突、晨间仍运行全部覆盖。

### 16.4 容量验收

四个 Workspace 分别预约 5、3、4、2 单：

- 当晚最多 `3+3+3+2=11` 个 Issue Attempt。
- 至少三个未派发，次晨清晰可见。
- Daemon=3 且一个后台 Run 占用时，研发 Run 同刻最多两个（还需受 Runtime/Agent 更紧约束）。
- 多 Daemon 场景按实际进程数验证总并发，不把配置值相加后直接当作安全容量。

---

## 17. 部署、迁移与回滚

### 17.1 部署顺序

1. 锁定目标 Multica Server/CLI/Daemon 与 Rondo 版本，完成全部 P0-A 平台能力 PoC。
2. 开发并发布新 Rondo 到固定服务器和相关个人 Runtime，完成单元/集成测试。
3. Provision `scheduled`、Nightly Dispatch、Keeper Nightly；不自动启用 Trigger。
4. 在 UI 关闭 `scheduled` Auto-start 并回读；配置 Runtime/Daemon/Agent 并发。
5. 将 Delivery Lead 常驻固定 Server Runtime；配置 Keeper `nightly_runtime_id`、共用 Nightly Policy、固定锁目录和服务器凭证，移除普通 Keeper 19:00 Trigger。
6. 完成 `rondo doctor --require nightly`、隔离端到端验收及全部 P0-B 实现门禁。
7. 确认 P0-A/P0-B 全部关闭后，先启用 Keeper Nightly，再启用一个 Workspace 的 Nightly Dispatch。
8. 观察一晚并完成对账，再扩大到 3–5 晚和多 Workspace。

### 17.2 存量 Issue 迁移

- 不批量修改存量 Issue，不自动创建预约。
- 无 `nightly.*` Metadata 的 Issue 行为完全不变。
- 只有真实 Human 新 Comment 驱动的新预约才进入 `scheduled`。
- 不将既有 `todo/backlog` 批量转换为 `scheduled`。

### 17.3 回滚

发现重复交付、越权或异常回写：

1. 立即暂停 Nightly Dispatch Trigger，保留 Keeper 的必要安全协调。
2. 不批量恢复 Status，不删除 Metadata，不取消全部 Run。
3. 列出 confirmed、queued/running、UNKNOWN、未派发四类现场。
4. UNKNOWN 逐项查 Run、分支、Commit、PR；重复疑似保留全部证据。
5. 无 Attempt 的预约可用 `nightly-cancel` 恢复；有 Attempt 的按实际 Run 处理。
6. 确认无残留写入后，才允许重新启用 Trigger。
7. 软件回滚到旧 Rondo 前必须确保没有新版 Attempt 处于未确认状态；旧版本不识别新 Metadata 时不得继续派发。

---

## 18. 分阶段实施与验收

### Phase 0：平台 PoC 与设计签审

交付：

- P0-A 平台能力证据矩阵与后续 P0-B 验收清单。
- 固定版本、服务器、Runtime、Daemon 和权限清单。
- D1～D10 评审结论。

退出条件：所有 P0-A 有真实证据；不通过项有明确替代设计。P0-B 随对应实现阶段关闭，全部 P0 通过前不得启用生产 Trigger。

### Phase 1：预约、取消与报告

交付：

- `scheduled`、Metadata、固定 Server Runtime 上的 book/cancel/report、共用 Workspace Lock、Instructions 与供给；关闭 P0-4 中 book/cancel 的命令级门禁。
- 单元/集成测试及手动 Trigger 验证。

通过条件：

- 白天不误启动。
- 取消恢复原阶段，Requirement 批准不丢失。
- 重复同步不激活，修订后旧批准不放行。
- 待调度列可见，预约与取消均可回读。

### Phase 2：单 Workspace 派发与 UNKNOWN 恢复

交付：

- 单写者锁、三路由、含持久化 Baseline 的 Attempt、Run 回读、Reconcile、事件审计；关闭 P0-4 中 dispatch/reconcile 的命令级门禁，以及 P0-5、P0-10。

通过条件：

- 一条 Requirement 和一条 Bug 完整过夜。
- 每轮最多一个、每晚最多三个。
- 所有故障注入均不自动重发。
- 重复派发和重复 PR 为零，UNKNOWN 均有晨间条目。

### Phase 3：Keeper 与共享服务器

交付：

- Nightly Mode、普通/Nightly 互斥与时间仲裁、目标 Runtime 实时复核、服务器环境与容量配置；关闭 P0-7 实现部分。

通过条件：

- 个人电脑安全关机后任务可继续；不能安全切换时明确未派发。
- 活跃 Run 不被迁移或强断。
- 服务器不可用、响应丢失、重复触发、晨间仍运行均符合异常矩阵。
- 连续 3–5 晚每笔预约都有结果。

### Phase 4：多 Workspace 扩大

通过条件：

- 并发不超 Daemon/Runtime/Agent 任一配置。
- 14 预约示例与额度口径正确。
- 排队、资源峰值和 Token 成本符合预算。
- Issue 维度满足 §13.3 汇总公式与 Item 跨口径校验；TFS 维度完成唯一工作项分组，身份冲突和重复疑似不被去重隐藏。

---

## 19. 需求到设计追踪矩阵

| 原方案能力 | 设计章节 | 主要验收 |
| --- | --- | --- |
| 原 Issue 预约与 Lead 确认 | §6、§7.3 | 真实 Comment、待调度列、回读 |
| 取消预约 | §7.4 | 未启动恢复；已启动不误停 |
| `scheduled` 防误启动 | §5 | Auto-start off、no-start、Comment 防线 |
| 三条按阶段路由 | §5.3、§9 | Engineer/Wayfinder/Bug Fix 各一例 |
| 每 30 分钟、每轮一单 | §8、§11 | 锁内单 Attempt、Cron 证据 |
| 每晚三单、跨午夜 | §4、§8 | 边界与额度单测 |
| 批准版本与安全复核 | §7、§8 | Source 漂移不放行 |
| 单次交接与 Run 回读 | §8、§9 | 唯一新 Run；UNKNOWN 不重发 |
| Keeper 夜间服务器 | §10 | 普通/夜间策略隔离、安全切换 |
| Daemon 共享并发 | §12、§16.4 | 三层并发与多 Daemon 压测 |
| 晨间五类清单 | §13 | 唯一主分类、汇总公式、Item 跨口径校验、TFS 分组、身份冲突 |
| 人工 PR 审查合并 | §2、§9、§13 | 无自动合并，原 Finalize 不变 |
| 试点暂停与回滚 | §17、§18 | Trigger 可停、现场可追、无批量破坏 |

---

## 20. 评审后仍需确认的问题

以下不是让 Agent 自行决定的事项，需要方案 Owner/平台 Owner 确认：

1. **Owner 变更**：是否接受 Requirement 派发后 Owner 从 Delivery Squad 变为 Engineer（D6）。若必须保持 Squad Owner，则 D5 改为真实 Mention，并重新设计 Run 回读。
2. **Rerun 适用性**：目标版本是否允许无历史 Run 的 Issue 使用 `issue rerun`；不允许时采用哪种唯一原生 Trigger。
3. **本地成果证明**：Keeper 能否通过平台 API 获取足够的 Checkout/未推送事实；若不能，是否接受“无法证明即不切换”的保守可用性。
4. **Lead 常驻服务器**：是否接受试点期 Delivery Lead 常驻固定 Server Runtime，使预约、取消和派发共用本地锁。若白天必须回个人机，需要另审固定服务器控制 Run 的转发方案，不能直接本机写入。
5. **同晚不重约**：是否接受首版同晚取消后不能再次预约，只能下一晚用新 Comment 预约。若必须支持同晚重约，需要增加 Reservation 代际标识和旧 Comment fencing。
6. **单服务器可用性**：首版 Dispatcher 不做 HA、stale lock 需人工解除是否满足试点目标。
7. **Active Run 冲突**：首版建议转 blocked/待核查；若允许等待后续轮次，需要定义最长等待与防饥饿策略。
8. **自动启动配置管理**：目标版本是否可回读 `scheduled.auto_start`；若不能，人工验收证据由谁保存。
9. **服务身份**：如何可靠区分 Nightly Dispatch Autopilot Run 与 Delivery Lead 的普通 Run，防止人工直接调用真实派发。
10. **历史保留期**：Issue Comment/Run/Autopilot History 的实际保留策略是否满足团队审计要求。
11. **Runtime/Agent 并发初值**：除 Daemon=3 外，Server Runtime 和专业 Agent 的实际配置是否按本设计收紧。
12. **模型预算**：网关是否支持夜间硬预算、告警或熔断；不支持时只能声明软成本控制。

在这些问题形成结论前，本文是**可评审的完整落地设计**，不是对现网能力的承诺。
