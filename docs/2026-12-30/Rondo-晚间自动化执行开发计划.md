# Rondo 晚间自动化执行开发计划（评审稿）

> - 日期：2026-12-30
> - 状态：Draft，供开发计划评审；所有任务默认未开始
> - 设计基线：[Rondo 晚间自动化执行详细设计](./Rondo-晚间自动化执行详细设计.md)
> - 方案背景：[Rondo 晚间自动化执行方案](./Rondo-晚间自动化执行方案.md)
> - 当前代码基线：`dev` / `d2ac452`，Rondo `1.2.61`
> - 当前实施状态：**仅完成方案与详细设计；未开发夜间命令、未配置生产状态或 Trigger、未做平台 PoC**
> - 计划原则：先 PoC 后开发、先垂直闭环后扩路由、先固定 Runtime 后自动切换、先隔离后试点、按证据过 Gate

---

## 0. 计划使用方式

### 0.1 文档分工

- 详细设计拥有状态、Metadata、CLI、锁、交接、UNKNOWN、Keeper、晨间报告等领域契约。
- 本计划只拆解实施顺序、任务依赖、责任角色、交付物、测试证据和发布门禁，不另立一套业务规则。
- 若实施中发现设计与平台实际行为不一致，先更新详细设计并重新评审，再调整本计划；不得用代码现状 silently 改写授权边界。
- 为降低首次闭环的并行风险，本计划把详细设计 Phase 2 的三路由派发拆成 Phase 2（Requirement 垂直切片）和 Phase 3（两条 Bug 路由），再把 Keeper、单 Workspace 试点和多 Workspace 运营分别列为 Phase 4/5；领域契约不变。
- 设计评审通过、代码合入、软件发布、平台配置、隔离验证、试点运行、生产扩大是不同状态，不能相互替代。

### 0.2 状态与证据约定

任务状态建议使用：

| 状态 | 含义 |
| --- | --- |
| `[ ]` | 未开始 |
| `[~]` | 进行中，需在任务跟踪处记录实际负责人和阻塞 |
| `[x]` | 交付物完成且对应证据已核验，不代表后续部署或运行验收自动完成 |
| `BLOCKED` | 依赖或决策未满足，不得标记完成 |

证据统一建议保存到：

```text
validation/nightly/
  <YYYY-MM-DD>-<phase>/
    environment.md       # 版本、Workspace、Runtime、Daemon、配置回读
    commands.txt         # 可公开的命令与退出码，不记录 Token/PAT
    results.json         # 结构化输出
    runs.md              # Issue/Run/PR 对照
    README.md            # 结论、限制、未通过项
```

证据目录是验证记录，不是运行时第三事实库。真实业务事实仍以 Multica、OpenSpec、Git/PR 和 TFS 为准。

### 0.3 责任角色

以下为角色分工，不代表已经指定具体人员：

| 角色 | 主要职责 |
| --- | --- |
| Design Owner | 决策签审、设计变更、跨阶段 Gate 结论 |
| Platform Owner | Multica 版本、Status、Autopilot、Runtime、Daemon、权限与平台 PoC |
| CLI Owner | Rondo Model、Window、Lock、Book/Cancel、Dispatch/Reconcile/Report 与测试 |
| Keeper Owner | Runtime Policy、模式仲裁、安全切换与 Keeper 验证 |
| Agent/Config Owner | Instructions、Thin Prompt、Provisioning、Workspace Overlay 与非敏感配置 |
| QA/Evidence Owner | Mock、并发/故障注入、隔离 E2E、证据矩阵与回归 |
| Pilot Owner | 试点 Issue 选择、每日晨间对账、暂停和扩量决定 |
| Human Reviewer | Requirement 批准、预约/取消、Bug 补充、PR 审查合并及 UNKNOWN 处置 |

一个任务可以有多个协作者，但只能有一个最终确认其验收证据的角色。

---

## 1. 目标、范围与完成定义

### 1.1 最终交付目标

1. Human 在原 Issue 通过 Delivery Lead 预约或取消夜间执行。
2. Requirement、未准入 Bug、已准入 Bug 三条路径共用一个受控 Dispatcher。
3. 每 Workspace 每轮最多一个 Attempt，每晚最多三个，跨午夜不重置。
4. 同一预约只发起一次交接；UNKNOWN 占额且绝不自动重发。
5. 预约、取消、派发和恢复写在固定服务器上使用同一 Workspace Lock。
6. Keeper 在受控时段安全协调 Runtime；不安全时不切换、不派发。
7. 晨间能从原 Issue、Run、PR 和事件 Comment 还原每笔预约的结果。
8. 具备单 Workspace 试点、多 Workspace 扩容、暂停、回退和完整测试证据。

### 1.2 不在本开发计划中扩大范围

- 不新增调度数据库、调度微服务、Bot Workspace 或夜间研发 Agent。
- 不实现 Dispatcher 跨服务器 HA、自动偷锁或自动清理 UNKNOWN。
- 不实现同晚取消后重约；首版只能下一晚用新 Comment 重新预约。
- 不自动迁移或终止活跃 Run，不自动合并 PR。
- 不因为 PoC 或试点需要跳过 Human Approval、Wayfinder 准入或现有研发 Gate。

### 1.3 全局 Definition of Done

只有同时满足以下条件，才能声明对应能力“完成”：

- 代码和配置按任务合入，静态检查、构建和相关测试通过；
- 文档中的数据契约、输出和退出码与实现一致；
- 故障注入覆盖成功、明确失败和结果不明，不只覆盖 Happy Path；
- 需要平台能力的任务具有目标安装版本的真实回读或运行证据；
- 未确认写入没有被当作失败自动重试；
- 没有重复 Run、重复 PR、跨 Workspace 写入或越权执行；
- 需要部署的能力已明确记录软件版本和实际 Runtime，不能只写“代码已合入”；
- 未通过项进入阻塞清单，不以口头说明关闭。

---

## 2. 开发前必须签审的决策

以下决策直接影响数据模型、交接方式和部署拓扑，应在 Phase 0 初期确认：

| 决策 | 当前计划采用的默认方案 | 未通过时的处理 |
| --- | --- | --- |
| Owner 与交接 | `no-start` 准备 Status/Assignee 后单次 `issue rerun`；Requirement 派发后 Owner 为 Engineer | 回到详细设计评审唯一原生 Trigger 与 Run 回读方案 |
| Lead 部署 | 试点期 Delivery Lead 常驻固定 Server Runtime | 另审固定服务器控制 Run 转发方案；不得从个人机直接写夜间事实 |
| 同晚重约 | 首版同晚取消后不重约 | 若必须支持，新增 Reservation 代际与旧 Comment fencing 后再开发 |
| UNKNOWN | 占额度，只读恢复，不自动重发 | 不接受以自动重试换取可用性 |
| Active Run 冲突 | 首版转 blocked/待核查，不等待后续轮次 | 若允许等待，先定义最长等待和防饥饿策略 |
| Dispatcher HA | 固定服务器，stale lock 人工核查，不自动偷锁 | 不满足试点目标时先另做高可用设计，不伪造本地锁跨机能力 |
| Keeper 本地成果 | 无法证明安全即不切换 | 接受未派发，或先补足平台可验证事实 |
| 服务身份 | Nightly Dispatch 必须可区分于普通 Delivery Lead Run | 无法可靠区分时不得启用真实派发 |
| Auto-start 回读 | 优先由目标版本 API/CLI 回读；不能回读时指定人工证据 Owner | 没有关闭 Auto-start 的可核验证据，不开放预约 |
| 历史保留期 | Comment/Run/Autopilot History 满足晨间与审计恢复需要 | 保留不足时先调整恢复和审计设计，不假设历史永久可查 |
| Runtime/Agent 并发 | Daemon=3 仅是试点初值，Runtime/Agent 按实测收紧 | 任一层容量未知时不得扩大 Workspace |
| 模型预算 | 平台支持时配置夜间硬预算/告警/熔断 | 不支持硬预算时只能声明软控制并人工监控 |

计划基线不把这些待审项写成已批准事实。Design Owner 签审后，将结论和日期回填到项目跟踪记录。

---

## 3. 总体路线与依赖

```mermaid
flowchart LR
    P0[Phase 0<br/>决策与平台 PoC] --> P1[Phase 1<br/>预约/取消/停放闭环]
    P1 --> P2[Phase 2<br/>Requirement 垂直派发切片]
    P2 --> P3[Phase 3<br/>两条 Bug 路由]
    P3 --> P4[Phase 4<br/>Keeper 与单 Workspace 试点]
    P4 --> P5[Phase 5<br/>报告完善/容量扩大/运营验收]

    TF[Mock 与故障注入设施<br/>可与 P1 并行] --> P2
    TF --> P3
    AG[Agent/Provision 资产<br/>按阶段并行准备] --> P1
    AG --> P3
    AG --> P4
```

### 3.1 必须串行的依赖

1. `scheduled`、Auto-start、Rerun 和 Run 回读 PoC 未通过，不进入正式派发开发。
2. Metadata Model、Window、固定执行环境和 Workspace Lock 未完成，不开发 Book/Cancel/Dispatch 的写入主流程。
3. Book/Cancel 与 Dispatch 未共用同一把锁，不允许做真实派发。
4. Requirement 垂直切片的 Attempt、Baseline、Reconcile 未通过，不复制到 Bug 路由。
5. 三条路由和 UNKNOWN 恢复未通过，不启用 Keeper 自动切换来扩大运行复杂度。
6. 单 Workspace 连续运行未通过，不扩多 Workspace。
7. Keeper 原生行为 PoC（P0-7A）属于 Phase 0 统一 Gate，必须先于 Phase 1 完成；Keeper 自动切换的实现和启用仍留到 Phase 4，不作为首个派发闭环的并行变量。

### 3.2 可以并行的工作

- Mock Multica、测试数据构造和故障注入设施可与 Model/Lock 开发并行。
- Agent Instructions 和 Provisioning 草案可与 CLI 开发并行，实际 Trigger 创建必须等待对应 Gate。
- 晨间报告的展示和统计测试可使用 Fixture 提前开发，接入真实 Attempt 后重新验收。
- 文档和 Runbook 可提前编写，不能把“文档存在”记作“运维演练通过”。

### 3.3 环境分级与 Trigger 权限

| 环境 | 用途 | 允许的触发方式 |
| --- | --- | --- |
| Local/Mock | 单元和 CLI 集成测试 | 无真实平台写入 |
| 隔离 Workspace | 平台 PoC、三条路由、异常与容量验证 | 管理员手工 Run now；通过隔离 Gate 后才启用隔离 Schedule |
| 试点 Workspace | 真实但受控的少量预约 | 先每晚 1 单，再提升到 3 单；按 Phase 4/5 门禁开启 |
| 多 Workspace | 共享 Daemon 和扩大运行 | 仅 Phase 5 验收后逐 Workspace 开启 |

Provision Autopilot 对象不等于启用 Trigger。任何阶段都不得因为 Manifest 中存在 `schedule_note` 就声明调度已经生效。

---

## 4. P0 证据总表

P0-A 是开发前平台能力 PoC；P0-B 是实现后的验收门禁。所有 P0 未关闭前不得启用生产试点 Trigger。

| 编号 | 阶段 | 对应任务 | 必须留下的证据 | 当前状态 |
| --- | --- | --- | --- | --- |
| P0-1 | A | T0.3 | `scheduled` Category/Auto-start 回读；Status/Assignment/Metadata 不误启动研发；Lead Mention Trigger 单独验证 | `[ ]` |
| P0-2 | A | T0.4 | 三条路由在无历史 Run Issue 上经 no-start + rerun 各产生唯一正确 Run | `[ ]` |
| P0-3 | A | T0.5 | Run JSON、分页、attribution、Active 过滤；完整 Run ID Baseline 可存入并回读 Metadata | `[ ]` |
| P0-4 | A+B | T0.6、T1.3、T1.13、T2.10 | A：固定 Runtime/Daemon 身份可核实；B：book/cancel/dispatch/reconcile 四个真实写入命令在非批准环境写入前 FAIL；report 保持只读 | `[ ]` |
| P0-5 | B | T2.8 | schedule、Run now、book/cancel/dispatch/reconcile 重入互斥；取消成功后不再派发 | `[ ]` |
| P0-6 | A | T0.7 | Run only、Cron、IANA 时区、离线 skipped、下一轮重入的配置和 Run History | `[ ]` |
| P0-7 | A+B | T0.8、T4.5、T4.6 | 平台改绑行为；实现后的活跃 Run、本地成果门禁及普通/夜间模式仲裁 | `[ ]` |
| P0-8 | A | T0.9 | 服务器 Git/TFS、构建、测试和真实 PR 能力 | `[ ]` |
| P0-9 | A | T0.10 | Daemon/Runtime/Agent 三层并发和多 Daemon 叠加行为 | `[ ]` |
| P0-10 | B | T2.6、T2.8、T2.9 | 全新进程通过持久化 Baseline 恢复两种响应丢失现场，晨间可发现且不自动重发 | `[ ]` |

---

## 5. Phase 0：决策与平台 PoC

### 5.1 目标与边界

确认平台实际能力、冻结关键设计、建立隔离环境和证据模板。除可丢弃的 PoC 脚本外，不开发正式夜间业务主流程，不启用生产 Trigger。

### 5.2 入口条件

- 详细设计和本开发计划进入评审。
- Design Owner、Platform Owner、CLI Owner、QA/Evidence Owner 角色明确。
- 隔离 Workspace、测试 Agent/Runtime 和非敏感测试 Issue 可用。
- 不将生产凭证写入仓内、Metadata、Comment 或证据文件。

### 5.3 任务分解

| ID | 任务 | 交付物与验收 | 依赖 | 责任角色 |
| --- | --- | --- | --- | --- |
| T0.1 | 冻结基线与决策清单 | 记录 Multica Server/CLI/Daemon、Rondo、模型 CLI、Git/TFS 版本；形成 D1～D10 及补充决策签审表 | 设计评审 | Design Owner |
| T0.2 | 建立隔离证据环境 | 隔离 Workspace/Runtime/Daemon、测试账号权限、证据目录模板；验证 Workspace 隔离 | T0.1 | Platform Owner + QA |
| T0.3 | PoC：`scheduled` 与触发边界 | 创建并回读 `scheduled/unstarted`；关闭 Auto-start；覆盖 Status、Assignment、Metadata、`/note`、真实 Mention；对应 P0-1 | T0.2 | Platform Owner |
| T0.4 | PoC：三路由统一 Rerun | Requirement→Engineer、未准入 Bug→Wayfinder、已准入 Bug→Bug Fix；无历史 Run Issue 各验证一次，记录目标 Agent、Owner、Status、Run ID；对应 P0-2 | T0.3 | Platform Owner + CLI Owner |
| T0.5 | PoC：Run Baseline 与回读 | 验证完整分页、Full UUID、attribution、Active 过滤、空历史；验证 Baseline Metadata 容量；对应 P0-3 | T0.4 | CLI Owner + QA |
| T0.6 | PoC：固定控制面身份 | 验证固定 Server Runtime、`MULTICA_WORKSPACE_ID`、`MULTICA_DAEMON_ID`、服务身份和允许列表可回读；形成 Lead 固定绑定与 doctor 方案；对应 P0-4A | T0.2 | Platform Owner |
| T0.7 | PoC：Autopilot 调度语义 | 验证 Run only、Cron 字面值、Asia/Shanghai、Runtime 离线 skipped、失败下轮重入、暂停、Run now 和 schedule 重叠；对应 P0-6 | T0.2 | Platform Owner + QA |
| T0.8 | PoC：Keeper 原生切换边界 | 验证改绑对 queued/dispatched/running/waiting 的影响、活跃 Run 查询、本地成果可见性、模型与目录兼容；明确 P0-7A 证据和缺口 | T0.2 | Keeper Owner |
| T0.9 | PoC：服务器交付环境 | 在服务器 Runtime 完成一次现有流程的真实构建、测试、Git 和 PR，不只运行 CLI help；对应 P0-8 | T0.2 | CLI Owner + QA |
| T0.10 | PoC：并发基线 | 回读 Daemon/Runtime/Agent 并发，验证共享 Daemon 与同机多 Daemon 的叠加；对应 P0-9 | T0.2 | Platform Owner + QA |
| T0.11 | 设计回补与工作量评估 | 将 PoC 结果回写详细设计；若 rerun 或 Keeper 不成立则先改设计；补充实际负责人、排期和剩余工作估算 | T0.3～T0.10 | Design Owner + 各模块 Owner |

### 5.4 出口 Gate

- P0-A 全部有真实证据；不通过项已经形成替代设计并重新签审。
- 统一交接入口已经确定，不再同时保留 Rerun、Mention、Assignment 多套正常启动路径。
- 固定 Lead Runtime、锁目录、服务身份方案可落地。
- 隔离环境可以产生真实 PR，且平台容量边界明确。
- 未满足以上条件时，状态为 BLOCKED，不进入 Phase 1 正式开发。

---

## 6. Phase 1：预约、取消与停放闭环

### 6.1 目标

交付一个不启动研发的预约登记系统：真实 Human Comment 驱动，Lead 在固定服务器执行，Issue 可在“待调度”列查询，取消和命令重放安全。

### 6.2 入口条件

- Phase 0 Gate 通过。
- `scheduled` 配置、Auto-start 管理方式和 Lead 固定 Runtime 已确定。
- Metadata、状态机、同晚不重约和锁契约没有未决分歧。

### 6.3 任务分解

| ID | 任务 | 主要实现与交付物 | 依赖 | 责任角色 |
| --- | --- | --- | --- | --- |
| T1.1 | 建立 Nightly 模块与 Model | 新增 `workitem/nightly/model.ts`；解析 Reservation、Attempt、Route、Return Snapshot、取消字段；非法/缺失字段 fail closed | T0.11 | CLI Owner |
| T1.2 | 实现 Window 与 Policy | `window.ts`、`policy.ts`；Asia/Shanghai、跨午夜、19:30/05:30 边界、排序和 `RONDO_NIGHTLY_POLICY` 校验 | T1.1 | CLI Owner |
| T1.3 | 固定 Lead Runtime 与命令环境门禁 | 平台固定 Lead 绑定；校验 Workspace、Daemon、Rondo/CLI 版本和身份；个人机/其他 Daemon 真实写入前 FAIL；对应 P0-4B 的公共部分 | T0.6 | Platform Owner + CLI Owner |
| T1.4 | 实现 Workspace Lock | `lock.ts`；固定目录、Workspace 锁名、活跃锁 NOOP、stale UNKNOWN、finally 释放；锁不保存业务事实 | T1.3 | CLI Owner |
| T1.5 | 补充 Multica Client 只读/写入封装 | Issue 分页列表、Metadata、Comments、Run 查询、no-start Status/Assignee、写后回读；不自动重试业务写 | T1.1 | CLI Owner |
| T1.6 | Provision `scheduled` | 更新 `provisioning.json`、`required-statuses.ts`、工作流供给测试；UI 关闭 Auto-start 并回读；不声明 Trigger 已管理 | T0.3 | Agent/Config Owner |
| T1.7 | 实现 Requirement Book | 验证真实 Member Comment、完整批准固定版、批准 Comment、来源和冲突 Run；写 Reservation→回读→no-start scheduled→回读→`/note` | T1.1～T1.6 | CLI Owner |
| T1.8 | 实现 Bug Book 与确定性路由 | 无 accepted→wayfinder，有 accepted→bug_fix；保留 Decision、证据、范围和 Owner；不提供 `--route` | T1.7 | CLI Owner |
| T1.9 | 实现 Cancel 与同晚不重约 | 同锁；取消 Tombstone 先写并回读，再恢复 Status/Owner；confirmed/UNKNOWN 不恢复；同晚取消后新预约 FAIL | T1.7、T1.8 | CLI Owner |
| T1.10 | 实现 Report 骨架 | 读取 Reservation/Attempt/Issue/Run/PR/Comment；先支持 booked、cancelled、blocked、not_dispatched 等基础事实，不做虚假完成判断 | T1.5、T1.9 | CLI Owner |
| T1.11 | 更新 Agent 防误执行规则 | Delivery Lead 增加预约/取消语义；Engineer、Wayfinder、Bug Fix 在 `scheduled` 非有效交接时不得研发；审计统一 `/note` | T1.6 | Agent/Config Owner |
| T1.12 | 完成 Phase 1 测试与文档 | Model/Window/Book/Cancel/Lock 单测；写入丢失、重放、取消中断、同晚重约测试；统一 `PASS/NOOP/FAIL/UNKNOWN=0/0/2/3`、用法错误 `64`；更新 `COMMANDS.md` 草案 | T1.7～T1.11 | CLI Owner + QA |
| T1.13 | 隔离环境预约演练 | 真实 Requirement 和两类 Bug 分别预约、取消、回读；确认白天无研发 Run、待调度列可见；关闭 P0-4B 的 book/cancel 部分 | T1.12 | QA + Pilot Owner |

### 6.4 必过测试

- 19:29/19:30、05:29/05:30、跨午夜和跨月。
- 同一 Comment 在 scheduled、登记中断、已取消、已有 Attempt、blocked、后续研发阶段的重放。
- 有效 Reservation 的不同 Comment、已取消后的同晚新 Comment；旧取消 Comment 不得取消下一晚新预约。
- 取消 Tombstone 已写但 Status 未恢复时进程退出；旧 Book Comment 不得重新停放，同一 Cancel 可恢复。
- Book/Cancel 竞争时只能串行，锁外不得有写入。
- 非批准 Daemon、错误 Workspace、非服务身份在任何写入前 FAIL。
- TFS 重复同步不改 Status/Owner，不激活预约。

### 6.5 出口 Gate

- Requirement 和两类 Bug 的预约、取消、回读全部通过。
- 预约期间原批准、Decision、Owner 和证据不被修改。
- 所有预约写入均无研发 Run；真实 Lead Mention 只触发受控 Lead 工作。
- P0-4B 的 book/cancel 部分关闭；Phase 1 证据归档。
- 此阶段仍不得启用 Nightly Dispatch Schedule。

---

## 7. Phase 2：Requirement 垂直派发切片

### 7.1 目标

先用“已批准 Requirement → Engineer”打通 Attempt、额度、单次启动、Run 回读、UNKNOWN 恢复和真实 PR。Keeper 暂由人工固定绑定，避免同时引入自动切换变量。

### 7.2 入口条件

- Phase 1 Gate 通过。
- P0-2 的 Requirement 路径和 P0-3 已验证。
- 目标 Engineer Runtime 由人工固定在批准服务器，隔离环境可产生真实 PR。

### 7.3 任务分解

| ID | 任务 | 主要实现与交付物 | 依赖 | 责任角色 |
| --- | --- | --- | --- | --- |
| T2.1 | 实现全状态 Attempt 扫描与额度 | 全量分页读取所有 Issue，含 done/closed；额度/恢复集合与 scheduled 候选集合分离；confirmed、UNKNOWN、Run 后续取消均计额，deferred/FAIL 未形成 Attempt 时不计额 | T1.5、T1.9 | CLI Owner |
| T2.2 | 实现候选 Gate 与 Dry Run | Priority、requested_at、Issue Key 排序；批准版本、Owner、冲突 Run、Runtime/Daemon 复核；永久 blocked 与暂时 deferred 分流 | T2.1 | CLI Owner |
| T2.3 | 实现持久化 Attempt 与 Run Baseline | 交接前保存全部 Full Run UUID，空历史保存空数组；Baseline 与 Attempt 同次 Metadata 写入；过长或分页不完整不得启动 | T2.2 | CLI Owner |
| T2.4 | 实现 Requirement 准备与单次 Rerun | 锁内重读后 no-start 设置 `in_progress + Engineer`，回读目标，再调用一次 `issue rerun`；Attempt 后任何异常不得称为肯定未启动 | T2.3 | CLI Owner |
| T2.5 | 实现 Run Readback 与确认 | 按持久化 Baseline、目标 Agent、Issue、attribution 和数量恰好一个确认 Run；写 `run_id/confirmed_at` 并回读 | T2.4 | CLI Owner + QA |
| T2.6 | 实现 Reconcile | 与 book/cancel/dispatch 共用 Workspace Lock；全新进程读取 Baseline；零个/多个/目标不符均 UNKNOWN；只补记确认事实，不清 Attempt、不恢复预约、不再次 rerun | T2.5 | CLI Owner |
| T2.7 | 接入事件审计与晨间最小闭环 | booked、confirmed、unknown、blocked、deferred、cancelled `/note`；相同 deferred 去重；UNKNOWN 必须进入晨间报告 | T2.5、T2.6、T1.10 | CLI Owner |
| T2.8 | 实现 Dispatcher 重入与故障注入 | schedule/Run now/CLI/book/cancel/dispatch/reconcile 竞争；四个预约最多三个 Attempt；响应丢失、崩溃、锁冲突、stale lock；关闭 P0-5 | T2.4～T2.7 | QA + CLI Owner |
| T2.9 | 完成 UNKNOWN 全新进程验收 | 分别验证“Run 未创建但响应丢失”和“Run 已创建但响应丢失”；新进程只读恢复且晨间可见；关闭 P0-10 | T2.6、T2.8 | QA |
| T2.10 | 建立 Nightly Dispatch Autopilot | 复用 Delivery Lead、Run only、固定 Runtime、Thin Prompt；创建对象但先不启用 Schedule；验证 dispatch/reconcile 非批准环境 FAIL，关闭 P0-4B | T0.7、T2.6 | Agent/Config Owner + Platform Owner |
| T2.11 | Requirement 隔离 E2E | 手工 Run now 驱动一个已批准 Requirement，确认唯一 Engineer Run、真实验证和 PR；验证版本漂移不放行、取消和晨间报告 | T2.8～T2.10 | QA + Pilot Owner |
| T2.12 | 更新命令和恢复文档 | `COMMANDS.md`、Dispatcher Dry Run 输出、退出码、UNKNOWN 人工核查和锁处理 Runbook | T2.11 | CLI Owner |

### 7.4 必过测试

- 已派发 Issue 离开 `scheduled` 后仍计入当晚额度；连续四个预约只能有三个 Attempt。
- 同一预约只调用一次 rerun；Autopilot 重试、Run now 和人工 CLI 不能形成第二入口。
- no-start 准备后崩溃、rerun 前后崩溃、Run 列表分页延迟、Metadata/Run API 整体不可信。
- 回读零个、一个、多个 Run，以及目标 Agent 或 attribution 不符。
- 锁被持有时 NOOP；stale lock 不自动偷锁；异常分支 finally 释放活跃锁。
- Dry Run 不写锁、Metadata、Status、Comment，不触发 Run。
- 05:30 后没有新 Attempt，已入队/运行 Run 不被终止。

### 7.5 出口 Gate

- P0-4B、P0-5、P0-10 关闭。
- 一个 Requirement 在隔离 Workspace 完成唯一 Run 和真实 PR。
- 重复 Run、重复 PR 为零；所有 UNKNOWN 均能由新进程发现并进入晨间清单。
- 只允许隔离 Workspace 手工 Run now；未通过 Bug 和 Keeper 验收前不启用试点 Schedule。

---

## 8. Phase 3：补齐两条 Bug 路由

### 8.1 目标

复用 Phase 2 的同一 Dispatcher、Attempt、Baseline 和恢复契约，增加未准入 Bug 与已准入 Bug，不建立第二套夜间 Bug 工作流。

### 8.2 入口条件

- Phase 2 Gate 通过。
- P0-2 的 Wayfinder/Bug Fix 路径均有真实证据。
- Wayfinder Agent、Bug Fix Agent 与 Engineer 一样，已由人工固定在批准的 Server Runtime；Keeper 接管前不得回切个人 Runtime，并需回读实际 Runtime/Daemon。
- 现有 Wayfinder `apply-decision` 和 Bug Fix Gate 已在当前基线完成回归。

### 8.3 任务分解

| ID | 任务 | 主要实现与交付物 | 依赖 | 责任角色 |
| --- | --- | --- | --- | --- |
| T3.1 | 抽取 Bug 路由与授权只读 Gate | 根据 `tfs.type`、Decision、证据、范围和当前状态选择 wayfinder/bug_fix；不改变现有 Wayfinder Decision 权限 | T2.12 | CLI Owner |
| T3.2 | 实现未准入 Bug 派发 | no-start 准备 `todo + Wayfinder Agent`，单次 rerun；预约 Comment 仅作补充证据意图，不自动 accepted | T3.1 | CLI Owner |
| T3.3 | 验证 Wayfinder 后续原生交接 | accepted 后走现有 `apply-decision` 到 Bug Fix；needs_human→blocked；unsupported 不修复；后续交接不新增晚间 Attempt | T3.2 | CLI Owner + QA |
| T3.4 | 实现已准入 Bug 直接派发 | no-start 准备 `in_progress + Bug Fix Agent`，沿用有效 Decision 和证据；已有 Candidate/PR 走恢复而非重建 | T3.1 | CLI Owner |
| T3.5 | 更新 Bug 相关 Agent Instructions | `scheduled` 防误执行；Wayfinder 负责准入；Bug Fix 不越过证据和范围；夜间不复制完整 CLI 算法到 Prompt | T3.2、T3.4 | Agent/Config Owner |
| T3.6 | Bug 单元与故障测试 | 无/有 accepted、Decision 冲突、needs_human、unsupported、研发失败、已有 PR、UNKNOWN、跨午夜与队列等待 | T3.2～T3.5 | QA + CLI Owner |
| T3.7 | 两类 Bug 隔离 E2E | 未准入 Bug 真实经过 Wayfinder；已准入 Bug 直接到 Bug Fix；分别产生可审查结果，无重复 Run/PR | T3.6 | QA + Pilot Owner |
| T3.8 | 隔离 Schedule 全链路演练 | 在隔离 Workspace 配置 19:30–05:00 Cron 和 Asia/Shanghai；验证每 30 分钟、每轮一单、跨午夜、05:30 边界 | T3.7 | Platform Owner + QA |

### 8.4 出口 Gate

- 三条路由全部在隔离环境通过，路由不能由 LLM 参数任意指定。
- 未准入 Bug 没有被 Lead 或 Dispatcher 直接交给 Bug Fix。
- Wayfinder accepted 后的 Bug Fix 交接不新增晚间 Issue 额度，但正常占用 Run 并发。
- 已有有效 PR/Candidate 不重复创建；needs_human、unsupported、研发失败和 UNKNOWN 分类正确。
- 隔离 Schedule 每轮最多一个 Attempt、每晚最多三个，05:30 不启动新工作。

---

## 9. Phase 4：Keeper 与单 Workspace 试点

### 9.1 目标

在三条路由稳定后接入 Keeper 夜间协调，完成固定控制面、目标 Runtime 安全检查、共享服务器配置和单 Workspace 每晚一单试点。

### 9.2 入口条件

- Phase 3 Gate 通过。
- P0-7A 已明确平台改绑和活跃 Run 行为。
- Keeper 能获取必要的活跃 Run/本地成果事实；若不能，试点接受“无法证明即不切换”。

### 9.3 任务分解

| ID | 任务 | 主要实现与交付物 | 依赖 | 责任角色 |
| --- | --- | --- | --- | --- |
| T4.1 | 扩展 Runtime Policy | 为 Engineer、Wayfinder、Bug Fix 增加可选 `nightly_runtime_id`；Delivery Lead 不加入主备策略，由固定绑定和 doctor 保证 | T0.8、T3.8 | Keeper Owner |
| T4.2 | 接入共用 Nightly Policy | `window` 与 `keeper_control_window=[18:30,08:30)` 使用同一 Workspace 配置源；普通和 Nightly 不维护不同时间 | T4.1 | Keeper Owner + Agent/Config Owner |
| T4.3 | 实现 Keeper 互斥 | 普通/Nightly Run 在固定服务器共用 Workspace Keeper Lock；失败隔离，锁异常不自动改绑 | T4.2 | Keeper Owner |
| T4.4 | 实现模式时间仲裁 | 普通 Mode 在控制窗口内 NOOP；Nightly Mode 窗口外 NOOP；移除普通 Keeper 19:00 Trigger；按实际执行时间防延迟回切 | T4.3 | Keeper Owner + Platform Owner |
| T4.5 | 实现切换安全门禁 | 目标在线、当前绑定 NOOP、活跃/等待 Run、UNKNOWN Attempt、本地未发布成果、模型与工具兼容；无法核实即 FAIL | T4.3 | Keeper Owner |
| T4.6 | 完成模式与异常验收 | 普通/夜间并发、旧 Cron、延迟 Run、双离线、改绑响应丢失、活跃 Run 和本地成果不可见；关闭 P0-7 | T4.4、T4.5 | Keeper Owner + QA |
| T4.7 | 强化 Dispatcher 实时 Runtime 复核 | 每次候选派发前重新查 Agent→Runtime→online→Daemon 允许列表；Keeper 历史输出不能替代实时检查 | T4.5 | CLI Owner |
| T4.8 | 配置服务器与容量 | 回读并设置 Daemon=3 的试点初值、Runtime/Agent 并发、Workspace 凭证隔离、Rondo/CLI/Git/TFS 版本 | T0.9、T0.10 | Platform Owner |
| T4.9 | 完成 Doctor、发布 Runbook 与事故预演 | `rondo doctor --require nightly` 覆盖状态、Auto-start、策略、Runtime、Daemon、版本、Trigger 和冲突 Wakeup；首次真实试点前完成 Run now/在途控制 Run 暂停、Keeper 故障隔离、UNKNOWN 和软件回退预演 | T4.4～T4.8 | Platform Owner + CLI Owner |
| T4.10 | 试点发布与每晚一单 | 安装获批 Rondo；Provision 不自动开 Trigger；先将试点 Workspace 的 `max_issues_per_night` 明确设为 `1` 并由 doctor 回读，再执行 Dry Run 和手工 Run now；确认全部 P0 关闭后先启用并验证 Keeper Nightly，再开启一个试点 Workspace 的 Nightly Dispatch Schedule | T4.9、Phase 3 Gate | Platform Owner + Pilot Owner |
| T4.11 | 首晚对账与 Keeper 晨间恢复 | 08:30 后普通 Mode 安全切回；活跃 Run 保持服务器绑定；逐条核对预约、Attempt、Run、PR、UNKNOWN 和未派发 | T4.10 | Pilot Owner + QA |

### 9.4 出口 Gate

- P0-7 全部关闭；普通/Nightly Keeper 不会竞争改绑。
- 个人电脑安全关机后可执行已安全交接的工作；无法证明安全时明确未派发。
- 活跃 Run 未被迁移或强断，未发布本地成果未被假定为可跨机恢复。
- 单试点 Workspace 每晚一单完成至少一次真实闭环，晨间人工对账无遗漏。
- 试点配置回读 `max_issues_per_night=1`；两个同时有效的预约只能产生一个 Attempt，第二单明确归入 `not_dispatched`，不得因 Issue 离开 scheduled 而绕过限额。
- 暂停 Schedule/Run now、处置在途控制 Run、Keeper 故障隔离和软件回退均已预演，能够保全现场且不引入旧 Keeper 夜间回切。
- 出现重复交付、越权或异常回写时能够立即暂停所有新增控制写并保全证据。

---

## 10. Phase 5：报告完善、容量扩大与运营验收

### 10.1 目标

将试点能力完善为可运营系统：报告分类闭合、暂停回退可演练、连续运行稳定、多 Workspace 共享容量有证据。

### 10.2 任务分解

| ID | 任务 | 主要实现与交付物 | 依赖 | 责任角色 |
| --- | --- | --- | --- | --- |
| T5.1 | 完成晨间唯一主分类 | cancelled、unknown、running/queued、completed、pending_pr、needs_supplement、not_dispatched 按优先级唯一归属；Alerts 独立 | T4.11 | CLI Owner |
| T5.2 | 实现报告跨口径校验 | 汇总分类和；Attempts=confirmed+unconfirmed；按 Items 重算 Attempt；needs_supplement/pending_pr/completed 显式记录 attempt_state；无 Attempt 的人工或存量交付标记 `external_origin=manual_or_existing`；无 Attempt blocked、未派发却有 Attempt 等反例 FAIL | T5.1 | CLI Owner + QA |
| T5.3 | 完成 TFS 分组与身份冲突 | Issue 维度和 TFS 维度分别对账；同 TFS ID 多 Issue 保留全部 Items 并告警，不自动合并 | T5.2 | CLI Owner |
| T5.4 | 完善告警、暂停和回退演练 | 重复 Run/PR、越权、异常回写、非允许 Daemon、Run 查询不可信、锁异常时暂停新增派发；保留现场 | T5.1、T4.11 | Platform Owner + Pilot Owner |
| T5.5 | 提升到每晚三单并连续运行 | 将试点 Workspace 的 `max_issues_per_night` 从 `1` 改为 `3` 并回读；单 Workspace 连续 3–5 晚，每晚最多三单；记录研发失败、未派发、UNKNOWN、排队和晨间仍运行情况 | T5.2、T5.3、T5.4 | Pilot Owner + QA |
| T5.6 | 多 Workspace 容量验收 | 四个 Workspace 预约 5/3/4/2，最多 11 Attempt；验证共享 Daemon、Runtime、Agent 和同机多 Daemon 容量 | T5.5、P0-9 | Platform Owner + QA |
| T5.7 | 成本与性能观测 | 记录 Issue/Run 数、排队、Token、模型限流、CPU/内存、构建时长；明确无硬预算时只能软控制 | T5.5、T5.6 | Platform Owner |
| T5.8 | 文档与现行设计同步 | 同步 01 状态/Metadata 归属、02 夜间生命周期、07 实施状态、COMMANDS 和 Runbook；不长期维护冲突规则 | T5.5 | Design Owner + 各模块 Owner |
| T5.9 | 最终验收与运维移交 | 汇总 P0、单/多 Workspace、故障、回退和连续运行证据；明确 Owner、值班入口和后续改进 backlog | T5.6～T5.8 | Design Owner + Pilot Owner |

### 10.3 最终出口 Gate

- 连续 3–5 晚每笔预约都有结果，重复 Run/PR 为零。
- Issue 维度汇总公式和 Item 跨口径校验通过，TFS 冲突不被去重隐藏。
- 14 个预约示例最多形成 `3+3+3+2=11` 个 Attempt，其余未派发清晰可见。
- 实际并发不超过 Daemon、Runtime、Agent 任一层配置；多 Daemon 按实际进程数核算。
- 暂停、UNKNOWN 核查、版本回退和重新启用均完成演练。
- 所有 P0-A/P0-B 证据关闭，运维责任人和晨间处理流程明确。

---

## 11. 建议的开发批次与代码评审边界

以下批次用于控制评审范围，不要求机械地一批一个 PR；但不得把全部能力放入一个无法回归的大型变更：

| 批次 | 建议内容 | 合入前重点 |
| --- | --- | --- |
| B1 | Model、Window、Policy、Lock 及单测 | 无平台真实写；边界、非法配置、锁释放 |
| B2 | Multica 封装、Book/Cancel、Provision、Lead/研发 Instructions | no-start、Tombstone、同晚不重约、命令身份门禁 |
| B3 | Attempt 扫描、Dry Run、Baseline、Requirement Dispatch | 两类扫描集合、单次 rerun、锁内重读 |
| B4 | Run Readback、Reconcile、审计、最小报告 | 新进程恢复、零/一/多 Run、UNKNOWN 不重发 |
| B5 | 两条 Bug 路由与隔离 Schedule | Decision 权限、后续交接计额、既有 PR 恢复 |
| B6 | Keeper Nightly、时间仲裁、实时 Runtime 复核 | 普通模式夜间 NOOP、活跃 Run 与本地成果门禁 |
| B7 | 完整报告、Doctor、Runbook、容量和运营修复 | 汇总闭合、暂停回退、真实运行证据 |

每个批次保持现有 Requirement、Bug、PR Status Sync、Finalize 和普通 Keeper 回归通过。新夜间代码即使合入，也必须在 Trigger 未启用时保持现有行为不变。

---

## 12. 测试与证据计划

### 12.1 常规质量命令

在 `rondo/` 下执行并记录结果：

```bash
npm run build
npm test
```

新增模块采用 `node:test`、`assert/strict`、依赖注入和 Mock Multica。平台写操作通过同步 spawn 封装，业务写和启动信号不得套用瞬时读重试。

### 12.2 核心故障注入清单

| ID | 故障场景 | 必须结果 | 对应阶段 |
| --- | --- | --- | --- |
| F01 | Reservation 写成功、响应丢失 | 回读认领，不重复登记 | P1 |
| F02 | Status 写成功、响应丢失 | 回读恢复，不盲目重写 | P1 |
| F03 | Book/Cancel/Dispatch/Reconcile 在非批准 Daemon | 任何写入前 FAIL | P1/P2 |
| F04 | 取消 Tombstone 后、Status 恢复前崩溃 | Dispatcher 排除，旧 Book 不复活，Cancel 可续 | P1 |
| F05 | 同晚取消后用新 Comment 重约 | FAIL/rebook_next_night | P1 |
| F06 | 两个 Dispatcher 同时启动 | 只有一个获得锁 | P2 |
| F07 | Run now、schedule 与 Reconcile 同时触发 | 控制写串行；最多一个 Attempt 和一个新 Run，Reconcile 不重发 | P2 |
| F08 | 取消与派发并发 | 串行；取消成功后不得再派发 | P2 |
| F09 | 连续四个有效预约，前三单离开 scheduled | 第四单被晚间额度阻止 | P2 |
| F10 | Attempt 写入后、rerun 前进程退出 | 占额 UNKNOWN，禁止第二次 rerun | P2 |
| F11 | no-start 准备完成、rerun 结果不明后杀死进程 | 新进程使用持久化 Baseline，只读恢复 | P2 |
| F12 | rerun 未创建 Run、响应丢失 | UNKNOWN，不自动重发 | P2 |
| F13 | rerun 已创建 Run、响应丢失 | 回读唯一 Run 后确认，不重发 | P2 |
| F14 | Run 回读零个或多个可能 Run | UNKNOWN；重复疑似触发暂停 | P2 |
| F15 | Comment 已创建、响应丢失 | 不重复发布审计 Comment | P2 |
| F16 | 普通 Keeper 与 Nightly Mode 并发或延迟 | 控制窗口内普通 Mode 不回切个人机 | P4 |
| F17 | Keeper 改绑成功、响应丢失 | 只回读 Agent，不重复改绑 | P4 |
| F18 | 活跃 Run 或本地成果无法核实 | 不切换、不派发，晨间说明原因 | P4 |
| F19 | Run/Metadata API 整体不可信 | 本轮 UNKNOWN，停止新增写入 | P2 |
| F20 | stale lock | UNKNOWN，不自动偷锁，人工核查后清理 | P1/P2 |
| F21 | 试点 `max_issues_per_night=1`，同时存在两个有效预约 | 只产生一个 Attempt；第二单为 not_dispatched，配置回读与报告一致 | P4 |
| F22 | 暂停 Schedule 时仍有 queued/running Dispatcher 控制 Run | Run now 与人工真实派发同步冻结；在途控制 Run 被盘点和处置，未静止前不得宣称无残留写入 | P4 |
| F23 | Keeper 故障需要暂停，或普通/Nightly Keeper 并发恢复 | 两种模式及人工改绑均停止，Runtime 绑定保持，不发生自动回切 | P4 |
| F24 | confirmed 活跃 Run 仍存在时回退到无夜间 Gate 的旧 Keeper | 禁止直接回退；保持当前绑定并暂停自动改绑，直至活跃 Run 终态，或能够持续提供等效保护 | P4 |

### 12.3 隔离 E2E 矩阵

| ID | 场景 | 最低通过标准 |
| --- | --- | --- |
| E01 | 已批准 Requirement | 固定版不变时唯一 Engineer Run 和真实 PR |
| E02 | Requirement 批准后修订 | 旧批准不放行，blocked/晨间有说明 |
| E03 | 未准入 Bug | 先到 Wayfinder，不直接 Bug Fix |
| E04 | Wayfinder accepted | 沿现有交接进入 Bug Fix，不新增晚间 Attempt |
| E05 | Wayfinder needs_human/unsupported | blocked/unsupported，事实与晨间分类正确 |
| E06 | 已准入 Bug | 直接 Bug Fix，证据和范围保持 |
| E07 | 已有 Candidate/PR | 恢复原交付，不重复创建 |
| E08 | 未启动取消 | Tombstone、原 Status/Owner 和批准保持 |
| E09 | 已启动或 UNKNOWN 取消 | 不擅自恢复，不自动取消或重发 Run |
| E10 | Runtime offline/服务器不可用 | 不写新 Attempt，晨间未派发原因明确 |
| E11 | 跨午夜与 05:30 | 额度不重置，无新 Attempt，队列继续 |
| E12 | 晨间仍运行 | 归入 running_or_queued，不误报未派发 |

### 12.4 回归范围

每阶段至少回归：

- Requirement 批准与版本漂移；
- Wayfinder accepted/needs_human/unsupported；
- Bug Fix 授权与直接交付；
- PR 状态同步、Abandoned 与 Finalize；
- TFS 普通存量 Issue 重复同步；
- 普通 Keeper primary/fallback；
- CLI 输出和退出码兼容性。

---

## 13. 配置与发布实施清单

### 13.1 代码与资产清单

实施时按实际变更核对，不因下列清单要求一次性全部修改：

```text
rondo/src/commands/workitem/nightly/*
rondo/src/index.ts
rondo/src/clients/multica.ts
rondo/src/clients/required-statuses.ts
rondo/src/commands/delivery/handoff.ts
rondo/src/commands/delivery/verify-decision.ts
rondo/src/commands/runtime/reconcile.ts
rondo/src/commands/doctor/*
rondo/COMMANDS.md
rondo/test/mock-multica.cjs
rondo/test/multica-write-confirm.test.mjs
agents/delivery-lead/*
agents/keeper-agent/*
agents/engineer/instructions.md
agents/wayfinder-agent/instructions.md
agents/bug-fix-agent/instructions.md
workspace-config/provisioning.json
.claude/skills/rondo-sync/config/runtime-policy.json.example
```

### 13.2 试点配置回读项

- `scheduled/unstarted` 且 Auto-start off。
- Delivery Lead 固定 Server Runtime，普通 Lead Run 和 Nightly Dispatch 在同一 Daemon。
- `RONDO_NIGHTLY_POLICY`：时区、业务窗口、Keeper 控制窗口、允许 Daemon，以及当前发布阶段的额度；首次试点 `max_issues_per_night=1`，Phase 5 扩量门禁通过后才改为 `3`，每次均回读实际值。
- `RONDO_NIGHTLY_LOCK_DIR`：固定服务器本地、Workspace 隔离。
- Engineer/Wayfinder/Bug Fix 的 `nightly_runtime_id`。
- 普通 Keeper 19:00 Trigger 已移除；普通/夜间模式时间 Gate 已生效。
- Daemon/Runtime/Agent 并发和服务器凭证隔离。
- Nightly Dispatch 为 Run only，Cron 显式 Asia/Shanghai。
- 冲突 Issue Wakeup 未与 Nightly Dispatch 同时派发同一工作。

### 13.3 每次发布顺序

存量 Issue 不做批量状态迁移或自动预约；无 `nightly.*` Metadata 的 Issue 行为保持不变，只有真实 Human 新 Comment 才能创建夜间预约。

1. 合入获批代码，执行构建和完整回归。
2. 按现有 Rondo 发布流程形成可追踪版本，记录 Multica Server/CLI/Daemon 版本。
3. 安装到固定 Server Runtime 及必要 Runtime。
4. Provision 受管对象，但不自动启用 Trigger。
5. 回读状态、Auto-start、Runtime、Daemon、策略和凭证权限。
6. 执行 `rondo doctor --require nightly` 和 Dry Run。
7. 在隔离 Workspace 手工 Run now，核对 Attempt/Run/PR。
8. 达到对应阶段 Gate 后才创建或启用 Schedule。
9. 次晨对账并记录版本、配置、结果和未通过项。

---

## 14. 暂停、回退与恢复 Runbook

### 14.1 立即暂停条件

- 重复 Run、重复 PR 或重复交付疑似；
- 越权、跨 Workspace 写入或非允许 Daemon 执行；
- Status/Metadata/Comment 异常回写；
- Run/Metadata 查询整体不可信；
- stale lock 或锁归属异常；
- 活跃 Run 被异常迁移、打断或本地成果无法解释。

### 14.2 暂停步骤

1. 由 Incident Owner 宣布冻结新增控制写：同时暂停 Nightly Dispatch **Schedule 和 Run now**，冻结人工 CLI 的真实 book/dispatch/reconcile；只读 report、Dry Run 不受限制。若平台不能技术性禁用 Run now，必须记录等效的访问控制与操作冻结证据，不能只停 Cron。
2. 盘点已排队、已派发和运行中的 **Nightly Dispatcher 控制 Run** 及当前锁持有者；暂停 Trigger 不代表这些 Run 已停止。运行中的控制 Run 按现场等待完成，排队控制 Run 由 Incident Owner 逐个人工决定取消或保留，不得把下游研发 Run 与控制 Run 混为一类批量取消。
3. 按故障域隔离 Keeper：
   - Dispatcher/预约异常：只保留已经验证安全的 Nightly Keeper 协调，普通 Mode 的夜间 NOOP Gate 必须持续有效。
   - Keeper/Runtime 异常：同时暂停普通和 Nightly Keeper 的 Trigger、Run now 与人工改绑，保持当前 Runtime 绑定，禁止自动回切；不得继续依赖已失信的 Keeper。
4. 不批量恢复 Status，不删除 Metadata，不取消全部研发 Run。
5. 按 confirmed、queued/running、UNKNOWN、未派发分类保存现场，同时单独列出尚未结束的控制 Run，避免误判“无残留写入”。
6. 对 UNKNOWN 逐项查询 Run、分支、Commit、PR；重复疑似保留全部证据。
7. 无 Attempt 的预约需要恢复时，Human 必须先在原 Issue 创建真实取消 Comment；固定服务器使用 `rondo workitem nightly-cancel --issue <KEY|ID> --comment-id <ID>` 执行，并回读 Tombstone、Status 和 Owner。旧取消 Comment 不得用于另一晚预约。
8. 有 Attempt 的 Issue 按实际 Run/PR 处理，不通过重新预约掩盖问题；confirmed Run 是否取消由 Human 另行决定，UNKNOWN 不得自动重发。
9. 只有在没有未处置的排队/运行控制 Run、没有新增 Attempt、锁和 Keeper 状态均可信后，才能评估重新启用。恢复顺序为：Report 与 Dry Run→固定服务器受控 Reconcile 和隔离手工验证→验证 Keeper 安全 Gate→最后恢复一个 Schedule。

### 14.3 软件回退条件

- 旧 Rondo 不识别新 Metadata 时，不得继续执行夜间命令。
- 回退前必须确保没有未确认 Attempt 和未处理异常写，并盘点 confirmed 的 queued/dispatched/running/waiting Run；不能只核查 UNKNOWN。
- **存在活跃研发 Run、无法核实的本地成果，或普通/Nightly Keeper 时间 Gate 将随回退失效时，不得直接回退到旧 Keeper。** 回退期间暂停普通和 Nightly Keeper 的自动改绑及人工 Run now，保持当前 Runtime 绑定；只有能持续提供等效夜间时间 Gate、活跃 Run 和本地成果保护时，才允许保留自动协调。
- Keeper 自身发生故障时，优先停止所有自动改绑，不把“安装旧版本”视为安全措施；恢复前须验证旧版本是否包含所需 Gate，不能依据包版本号猜测。
- 回退软件不等于回退平台状态；Status、Owner、Run 和 PR 必须按现场逐项处理。
- 恢复新版本后先执行 Report、受控 Reconcile 和 Dry Run，验证 Keeper 安全 Gate 及夜间额度配置，再决定是否启用 Trigger。

---

## 15. 运营指标与晨间检查

### 15.1 每晚必须记录

| 指标 | 目的 |
| --- | --- |
| Reservation、Attempt、confirmed、UNKNOWN 数 | 核对额度和恢复闭环 |
| 新 Run 数、目标 Agent、实际 Runtime | 检查路由和固定执行环境 |
| PR 数、重复 PR 疑似 | 检查下游副作用 |
| deferred/blocked/not_dispatched 原因 | 区分环境等待、授权问题和未派发 |
| queued/running/晨间仍运行数 | 避免把排队当成未执行 |
| Daemon/Runtime/Agent 并发和排队时长 | 调整容量 |
| Token、模型限流、CPU/内存、构建时长 | 成本与性能评估 |

### 15.2 每日晨间责任

Pilot Owner 组织完成：

1. 生成目标 night 的报告；
2. 检查 `unknown` 和 `duplicate_suspected` 是否为零；
3. 逐项处理待审 PR、需要补充、执行中和未派发；
4. 对同 TFS ID 多 Issue 保留冲突，不自动合并；
5. 决定是否继续、暂停、保持一单或扩大额度；
6. 记录当夜软件版本和配置漂移。

---

## 16. 排期与估算方法

当前不虚构固定人日和上线日期。Phase 0 的 rerun、Run 回读、Keeper 本地成果检查会显著影响工作量，应在 T0.11 后回填：

| 阶段 | 计划负责人 | 计划开始 | 计划完成 | 实际完成 | 状态 |
| --- | --- | --- | --- | --- | --- |
| Phase 0 | 待指定 | 待 PoC 启动会确定 | 待评估 | — | 未开始 |
| Phase 1 | 待指定 | Phase 0 后评估 | 待评估 | — | 未开始 |
| Phase 2 | 待指定 | Phase 1 后评估 | 待评估 | — | 未开始 |
| Phase 3 | 待指定 | Phase 2 后评估 | 待评估 | — | 未开始 |
| Phase 4 | 待指定 | Phase 3 后评估 | 待评估 | — | 未开始 |
| Phase 5 | 待指定 | Phase 4 后评估 | 待评估 | — | 未开始 |

估算时分别列出开发、平台配置、测试和等待真实夜间窗口的时间；观察一晚或连续 3–5 晚属于验收周期，不能压缩成“代码完成即上线”。

---

## 17. 需求—设计—开发—验收追踪

| 能力 | 详细设计章节 | 主要任务 | 核心验收 |
| --- | --- | --- | --- |
| 原 Issue 预约与 Lead 确认 | §5～§7 | T0.3、T1.6～T1.8、T1.11、T1.13 | 真实 Comment、待调度列、白天无研发 Run |
| 取消与重放 | §7.4 | T1.9、T1.12 | Tombstone、恢复、同晚不重约、取消与派发互斥 |
| Requirement 派发 | §7～§9 | T2.1～T2.12 | 批准固定版、唯一 Engineer Run、真实 PR |
| 未准入 Bug | §5、§9 | T3.1～T3.3、T3.7 | Wayfinder 准入，needs_human 不修复 |
| 已准入 Bug | §5、§9 | T3.4～T3.7 | 直接 Bug Fix，Decision/证据/范围不丢失 |
| 每轮一单、每晚三单 | §4、§8 | T2.1、T2.8、T3.8、T5.6 | 全状态计额、跨午夜、14 预约示例 |
| 单次交接与 UNKNOWN | §8、§9 | T2.3～T2.9 | 持久化 Baseline、新进程恢复、禁止重发 |
| 固定控制面与互斥 | §3、§7 | T1.3、T1.4、T2.8 | 同锁、非批准环境写入前 FAIL |
| Keeper 夜间服务器 | §10、§11 | T0.8、T4.1～T4.11 | 模式仲裁、活跃 Run、本地成果、安全回切 |
| 共享 Daemon 容量 | §12 | T0.10、T4.8、T5.6 | 三层并发、多 Daemon、容量不超配 |
| 晨间报告与告警 | §13 | T2.7、T5.1～T5.4 | 唯一分类、跨口径校验、TFS 冲突可见 |
| 发布、暂停与回退 | §17、§18 | T4.9～T4.11、T5.4、T5.9 | Trigger 可停、现场保留、版本可回退 |

---

## 18. 当前阻塞与下一步

### 18.1 当前阻塞

- 详细设计和关键决策尚未签审。
- P0-A 尚无目标安装版本的真实证据。
- `scheduled`、夜间 Metadata、五个 CLI 命令、Nightly Dispatch 和 Keeper Nightly 尚未实现。
- 固定 Lead Runtime、锁目录、允许 Daemon 和服务身份尚未配置。
- 隔离 E2E、UNKNOWN 故障注入、共享容量和晨间对账均未验收。

### 18.2 建议立即执行的动作

1. Design Owner 评审详细设计及第 2 节决策，先确认 Rerun、Owner、Lead 常驻和同晚不重约。
2. Platform Owner 建立隔离 Workspace，执行 T0.1/T0.2。
3. 优先完成 T0.3～T0.7，因为它们决定预约状态、统一交接和 Dispatcher 是否成立。
4. Keeper Owner 在 Phase 0 内并行执行 T0.8，但不改生产 Runtime；Phase 0 总 Gate 未通过前仍不得进入 Phase 1。
5. CLI/QA Owner 执行 T0.9/T0.10，并准备证据模板和后续 Mock 方案。
6. 完成 T0.11 后再确定正式开发排期和人员，不提前承诺生产上线日期。

---

## 19. 阶段签审记录模板

每个阶段结束时复制下表填写，不用“基本通过”替代具体证据：

```text
阶段：
版本与配置：
证据目录：
计划任务完成数 / 总数：
P0 关闭项：
测试命令与结果：
真实 Issue / Run / PR：
重复 Run / PR：
UNKNOWN 数量及处置：
未通过项与限制：
是否允许进入下一阶段：
Design Owner：
Platform Owner：
QA/Evidence Owner：
Pilot Owner：
签审日期：
```

阶段签审只允许三种结论：

- **PASS**：满足全部出口 Gate，可进入下一阶段；
- **HOLD**：没有危险副作用，但证据不足，保持当前 Trigger 范围；
- **BLOCKED/ROLLBACK**：存在重复、越权、异常回写或无法解释的现场，立即暂停新增派发并按 Runbook 处理。
