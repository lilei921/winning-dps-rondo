**用户**

docs\Rondo-晚间自动化执行详细设计.md
从第一性原理出发，遵循 KISS、YAGNI 原则进行深度 Review：
1.Agent 聚焦专业职责与语义决策，Skill 聚焦可复用的场景化执行方法，Rondo CLI 聚焦确定性校验、执行及事实管理；
2.Agent Instructions 和 SKILL.md 应面向当前执行场景，只描述有效职责、方法、交付要求和必要边界，不解释历史演进或已退役机制；
3.检查是否存在职责错位、重复约束、过度设计或不必要的执行限制，专业聚焦，不过度扩散，并给出最小充分的优化方案。

---

**助手**

我先核对仓库里的设计文档和现行实现，再沿着晚间任务从准入到交付的路径做 Review，重点看谁做决策、谁执行、谁记录事实。

---

**助手**

我核对了 `dev` 上的详细设计、开发计划和现有 CLI。已经确认一处关键缺口，Wayfinder 把准入结论写在 `/note`，设计却要求 CLI 直接判断 `accepted` 是否有效。接下来我会继续核对交接、取消和异常恢复，区分设计本身的问题与需要现场验证的平台能力。

---

**助手**

# Rondo 晚间自动化执行详细设计 Review

本次基于 GitHub `dev` 分支最新提交 [`df3c031`](https://github.com/lilei921/winning-dps-rondo/commit/df3c03151eeb9f04f20b4dc87a33de0c0ccc92d5)，对照详细设计、上游方案、开发计划、现有 Agent Instructions、Skill、Rondo CLI 实现及 Workspace 配置进行了交叉审查。

- [晚间自动化执行详细设计](https://github.com/lilei921/winning-dps-rondo/blob/dev/docs/Rondo-晚间自动化执行详细设计.md)
- [晚间自动化执行开发计划](https://github.com/lilei921/winning-dps-rondo/blob/dev/docs/Rondo-晚间自动化执行开发计划.md)
- [晚间自动化执行方案](https://github.com/lilei921/winning-dps-rondo/blob/dev/docs/Rondo-晚间自动化执行方案.md)

本次为设计与源码静态 Review，未进行 Multica 现场 PoC，未修改仓库。

---

# 一、总体评价

**核心方向正确，但详细设计存在明显的过度设计倾向，同时有几处关键执行逻辑尚未闭合。建议调整后再进入研发。**

当前方案比较好地考虑了无人值守场景下的安全性、幂等性、异常恢复和人工决策边界。但为了应对各种异常情况，逐渐扩大了夜间调度自身的职责。

从第一性原理出发，我认为需要重新明确一个问题。

> 晚间自动化执行，究竟给现有 AI Workflow 增加了什么能力？

实际上只有三个方面。

1. **延迟执行**。将原本立即执行的研发交接，延迟到指定时间。
2. **资源协调**。确保研发任务在合适的服务器 Runtime 上执行，并控制执行规模。
3. **结果反馈**。让用户知道预约的工作是否执行、执行结果如何、哪些需要人工处理。

现有的需求分析、方案批准、Bug 准入、研发、验证、PR 交付、Finalize，原则上都不应因晚间执行而重新设计。

| 评审维度 | 评价 | 主要问题 |
|---|---|---|
| 整体架构 | 良好 | 优先复用 Multica 和现有 Agent |
| Agent 职责 | 基本合理 | 部分确定性规则下沉不彻底 |
| Skill 职责 | 合理 | 暂无新增独立 Skill 的必要 |
| Rondo CLI | 需要调整 | 部分专业判断被当作确定性校验 |
| Metadata | 需要重点调整 | 数据重复、容量及恢复问题 |
| 交接机制 | 需要重点调整 | 为统一启动入口改变了现有协作语义 |
| Keeper | 需要简化 | 双模式、双 Autopilot 和时间仲裁偏复杂 |
| 异常恢复 | 存在缺口 | 部分 UNKNOWN 无法真正恢复 |
| 晨间报告 | 过度设计 | 引入了过多分类与统计校验 |
| 实施计划 | 偏重 | 平台验证、研发和运营验收耦合过多 |

---

# 二、P0 问题：研发前应解决

## P0-1　Bug 准入判断存在职责错位

**涉及章节：§5.3、§7.3、§8.3、§15.2**

当前设计要求 Rondo 根据 Bug 是否具有有效的 `accepted Decision`，决定交给 Wayfinder 还是 Bug Fix Agent。

但是，对照当前实现：

- [Wayfinder Instructions](https://github.com/lilei921/winning-dps-rondo/blob/dev/agents/wayfinder-agent/instructions.md#L22-L46) 负责理解证据、作出准入判断，并通过 `/note` 保存 Decision。
- [handoff.ts](https://github.com/lilei921/winning-dps-rondo/blob/dev/rondo/src/commands/delivery/handoff.ts#L121-L230) 负责执行 Wayfinder 已经作出的决定。
- [COMMANDS.md](https://github.com/lilei921/winning-dps-rondo/blob/dev/rondo/COMMANDS.md#L170-L179) 明确规定 CLI 不解析 `/note` 和 Evidence，不重新判断准入结论。

也就是说，**当前并不存在一个可以直接供 CLI 判断 Decision 语义是否有效的结构化事实。**

如果为了支持夜间派发，让 CLI 解析 Comment、判断证据是否充分、评估准入结论是否仍然适用，就破坏了现有职责边界。

### 建议

优先依据已有的确定性交接事实识别当前阶段。

| 当前现场 | 夜间处理 |
|---|---|
| 已批准 Requirement | Engineer |
| Bug 处于 Wayfinder 准入阶段 | Wayfinder |
| Bug 已完成可核实的 Bug Fix 交接，且满足继续条件 | Bug Fix Agent |
| 交接事实缺失、相互冲突或需要重新判断 | 交 Wayfinder 复核或提示人工处理 |

Owner 可以作为判断依据之一，但不能单凭 Owner 推断已经批准或准入。

**Rondo 判断当前处于哪个已确认的执行阶段，Wayfinder 判断业务上是否允许准入。**

不建议为了晚间调度额外建设一套 Decision 解析机制。

---

## P0-2　为了统一交接入口，改变既有 Ownership

**涉及章节：D5、D6、§5.3、§9.1**

当前设计希望三条路径统一使用：

```bash
multica issue update ... --no-start
multica issue rerun <issue-id>
```

这就要求 Requirement 派发时，将 Owner 从 Delivery Squad 改成 Engineer。

但当前工程的设计原则是：

- Assignment 表达长期责任归属。
- `@mention` 表达当前专业工作的协作。
- Delivery Lead 负责 Squad 内部协调。

参见 [主设计文档](https://github.com/lilei921/winning-dps-rondo/blob/dev/01-multica-openspec-design-guideline.md#L1190)。

另外，现有 [requirement-guard.ts](https://github.com/lilei921/winning-dps-rondo/blob/dev/rondo/src/commands/analysis/requirement-guard.ts#L40-L61) 校验 Engineer 的实际 Run 身份，并未要求 Issue Owner 必须是 Engineer。

因此，改变 Owner 并非现有研发授权的必要条件。

### 我的判断

当前方案为了减少 CLI 交接实现的差异，改变了更上层的团队协作语义，得不偿失。

这还会影响后续的：

- Human 在原 Issue 中继续反馈。
- PR 被拒绝后的返工协调。
- 需求重新分析和方案修订。
- Delivery Lead 对工作进展的协调。

### 建议

**统一交接契约，保留不同的原生交接方式。**

| 场景 | 建议交接方式 |
|---|---|
| 已批准 Requirement | 优先原生 Mention Engineer，保留 Squad Owner |
| 待重新准入 Bug | 恢复 Wayfinder 的原生执行入口 |
| 已准入 Bug | 恢复 Bug Fix Agent 的原生执行入口 |

Rondo 统一负责以下约束。

- 单次启动。
- 目标身份核实。
- Run 回读。
- 不确定结果不自动重发。

优先 PoC 验证 Multica 是否支持可追溯的真实 Mention。若目标版本无法支持，再单独评审 Owner 变更的合理性。

不建议现阶段直接签审 D5、D6。

---

## P0-3　UNKNOWN 有保护机制，却缺少完整退出机制

**涉及章节：§6.4、§7.6、§8.4、§14、§17.3**

当前设计有一个实际可能发生的场景。

```mermaid
flowchart TD
    A["写入 Dispatch Attempt"] --> B["进程异常退出"]
    B --> C["尚未调用 rerun"]
    C --> D["Reconcile 没有查到 Run"]
    D --> E["保留 UNKNOWN"]
    E --> F["禁止取消、重约和重新派发"]
```

按照当前规则：

- Attempt 已存在，无法取消。
- 没有 Run，无法补记确认结果。
- UNKNOWN 不允许覆盖。
- 下一晚不能重新预约。
- Reconcile 不允许清除 Attempt。

即使人工已经确认没有发生实际交接，系统仍然没有明确的受控恢复入口。

这也是此前无人值守工作流中容易出现的规则僵局。

### 建议

保留 UNKNOWN 不自动重发的原则，同时补充人工授权的恢复出口。

| 核查结果 | 处理 |
|---|---|
| 已确认存在唯一目标 Run | 补记确认事实 |
| 已明确确认未发生交接 | 经 Human 授权终止本次 Attempt，允许后续重新预约 |
| 存在多个可能 Run | 保留现场，人工核查 |
| 仍无法确认 | 继续保持 UNKNOWN |

建议直接扩展 `nightly-reconcile`，无需增加新的独立命令。

已经占用的当晚额度可以保留，不必退还。

**禁止自动重试是必要边界，永久禁止恢复则是不必要的执行限制。**

---

## P0-4　Run Baseline 全量持久化存在明显容量风险

**涉及章节：§6.3、§9.2**

当前要求将 Issue 历史全部 Run UUID 保存到 `nightly.dispatch`。

结合之前实际遇到的 Multica Metadata 8KB 限制，这个设计值得重点调整。

我按照设计稿中的 JSON 结构进行了序列化估算。

| 历史 Run 数 | `nightly.dispatch` 约占空间 |
|---:|---:|
| 0 | 647 B |
| 30 | 1.83 KB |
| 50 | 2.63 KB |
| 100 | 4.63 KB |
| 150 | 6.64 KB |
| 200 | 8.64 KB |

以上还没有计算：

- `analysis.source`
- `analysis.human_approval`
- `dev.publication`
- `pr`
- Bug 相关事实
- `nightly.reservation`
- 其他已有 Metadata

实际容量取决于现场版本及服务端计量方式。

更严重的问题是，**即使交接成功，持久化的全量 Baseline 仍可能挤占后续 PR 交付所需的 Metadata 空间。**

### 建议

按以下顺序验证并选择方案。

1. 优先使用平台原生启动返回的 Run ID，以及可供故障恢复的关联标识。
2. 平台无法提供可靠关联时，再考虑仅保存可用于唯一认领的最小基线。
3. 确实必须保存完整基线时，只在交接未确认期间保留。
4. Run 确认后立即压缩 Dispatch 事实，释放后续交付空间。

不能在未验证排序和分页语义前，简单替换成最后一个 Run ID 或时间戳。

另外，完整基线只能证明某个 Run 是新增的。如果同时发生人工 Rerun 或其他 Trigger，还需要可靠的来源关联，不能仅凭新增数量认领。

---

## P0-5　取消预约可能覆盖已经发生的人工操作

**涉及章节：§7.4、§6.4**

当前设计明确规定，取消时如果 Owner 发生漂移，则使用 `assignNoStart` 恢复原 Owner。

假设发生以下过程。

| 时间 | 操作 |
|---|---|
| 17:00 | 预约，原 Owner 为 Delivery Squad |
| 18:00 | Human 因紧急情况将 Issue 转交其他成员 |
| 18:10 | Human 取消晚间预约 |
| 18:11 | CLI 将 Owner 强制恢复为 Delivery Squad |

最后一步覆盖了 Human 最新作出的决定。

而且预约期间本来就不改变 Owner，取消命令没有理由主动恢复一个自己未修改的字段。

现有本地 Workspace Lock 也无法约束 Human 直接通过 Multica UI 修改 Issue。

### 建议

采用最小恢复原则。

- 取消只撤销预约产生的变化。
- Owner 没有被预约操作改变，就不主动恢复 Owner。
- 当前仍为 `scheduled` 且其他必要事实一致，恢复原 Status。
- 当前已进入新的业务阶段，保留最新状态，撤销预约并提示存在变化。
- 存在冲突或未确认写入时，停止自动恢复。

同样，Dispatcher 也不应因发现外部状态变化，就直接把 Issue 改成 `blocked`。

**调度系统只管理自己产生的状态变化。**

---

## P0-6　预约没有完整复用现有研发授权条件

**涉及章节：§7.3、§8.3、§15.2**

这里存在两类问题。

### 第一，设计稿对现有代码的理解有偏差

§15.2 提出：

> 从 verify-decision.ts 提取不含“必须已有活跃 Engineer Run”的纯批准复核。

但现有 [verify-decision.ts](https://github.com/lilei921/winning-dps-rondo/blob/dev/rondo/src/commands/delivery/verify-decision.ts#L25-L72) 已经是纯批准事实校验，不依赖活跃 Engineer Run。

真正包含执行者校验的是 `requirement-guard.ts`。

因此不需要按设计稿重新拆一次 `verify-decision.ts`。

### 第二，预约校验有遗漏

对照现有 `approvedIdentity` 与 `assertBugStart`，夜间预约还需要考虑：

- `analysis.gate.result`
- `delivery.tfs_written`
- 已有 PR 的实际状态
- 当前是否属于明确授权的返工
- Bug 已固定范围和交付冲突
- 当前预约操作自身的 Delivery Lead Run

尤其是最后一点，预约由 Lead 在原 Issue 的 Mention Run 中执行，如果简单检查“是否存在 Active Run”，可能将当前预约操作自身识别为冲突。

### 建议

将现有校验按职责拆成两层，复用同一份业务规则。

| 校验层 | 校验内容 | 使用场景 |
|---|---|---|
| 业务授权 | 来源、固定版本、批准、交付阶段、冲突事实 | 预约、派发、研发 |
| 执行授权 | 当前 Agent、Task、Run、Workspace、运行状态 | 实际研发执行 |

夜间预约、派发增加自身的时间和调度校验即可。

**避免夜间调度再维护一套需求和 Bug 开工规则。**

---

# 三、P1 问题：建议重点简化

## P1-1　Keeper 不需要两套 Autopilot

**涉及章节：§10、§11.3**

当前设计新增：

- 普通 Keeper Mode。
- Nightly Keeper Mode。
- 独立 Keeper Nightly Autopilot。
- 两套 Trigger。
- 两种模式的时间仲裁。
- 两种模式的互斥处理。
- 两套 Prompt。

我的建议是保留现有 Keeper，一个命令、一个 Autopilot。

现有 [Keeper Instructions](https://github.com/lilei921/winning-dps-rondo/blob/dev/agents/keeper-agent/instructions.md) 已经非常简洁。

```bash
rondo runtime reconcile
```

这个入口完全可以保持不变。

Rondo CLI 根据当前实际时间和 Runtime Policy 计算目标 Runtime。

```mermaid
flowchart TD
    A["Keeper 执行 runtime reconcile"] --> B{"处于夜间策略窗口？"}
    B -->|是| C["选择夜间服务器 Runtime"]
    B -->|否| D["按 primary / fallback 选择"]
    C --> E{"目标绑定是否变化？"}
    D --> E
    E -->|否| F["NOOP"]
    E -->|是| G{"是否满足安全切换条件？"}
    G -->|是| H["改绑并回读"]
    G -->|否| I["保留当前绑定并报告"]
```

这样可以自然解决普通 Keeper 延迟执行导致夜间回切的问题。无论哪个时间触发，都按实际执行时间选择当前有效策略。

### 可直接删除或合并的设计

- 独立 Keeper Nightly Autopilot。
- `nightly-autopilot-prompt.md`。
- 普通 Mode 与 Nightly Mode 的互相拒绝规则。
- 两种模式的竞争仲裁。
- 仅为了区分模式而维护的重复日程。

保留安全切换检查和必要的 CLI 互斥。

---

## P1-2　Keeper 的本地成果校验需要重新界定

当前要求：

> 个人电脑已关机且无法核实本地成果时，不允许切换。

这条规则具有合理的安全考虑，但如果不限定范围，可能直接抵消晚间自动化执行的价值。

例如，一个需求已经完成方案批准，尚未开始任何代码研发，个人电脑已经关机，服务器可以从 Git 和 Multica 获取全部所需事实。

此时还要求证明个人电脑不存在任何未发布的本地成果，意义有限。

建议区分以下场景。

| 场景 | 建议 |
|---|---|
| 全新研发，尚未开工 | 确认授权和远端输入完整后允许执行 |
| 已有完整远端 Candidate | 核实可恢复性后允许继续 |
| 已有未提交的本地研发成果 | 不自动切换接续 |
| 存在活跃 Run | 不迁移、不打断 |
| 已经开工但无法确认成果位置 | 暂缓，人工核实 |

还要区分 Agent 全局 Runtime 改绑与单个 Issue 是否可以跨机接续。前者需要考虑该 Agent 其他在途工作，后者只需要检查本次工作的依赖。

Keeper 不适合逐个理解 Issue 的工程成果是否完整。

---

## P1-3　每轮一单目前只有互斥，没有真正的轮次约束

**涉及章节：§4.2、§7.5、§8.1**

目前设计把每轮定义为一次 Dispatcher 临界区。

这意味着：

| 时间 | 动作 | 结果 |
|---|---|---|
| 19:30:00 | Schedule | 派发 A |
| 19:30:20 | Run now | 派发 B |
| 19:30:40 | 重复触发 | 派发 C |

三个操作完全可以依次获得锁。

最终没有并发冲突，也没有超过每晚三单，但在一分钟内已经派发三单。

如果业务目标是每 30 分钟最多释放一单，单纯的互斥锁无法满足要求。

### 建议

明确采用哪一种口径。

- 每次调度调用最多一单。
- 每个自然半小时窗口最多一单。

结合上游方案的分批执行目的，我建议采用第二种。

通过已有 Attempt 的 `claimed_at` 判断当前时间段是否已经放行，无需额外建立轮次数据库。

---

## P1-4　同晚取消后禁止重约，限制过重

**涉及章节：§6.4、§7.3、§20**

当前设计使用：

```text
reservation_id = workspace_id + issue_id + night
```

因此同一 Issue 同一晚只有一个预约标识，取消后不允许重新预约。

但实际业务中可能出现：

- 下午预约后发现需要补充说明。
- 取消预约并重新调整方案。
- 重新获得批准。
- 仍然希望今晚执行。

当前设计将强制用户等待下一晚。

### 建议

直接使用已经存在的真实预约 Comment ID 作为预约身份。

```text
reservation_id = request_comment_id
```

保留 Workspace 和 Issue 的归属校验。

- 同一 Comment 重放保持幂等。
- 新 Comment 表达新的预约意图。
- 旧取消操作绑定原预约身份，不能取消新预约。
- 已产生 Attempt 的 Issue 当晚仍禁止重复派发。

不需要额外生成 UUID，也不需要引入通用的预约版本管理机制。

---

## P1-5　全 Workspace 扫描成本及跨晚覆盖问题

**涉及章节：§6.4、§8.1**

当前每 30 分钟全量分页扫描所有 Issue，包括 `done/closed`。

假设一个 Workspace 有 5,000 个 Issue，每晚执行 20 轮，则需要遍历约 10 万条 Issue 记录，且扫描期间一直持有 Workspace Lock。

这还会影响预约、取消和恢复命令。

但当前方案提出全量扫描，是为了避免漏掉已经离开 `scheduled` 的 Attempt，这个出发点是正确的。

现有 [reconcile-workitem.ts](https://github.com/lilei921/winning-dps-rondo/blob/dev/rondo/src/commands/tfs/reconcile-workitem.ts#L486-L507) 已经使用 Multica 原生 Metadata 条件查询。

### 建议

PoC 优先验证能否按夜间日期精确筛选 Metadata。

例如使用独立可查询的 `nightly.night` 字段，通过原生过滤查询当晚相关 Issue，再在结果内完成候选与额度统计。

只有在平台无法可靠完成过滤时，才采用全量扫描。

另一个问题是，当前允许新一晚 Reservation 覆盖旧事实，但没有充分定义旧 Dispatch 的清理、历史查询和当晚额度保留规则。

必须保证：

- 当前窗口结束前，有效 Attempt 不因未来预约而被覆盖。
- UNKNOWN 未处置前不允许覆盖。
- 新预约不能继承上一晚的 Attempt。
- 只有已经完成必要对账的历史事实才允许被替换。

---

## P1-6　晨间报告存在过度设计

**涉及章节：§13**

当前设计包含：

- 七种互斥主分类。
- 多种 Alerts。
- Attempt 状态。
- 外部来源分类。
- Issue 维度统计。
- TFS 维度去重。
- 汇总公式。
- Item 级跨字段校验。

这些对后续运营分析有价值，但首版不必一次实现完整的统计系统。

用户第二天真正关心的是以下内容。

| Issue | 昨晚是否派发 | 当前结果 | 下一步 |
|---|---|---|---|
| DF-101 | 已派发 | PR 已提交 | 人工 Review |
| DF-102 | 已派发 | 研发中 | 等待完成 |
| DF-103 | 已派发 | 缺少验证环境 | 补充环境 |
| DF-104 | 未派发 | 额度已满 | 决定是否重约 |
| DF-105 | 结果不明 | 启动请求超时 | 核查 Run |

建议首版直接展示三个维度。

- 预约和派发事实。
- 当前原生 Issue、Run、PR 事实。
- 需要人工处理的事项。

尤其是 Wayfinder 成功准入后启动 Bug Fix Run，原始 Wayfinder Run 已经结束，此时不能简单根据首个 Run 的终态归类为研发失败。应结合整个 Issue 的后续事实判断。

保留关键数量对账，复杂统计和历史运营分析按需增加。

---

# 四、Agent、Skill、Rondo CLI 职责重新划分

这是我认为本次设计最应该坚持的架构原则。

## 4.1 Agent

| Agent | 应承担的职责 | 不应承担的职责 |
|---|---|---|
| Delivery Lead | 理解预约、取消、批准、修订等 Human 意图，反馈处理结果 | 排序、计额、锁、Metadata 拼装 |
| Wayfinder | 业务准入判断、证据复用及增量重评 | 夜间调度策略 |
| Engineer | 已批准 Change 的研发与交付 | 判断预约生命周期及调度额度 |
| Bug Fix Agent | 缺陷诊断、修复、验证与交付 | 判断预约有效性及 Runtime 切换 |
| Keeper | 执行 Runtime 协调，报告异常 | Issue 业务判断、研发成果语义评估 |

原则上不新增 Agent。

## 4.2 Skill

**本次不建议新增 `nightly-execution` 或 `nightly-dispatch` Skill。**

原因很简单，当前新增工作主要是确定性操作。

- 预约登记。
- 取消。
- 预约复核。
- 调度。
- Run 回读。
- Runtime 协调。
- 结果汇总。

这些工作可以直接由 Rondo CLI 完成。

现有 Skill 继续承担专业执行方法。

| Skill | 职责 |
|---|---|
| `native-workspace` | 准备本地工作树、核实工程基线、复用 Checkout |
| `pull-request` | PR 准备、提交及受控恢复 |
| `workitem-finalize` | 交付收口 |
| 其他专业 Skill | 保持现有职责 |

无需在这些 Skill 中增加夜间执行章节。

如果后续发现人工异常恢复形成了多个稳定、可复用、需要语义判断的操作步骤，再考虑独立 Skill。

## 4.3 Rondo CLI

保留设计稿中的五个命令，现阶段没有必要为了减少命令数量而强行合并。

| 命令 | 职责 |
|---|---|
| `nightly-book` | 验证并登记预约 |
| `nightly-cancel` | 撤销预约及必要恢复 |
| `nightly-dispatch` | 筛选、复核、计额、交接 |
| `nightly-reconcile` | 未确认交接的核查与受控恢复 |
| `nightly-report` | 只读汇总预约及交付事实 |

Keeper 继续使用现有命令。

```bash
rondo runtime reconcile
```

建议内部模块根据实际实现自然拆分，不在设计阶段预先固定十几个源文件。

---

# 五、Agent Instructions 应如何修改

当前详细设计还没有实际修改 Instructions 和 SKILL.md。以下是我建议的最小调整内容。

## 5.1 Delivery Lead

在现有 Working Principles 增加以下内容即可。

> - Human 明确要求预约或取消晚间执行时，确认执行意图及适用授权，使用 `rondo workitem nightly-book` 或 `nightly-cancel` 登记并反馈结果。预约期间不提前交接研发。
> - Human 同时表达批准与晚间执行意图时，先登记批准，再登记预约。
> - 执行 Nightly Dispatch 时，调用一次 `rondo workitem nightly-dispatch`，根据结果报告派发情况及需要人工处理的事项。

不需要写入：

- 时间窗口。
- 每晚额度。
- Priority 排序。
- Metadata Schema。
- Run Baseline。
- Runtime 白名单。
- 锁与恢复算法。

另外，现有 Lead Instructions 中立即 `@mention` 交接的规则，需要明确适用于即时执行场景，避免与预约分支冲突。

## 5.2 Nightly Dispatch Prompt

建议直接写成：

> 执行一次 `rondo workitem nightly-dispatch`，简洁报告派发结果及需要人工处理的异常。

现有设计 §11.1 要求具体 CLI 不进入 Prompt，这个限制没有必要。

对于完全确定的单命令 Autopilot，直接给出命令更加清晰，也与当前 Keeper 的设计一致。

命令入口在 Prompt 或 Instructions 中保留一个权威位置即可。

## 5.3 Keeper

保持现有 Instructions 不变。

```markdown
# Keeper

负责当前 Workspace 的 Runtime 自动协调。

直接执行 `rondo runtime reconcile`，仅在执行异常且需要进一步核实时进行必要诊断。

简洁报告 Runtime 切换结果及需要人工处理的异常。
```

无需解释普通模式、夜间模式以及历史切换机制。

## 5.4 Engineer、Wayfinder、Bug Fix Agent

只增加一条必要的执行边界。

> 当前 Issue 处于 `scheduled` 时，保留已有成果，等待调度，不推进专业执行。

无需让研发 Agent 判断自己是否属于有效夜间交接 Run。

因为按照设计，启动前已经由 Rondo 恢复到对应业务状态。若仍处于 `scheduled`，就不应执行。

同时，确定性写入保护仍由 CLI 负责，不能只依赖 Instructions。

---

# 六、Metadata 最小充分设计

建议仍然保留 `nightly.reservation`、`nightly.dispatch` 两类事实，不建设额外数据库。

## 6.1 Reservation

```json
{
  "night": "2026-12-30",
  "request_comment_id": "<comment-id>",
  "requested_at": "<timestamp>",
  "route": "engineer",
  "approval_ref": "<approval-comment-id>",
  "original_status": "in_progress",
  "original_assignee_id": "<owner-id>",
  "original_assignee_type": "squad"
}
```

取消时补充必要的取消引用。

```json
{
  "cancel_comment_id": "<comment-id>",
  "cancelled_at": "<timestamp>"
}
```

建议删除或精简：

| 字段 | 处理建议 |
|---|---|
| `reservation_id` | 直接复用预约 Comment ID |
| `requested_by` | 可从预约 Comment 回读，按审计需要决定是否缓存 |
| `approved_source` | 有条件地复用现有审批引用，避免第三份完整 Source |
| `return_snapshot` | 只保留必要的恢复和漂移检测事实 |

其中 `approved_source` 不能简单删除后只检查当前审批是否有效。

必须仍能证明预约绑定的是原批准决定。可以复用现有批准评论身份和 Source 一致性校验，在确保批准记录不可被同一引用改写的前提下精简。

## 6.2 Dispatch

```json
{
  "night": "2026-12-30",
  "request_comment_id": "<comment-id>",
  "claimed_at": "<timestamp>",
  "target_agent_id": "<agent-id>",
  "target_runtime_id": "<runtime-id>",
  "run_id": "<confirmed-run-id>"
}
```

交接未确认期间，额外保留必要的恢复依据。

确认后，删除不再需要的临时恢复数据。

`attempt_id`、`prepared_assignee_id` 等可从已有预约和目标信息确定的字段，按实际恢复需求决定是否保留。

核心原则是：

> Metadata 只保存当前执行及故障恢复必须依赖、又无法从其他权威事实可靠获得的信息。

---

# 七、其他需要修正的设计不一致

以下问题不一定需要单独改造架构，但应在研发前统一。

| 位置 | 问题 | 建议 |
|---|---|---|
| §4.1 | 05:30 同时描述为包含停止点和窗口外 | 统一为左闭右开 |
| §7.3 | 排除状态中未明确包含 `cancelled` | 按允许预约的业务阶段校验 |
| §7.4 | Owner 漂移后强制恢复 | 保留外部最新决定 |
| §7.5 | 服务身份无法证明时存在替代判断 | 必须可靠区分普通 Lead Run 与调度 Run |
| §8.3 | Active Run 冲突直接转 `blocked` | 可解释的临时冲突优先暂缓 |
| §8.3、§14 | Runtime 未绑定分别定义为永久失败和暂缓 | 统一故障分类 |
| §10.1 | 未配置 `nightly_runtime_id` 禁止派发，但 Dispatcher 不读取该配置 | 统一执行环境判断依据 |
| §13.3 | 示例出现四个 Attempt，超过每晚三单 | 修改示例 |
| §16.3 | 修订后重新批准即可派发，与同晚不重约存在冲突 | 统一重约规则 |
| §18、开发计划 | 详细设计五阶段，开发计划六阶段 | 由开发计划统一维护 |
| §19 | 晨间五类清单与实际七类不一致 | 统一口径 |
| 文档与开发计划 | 每晚三单与首次试点一单 | 明确生产目标与试点初值 |

另外，当前只有 Dispatcher 本地锁，Keeper 使用另一把锁。目标 Runtime 可能在 Dispatcher 检查完成到真正启动之间发生变化，需要在交接与改绑的关键时间段协调互斥，并核实实际启动 Run 的 Runtime，避免检查结果过期。

---

# 八、建议保留的设计

并非所有严格约束都属于过度设计。以下机制建议继续保留。

| 设计 | 结论 |
|---|---|
| Human 明确预约 | 保留 |
| 批准与预约分离 | 保留 |
| `scheduled` 独立停放状态 | 保留，先验证平台行为 |
| `--no-start` | 保留 |
| 原 Issue 作为事实载体 | 保留 |
| 固定服务器单写者 | 首版保留 |
| Workspace 互斥 | 保留 |
| 派发前重新校验授权 | 保留 |
| Attempt 先持久化再启动 | 保留 |
| UNKNOWN 不自动重发 | 保留 |
| 跨午夜不重置额度 | 保留 |
| 到点不强制中断活跃 Run | 保留 |
| 未派发预约不自动滚动 | 保留 |
| Human 审查及合并 PR | 保留 |
| 不新增数据库、调度服务 | 保留 |

预约时和派发前重复核实授权也有必要，因为两个时间点之间业务事实可能发生变化。需要消除的是规则实现重复，而非必要的执行时复核。

---

# 九、建议的最小充分架构

```mermaid
flowchart TD
    H["Human 明确预约或取消"] --> L["Delivery Lead 理解意图"]
    L --> B["Rondo CLI 登记或取消预约"]
    B --> I["Multica Issue · scheduled"]

    A["Nightly Dispatch Autopilot"] --> D["Rondo CLI 夜间派发"]
    I --> D

    K["Keeper"] --> R["runtime reconcile"]
    R --> M["Multica Runtime"]
    M --> D

    D --> G{"授权、环境、额度是否满足"}
    G -->|暂时不满足| T["保留预约并说明原因"]
    G -->|满足| P["登记 Attempt 并执行原生交接"]

    P --> E["Engineer"]
    P --> W["Wayfinder"]
    P --> F["Bug Fix Agent"]

    W -->|accepted| F
    E --> X["现有研发与 PR 交付流程"]
    F --> X

    X --> O["原 Issue、Run、PR 事实"]
    P --> O
    O --> N["晨间只读报告与异常核查"]
```

整体架构的新增内容可以控制在以下范围。

| 资产 | 建议 |
|---|---|
| 新增 Agent | 0 |
| 新增 Skill | 0 |
| 新增 Autopilot | 1 个 Nightly Dispatch |
| 新增 Issue Status | 1 个 scheduled |
| 新增核心 Metadata | 2 类 |
| 新增 CLI 命令 | 5 个 |
| 扩展现有命令 | `runtime reconcile` |
| 新增独立服务 | 0 |
| 新增数据库 | 0 |

---

# 十、实施顺序建议

建议压缩为三个研发阶段，平台能力 PoC 作为前置验证。

### 第一阶段：验证预约与延迟交接

- 单 Workspace。
- 固定服务器 Runtime。
- 已批准 Requirement。
- 每晚一单。
- 预约、取消、派发、Run 回读、异常恢复。
- 完成一个真实 PR 的完整验证。

先验证延迟执行这项核心能力。

### 第二阶段：补齐业务场景与 Runtime 协调

- Wayfinder 和 Bug Fix 两条路由。
- Keeper 夜间策略。
- 跨机执行安全检查。
- 晨间基本报告。
- 取消、重复触发和 UNKNOWN 故障验证。

### 第三阶段：扩大运行规模

- 每晚三单。
- 多 Workspace。
- 共享 Daemon 并发。
- Token 成本观察。
- 按实际问题补充告警和统计。

多 Workspace 压测、模型网关预算、完整历史对账等工作，可随扩量阶段开展，不必全部作为第一阶段研发的前置条件。

---

# 十一、最终评审结论

建议对当前设计做一次有针对性的修订，重点完成以下六项。

1. **保持现有研发职责和 Ownership，避免统一交接方式带来的业务语义变化。**
2. **复用现有授权规则，消除 CLI 对 Bug 准入语义的重新判断。**
3. **补齐 UNKNOWN 人工恢复出口，避免无人值守规则僵局。**
4. **压缩 Metadata，解决 Run Baseline 带来的容量风险。**
5. **Keeper 收敛为单 Autopilot、单命令、按时间选择策略。**
6. **简化晨间报告、预约限制和分阶段验收。**

最值得坚持的一点是：

**晚间自动化执行只改变研发任务的执行时间、执行环境和放行规模，尽可能保持原有研发工作流、专业分工与交付契约不变。**

这应该成为后续详细设计、开发计划以及代码 Review 的共同判断依据。

---

**用户**

保留原始对话记录，不用创建pr了
