# Multica 新功能需求准备与排队实施技术方案

版本：V2.0 方案稿  
日期：2026-12-10（北京时间）  
状态：技术设计，尚未实施或写入 Multica；V2 本轮仅修订文档

V2 基于评审补齐来源变化复核、独立验收入队限制、消费运行不重叠及依赖就绪条件，并明确试点验收。保留 V1 的总体架构，不新增队列服务、依赖图、分布式锁或独立需求包。

## 1. 目标与范围

将新功能的需求澄清、必要工程准备及人工批准前置到 Delivery Squad 之外。用户在工作时间集中处理需求问题，小队按顺序实施已准备好的需求，减少研发中临时等待业务决定的情况。

成效以“Engineer 能依靠固定工件直接开工，减少本可提前解决的业务等待”为准，不以自动派发成功作为唯一完成标准。准备阶段不承诺消除实现后才会暴露的全部未知项。

采用现有 Multica Issue、列表、状态和评论，工程工件仍保存于 OpenSpec/Git。新增一个小队外的 Requirement Preparation Agent（需求准备 Agent），复用现有 Skills；Delivery Squad 继续使用 Delivery Lead、Workitem Analyst、Engineer。排队消费复用 Multica Autopilot，不建设独立队列服务。

本期覆盖具有现有 TFS“需求”来源身份的新增业务功能；现有优化需求可由用户明确选择走准备路径。Bug、现有默认需求路径和已在途工作保留原有行为。无 TFS 身份的想法可以讨论，但自动入队前须先按现行规则建立或关联正式需求，本期不增加 TFS 自动建需求能力。

## 2. 当前基础与需要改变的行为

以下结论来自已读取的本地角色资产、Multica 运行指令、Rondo 源码和平台操作说明，未代替在线配置回读。

| 当前基础 | 对目标的影响 | 处理方式 |
| --- | --- | --- |
| Wayfinder 明确不支持新增业务功能 | 新功能无法进入正常交付 | 放开现有业务范围内的新功能，转入准备路径 |
| `workitem apply-decision accepted` 默认交接到下游并置 `todo`，触发执行 | 准入通过即启动小队 | 为准备路径增加显式路由；保留旧默认行为 |
| Workitem Analyst 已有需求分析、OpenSpec 准备与审核能力 | 专业方法可复用 | 新 Agent 绑定现有适用 Skills，不复制 Skill 内容 |
| `workitem approve` 登记批准后将 `analysis_review` 转为 `in_progress`，不启动 Run | 未表达“已批准、等待实施” | 增加明确的批准入队选项，旧调用不变 |
| Squad 已有 Workitem Analyst 和 Engineer | 研发侧无需重新搭建 | 获批工作可直接由 Lead 交 Engineer；需要修订时再交 Analyst |
| `backlog` 下的指派不会立即启动工作 | 可以承载待实施队列 | 使用 `backlog` 加准备 Agent 负责人形成列表 |
| TFS Sync 更新来源时间、正文及附件，保留存量 Issue 状态、负责人和批准；批准校验绑定 Git Source | TFS 内容变化不会自动使旧批准退出队列 | 增加最小来源复核记录和领取校验，不改变 TFS Sync |
| 当前 Finalize 无可消费的 Independent Verification PASS 闭环 | `verify-required=true` 的需求不能自动收口 | 本期拒绝此类需求入队和领取，保留普通批准登记 |

之前的两文件候选补丁仅适用于“入小队后澄清”，不足以实现本方案，不作为本方案的部署补丁。

## 3. 总体流程

```mermaid
flowchart TD
    A["TFS 需求 / Multica Issue"] --> B["Wayfinder 准入"]
    B --> C["需求准备 Agent：澄清与工程准备"]
    C --> D["固定工程契约：人工审核"]
    D -->|修改或补充| C
    D -->|批准并入队| E["待实施列表：backlog"]
    E --> F{"小队空闲且领取条件仍满足？"}
    F -->|否| E
    F -->|是| G["Delivery Lead → Engineer"]
    G --> H["实现、验证及 PR 交付"]
    H --> I["现有 PR 同步与 TFS 收口"]
```

“需求清楚”“准入通过”“批准实施”分别有不同含义：

- 准入通过：属于支持业务范围，能定位相关工程，可以继续需求准备。
- 需求清楚：不存在妨碍实现的关键业务决定，技术可行性已做必要核实。
- 批准入队：固定版本的工程契约通过现有检查，并由有权 Human 明确批准；小队后续可以按队列执行。

批准入队时明确授权后续按队列启动，不再要求用户逐条确认第二次“开始研发”。PR 审查、合并等既有人工职责仍按原规则执行。

## 4. 角色与职责

| 角色 | 职责 | 边界 |
| --- | --- | --- |
| Wayfinder | 业务范围、仓库和处理能力准入；选择默认路径或需求准备路径 | 不做正式需求分析，不把准入当实施批准 |
| Requirement Preparation Agent（新增） | 持续澄清、必要工程调查、方案和契约准备、来源变化及依赖复核、提交审核、登记真实 Human 批准、入队及队列交接 | 不实现生产代码，不自行批准，不合并 PR，不管理 TFS 子任务 |
| Human | 确认产品目标、业务取舍、范围、验收及工程契约；安排优先级 | 关键决定在当前 Issue 留下可追溯记录 |
| Delivery Lead | 领取后核对批准版本，委派 Engineer，协调研发与阻塞 | 有有效批准时不重复完整需求分析；不自行扩大范围 |
| Workitem Analyst | 保留原有小队内分析职责；按需处理实施中发现的实质契约修订 | 不机械重做准备阶段已完成的工作 |
| Engineer | 实现、开发侧验证、Code Review、研发工件发布及 PR | 以批准版本为准，不替代 Human 的业务决定 |
| TFS Sync / PR Status Sync | 保留现有来源同步、PR 状态同步与最终收口 | 不因增加队列改变原有写回规则 |

新增准备 Agent 是为了给入小队前的完整工作设置明确负责人。现有 Workitem Analyst 不增加“批准登记、队列管理”等新职责，既有小队行为保持清晰。

准备 Agent 绑定 `requirement-analysis`、`codebase-explorer`、`spec-preparation`、`analysis-publish`、`native-workspace` 及平台原生能力；工程只读 MCP 复用已授权的相同范围。Agent Instructions 只定义职责和交付条件，专业步骤继续由 Skills 提供。

## 5. 澄清与入队标准

需求准备围绕当前 Issue 迭代，不要求一次提出全部问题。可自行调查的代码、配置和接口事实先由 Agent 核实；只有需要业务授权或产品判断的事项交用户决定。

| 入队条件 | 最小内容 |
| --- | --- |
| 目标明确 | 使用者、业务场景、当前问题和预期结果 |
| 范围明确 | 本次实现范围及明确不做的内容 |
| 行为明确 | 影响实现的关键业务规则、输入输出、主要异常处理 |
| 验收明确 | 可观察、可验证的完成条件 |
| 工程准备完成 | 相关仓库、必要方案、影响和任务已明确，关键依赖在实际研发基线可用，所需交付及收口能力可用 |
| 来源已复核 | 准备 Agent 已核对当前同步的 TFS 正文、附件及 Issue 决定，记录所核对来源版本；同步结果完整 |
| 审核和批准完成 | 工程契约通过现有 Gate，已发布固定版本，Human 明确批准该版本 |

不要求提前决定所有类、方法和内部实现。普通技术细节由 Engineer 自主处理。涉及产品行为、接口契约、范围或验收的实质选择在入队前确认。

新功能改变预期行为时使用现有 `intentional-change`，仍以实际变更性质及现行 Schema 为准。工件按实际 Instruction 和依赖生成，不增加额外的统一需求包模板。

需要 Independent Verification 时仍由 Human 明确决定。当前实现对 `verify-required=true` 的 Requirement 无可确认的独立验收 PASS 收口路径；本期 `approve --queue` 和 `dispatch` 均明确拒绝此类需求。准备 Agent 保留其真实验收要求，记录能力阻断，不改填 `false`。普通 `approve` 的既有登记能力保持不变；支持此类需求自动入队须另行完成验收闭环并验证，不在本期扩展。

### 5.1 来源变化与批准适用性

新增一个拟议字符串 Metadata：`analysis.prepared_tfs_changed_at`，仅记录准备 Agent 已核对的 TFS 来源时间，不是第二份批准记录。完成当前来源及 Issue 决定核对后，准备 Agent 通过既有 Metadata 写入能力登记并回读；值取自本次实际核对的 `tfs.changed_at`，不能为通过领取校验而直接抄写新时间。

入队与首次领取要求该值、`tfs.changed_at`、`tfs.body_at` 均存在且相等，并确认 `tfs.intake_pending` 已清除。首次同步在附件处理前就可能已写入两个 TFS 时间字段，因此时间相等只用于判断来源版本一致，不能单独证明初始化或附件同步完成。`tfs.intake_pending` 仍为 `true`、存在其他不可确认值，或 Metadata 读取不完整、正文及附件内容不可确认时，均拒绝入队或首次派发；不得把未能读取标记当作已清除。Source 与 Human Approval 仍按既有规则匹配。已排队项不满足上述条件时，由准备 Agent 退出队列，按 §7 完成复核或明确恢复触发方式。

- 仅工时、展示文字或其他不影响批准契约的变化：在 Issue 记录影响判断及所核对版本，更新复核时间，复用原固定 Source 和批准后重新入队。
- 影响产品行为、接口、范围、验收或其他批准条件的变化：定向修订工件，重新发布固定来源并获得 Human 批准后入队。
- 无法判断：说明问题，保持 `blocked` 等待确认，不默认按旧契约实施。

Human 在 Issue 明确要求暂停或撤回排队授权时，准备 Agent 将其移出 backlog；普通讨论和优先级调整不触发重新批准。消费前须核对当前 Issue 的最新有效决定，不能只读旧批准 Metadata。

本期比较已经同步到 Multica 的 TFS 版本，不增加每次领取实时查询 TFS 的机制。尚未同步的外部修改仍受现有同步周期影响；紧急暂停应在当前 Issue 明确暂停并退出 backlog，不以修改 TFS 正文代替停派操作。

### 5.2 依赖就绪

排队顺序不等于依赖就绪。准备 Agent 在入队前核实所需接口、Schema、配置等关键依赖已在实际研发基线可用，在现有 Design / Tasks 或 Issue 中记录必要依据，不新建依赖表或依赖图。

例如 B 依赖 A 的新接口，A 仅提交 PR、进入 `in_review`，不代表 B 的基线已有该接口。依赖未满足时 B 保持 `blocked`、负责人为准备 Agent；条件满足后复核再入队。若依赖解决同时改变批准契约，须重新审核；只解除既定外部条件则复用原批准。领取时发现依赖已不可用，同样停止并退出队列，不自动改基线或扩大 Scope。

## 6. 待实施列表与消费规则

### 6.1 列表定义

创建或复用一个 Multica 保存视图，展示名建议为“待实施需求”。筛选当前 Project 中：

- 负责人为 Requirement Preparation Agent。
- 状态为 `backlog`。

准备路径约定：只有通过入队校验的正式需求才能进入这个组合。列表用于展示，领取命令仍重新校验批准和来源事实，不能仅凭列表命中就实施。无需新增 Ready 状态、标签、Queue 表或第二份批准记录。

排队时暂不指派 Delivery Squad，避免把待实施期间的普通讨论交给小队 Leader。队列消费者也不在待实施 Issue 上发布 Squad mention。

### 6.2 顺序与容量

按现有优先级从高到低，同优先级按 Issue 创建时间、再按稳定 ID 排序。V2 仍不引入入队时间字段；用户通过已有优先级调整顺序。

一期只增加一个队列消费者。容量查询限定为当前 Project 中负责人为目标 Delivery Squad 的工作；准备 Agent 的准备、审核、阻塞项不占该容量。存在 `todo`、`in_progress`、`analysis_review` 或 `blocked` 小队工作时，暂停发放新的队列任务；现有任务进入 `in_review`，视为研发交付已提交，可以发下一项，外部 PR 审核与收口继续独立进行。

释放容量不代表未合并成果已对下一项可用，依赖仍按 §5.2 核实。已提交 PR 的工作若后续恢复研发或转为 `blocked`，计入之后的容量查询；不抢占已经启动的下一项。该策略只保证发放时遵守串行约定，不保证旧入口或返工导致的全部研发活动绝不重叠。

这是保守的串行消费约定，只约束新队列的发放，不终止或重排现有任务。`blocked` 工作会暂停队列，报告具体阻塞，由用户或既有负责人处理；不增加抢占、自动跳过和重试调度。

### 6.3 自动消费

使用一个 Multica `run_only` Autopilot，执行 Agent 为 Requirement Preparation Agent。建议每 5 分钟检查一次，具体启用时间在部署时配置；本方案不创建或启用任务。

每次只完成以下动作，然后结束：

1. 查询是否存在占用上述容量的小队工作；有则不派发。
2. 读取“准备 Agent + backlog”的待实施需求，按约定选择第一项；核对最新 Issue 决定及必要依赖，不重做完整需求分析。
3. 再确认容量，调用带 `--issue` 的受控领取命令校验来源、批准及交付条件，然后交接给 Delivery Squad；一轮最多派发一项。
4. 若发现来源待复核、初始化未完成、暂停决定、依赖或验收能力缺口，停止本轮派发。准备 Agent 对仍由其负责的目标项用不启动 Run 的状态操作退出 backlog，按 §7 在本轮完成可自主处理的复核，或明确等待 Human mention 恢复；记录具体原因及恢复条件。结果不明确时先回读，不覆盖已变化的负责人或状态；即使本轮复核后重新入队，也留待后续消费轮次领取。
5. 只在实际派发或需要人工处理时记录简短结果；相同阻断未变化时复用已有说明，空队列不逐条评论。

队列消费者使用带 `--issue` 的明确目标，不依赖 Autopilot 不具备的单 Issue 上下文。保留用户手动选择某项启动的入口，同样执行容量、最新决定、依赖及领取校验，不绕过批准。

单个 Autopilot 配置不自动等于单个消费 Run。启用自动消费前，须核实并试验平台现有调度或并发配置能保证该消费任务不重叠运行：上一轮超过调度周期时，下一轮应被串行等待或跳过，而不是同时检查容量并派发。若只能通过准备 Agent 的并发限制实现，还须验证 Human 回复、澄清任务与消费任务可以正常排队和恢复，不据此假定 Issue 生命周期独占。

平台机制无法确认或试验未通过时，Autopilot 保持停用，先采用人工逐次领取，不在本期补建锁或独立调度服务。自动消费启用期间不得并行手动领取；需要手动领取时，先停用调度并确认已触发的消费 Run 已结束。停用调度不等于在途 Run 已停止。

V2 仍只配置一个消费者，不设计并行消费者、分布式锁、抢占或多队列；旧入口和实质修订仍按原规则由 Human / Lead 协调。

## 7. 状态及负责人流转

以下仅描述新增准备路径，不修改原状态目录或原默认流程。

| 阶段 | 状态 | 负责人 | 执行要求 |
| --- | --- | --- | --- |
| 准入 | 原入口状态 | Wayfinder | 按现有来源及准入规则启动 |
| 需求准备 | `in_progress` | 准备 Agent | 分析、澄清、工程准备 |
| 等待关键决定 | `blocked` | 准备 Agent | 写明问题与恢复条件；得到所需决定后继续 |
| 固定契约审核 | `analysis_review` | 准备 Agent | 复用现有 submit-review，不提前派研发 |
| 批准排队 | `backlog` | 准备 Agent | 批准已登记，状态写入不启动小队 |
| 领取并启动 | `todo`，随后 `in_progress` | Delivery Squad | 一次受控交接，确认实际下游启动 |
| PR 交付 | `in_review` | Delivery Squad | 全部适用 PR 登记后沿用现有机制 |
| 最终收口 | `done` | 沿用现有负责人 | 仅由现行收口流程完成 |

`backlog` 在这里表示“获批工作尚未开始实施”，准备工作完成及批准事实保存在现有记录中。准备 Agent 的单次运行结束、回答完问题，不得套用通用完成规则将 Issue 改成 `in_review`。

排队项需要复核时，由准备 Agent 先以不启动 Run 的状态操作移出 backlog：原因未明确、等待授权或依赖时进入 `blocked`；具备继续准备条件时进入 `in_progress`。获得明确反馈后恢复工作，不把来源更新本身当作自动启动或改写契约的授权。

退出 backlog 后，准备 Agent 对本轮可以自主核实的非实质来源变化，在当前消费 Run 内完成复核；满足原批准及其他入队条件时，使用明确的 `--issue` 重新入队，不仅改状态后结束。若需要实质工件修订、本轮无法完成，或需要等待同步恢复、Human 决定、依赖解除及能力补齐，则保持 `blocked`，在当前 Issue 写明具体待处理事项、恢复条件及“由 Human 在条件满足后 @mention Requirement Preparation Agent 恢复准备”。恢复 Run 先核对条件并转入 `in_progress`，再继续复核、修订或重新入队，不直接启动 Engineer。需要工件修订及发布时，使用该 Issue 的恢复 Run，不在缺少单 Issue 上下文的消费 Run 中执行。状态写入、TFS Sync 或后续仅扫描 backlog 的消费轮次均不承担该唤醒职责；本期不增加后台恢复扫描。

实质修订的路径固定为 `in_progress → submit-review → analysis_review → Human 批准 → approve --queue → backlog`，不得直接将状态设为 `analysis_review` 代替重新发布审核。非实质来源变化、既定依赖解除后，如 Source、原批准和排队授权均仍有效，按 §9.2 从 `in_progress` 重新入队，无须重复批准。仅讨论、查询或调整优先级不改变批准版本。

实施中发现实质变更时，沿用现有返工和重新批准规则，保留有效代码及 PR，不自动清空成果。Lead 只针对已发现的变化安排修订，不机械重做完整分析。

## 8. 工作包的存放与引用

“工作包”是同一 Issue 所引用的一组现有工件，不是独立压缩包或新存储系统。

| 内容 | 权威位置 |
| --- | --- |
| 原始需求、澄清问答、业务决定、优先级、当前责任人 | 当前 Multica Issue 和评论 |
| Proposal、必要 Design、规格及 Tasks | 根仓 `winning-platform-monorepo/openspec/changes/<change-id>/` |
| 审核固定来源 | Issue 的既有 `analysis.source`：仓库、分支、完整 Commit、Change 引用 |
| Human 批准、独立验收决定及任务豁免 | 既有 Human 评论与 `analysis.human_approval` |
| 已核对的 TFS 来源时间及影响判断 | 拟新增 `analysis.prepared_tfs_changed_at`；判断依据留在当前 Issue 评论，仍以 Git Source 和 Human 批准为工程契约权威 |
| 实现代码、测试与 PR | 相应业务仓库及现有 PR 事实 |

入队前工件必须已发布至可获取的 Git 版本。小队读取批准 Commit，不能使用可能变化的 HEAD 或准备 Agent 的本地目录作为交接依据。入队检查与领取检查均核对 Approval 绑定的 Source 等于当前 `analysis.source`，并按 §5.1 比较已核对的 TFS 来源版本。来源时间用于发现待复核变化，不能替代批准、Gate 或专业判断。

默认不上传重复附件，不另存一份同内容的需求包。跨 Agent / Runtime 通过 Issue 引用和固定 Git 来源交接。

## 9. Rondo 最小接口调整

本节中的新参数和新命令均为拟新增接口，当前不保证可执行。命名在实施时与 CLI 规范统一。

### 9.1 准入后的显式准备路由

拟扩展：

```bash
rondo workitem apply-decision --decision accepted --prepare-first
```

- 仅适用于受支持的 TFS Requirement，目标为当前 Workspace 的准备 Agent。
- 保留现有 Wayfinder 身份、来源、负责人和交接结果校验。
- 明确触发准备 Agent，不指派 Delivery Squad。
- 不传参数时保持现有 Bug / Requirement 默认路由，Bug 使用该参数时报错。
- Wayfinder 对新增业务功能选择该路径；现有优化需求仅按明确请求选择，不批量迁移在途工作。

### 9.2 批准并入队

拟扩展：

```bash
rondo workitem approve --issue <KEY> --comment-id <id> --commit <sha> --verify-required <true|false> --queue
```

沿用已有批准字段、真实 Human 评论、固定 Source、Gate 和豁免校验。准备 Agent 只在用户明确批准并允许排队实施时调用，不把“方案可以继续讨论”解释为批准。

`--queue` 仅用于准备路径、当前负责人为准备 Agent 的需求；入队前按 §5.1 校验三个来源时间相符且 `tfs.intake_pending` 已清除，确认 Gate 和固定 Source 有效、无不兼容交付事实；同步或初始化事实未知时拒绝入队。`--verify-required true` 在本期拒绝入队，不为完成队列操作更改真实决定；缺少或未知验收决定同样不放行。准备 Agent 在调用前负责核实最新 Human 决定和依赖就绪，CLI 不解释自然语言、不推断工程依赖。

- 首次批准或实质修订：要求 `analysis_review`；按现有规则确认真实批准登记后，以不启动 Run 的状态写进入 backlog，并回读确认。
- 非实质来源复核或既定依赖解除后重新入队：允许准备 Agent 负责的 `in_progress`，但必须已有与当前固定 Source 匹配的有效批准；复用同一批准评论和完整决定，不重写原决定。准备 Agent 在 Issue 留下恢复依据，并确认原排队授权未撤回；需要新的业务选择时回到正式审核。
- 已是 backlog：仅在同一批准、固定版本、最新来源及其他入队条件均满足时返回 NOOP；来源已变化不能以 NOOP 掩盖待复核问题。
- 若批准已登记但入队结果不明：先回读当前事实，只完成尚未确认的步骤；已交接或负责人变化时不得重新排队。

必要能力不可用时不宣称入队成功。所有入队状态写均不启动 Run。

默认 `approve` 保持当前转 `in_progress` 的行为；不改动既有调用方。准备 Agent 可以登记当前路径中真实 Human 的决定，其职责与现有 Lead 的批准登记职责按路径分别归属，均不具有自行批准权限。

### 9.3 领取并交接

拟新增：

```bash
rondo workitem dispatch --issue <KEY>
```

领取时先区分已确认交接的重放与首次派发：已确认相应下游交接则只读返回 NOOP，不再要求其仍为准备 Agent + backlog，更不能恢复成 todo。

首次派发校验当前 Workspace / Project、正式 TFS Requirement 身份、准备 Agent 负责人、backlog 状态、有效 Gate、固定 Source 及匹配的 Human Approval；按 §5.1 校验三个来源时间匹配且 `tfs.intake_pending` 已清除，并要求批准中的 `verify_agent_required=false`。确认不存在已生效交付或不兼容事实。来源不匹配、初始化未完成、验收能力不支持或事实未知时拒绝派发，不自行重新解释或改写批准。

最新 Issue 决定及依赖适用性由准备 Agent 在本轮调用前核实；最后写入前回读负责人、状态、来源版本、`tfs.intake_pending`、Source、Approval 及相关交付事实，变化则停止。领取命令不以固定 Git Source 相同推断 TFS 原始需求未变化。

确认后一次更新为 `assignee=Delivery Squad + status=todo`，并核实交接和下游 Run。复用现有 handoff 的结果确认方式：结果未知时先回读；重放时若已确认相应下游交接，则返回 NOOP，不重复派发、不重置回 todo。

状态和事实发生变化则停止该次派发并报告实际原因，退出队列和恢复按 §6.3 / §7 处理，不新增复杂恢复状态。容量检查属于自动和手动队列消费的共同约定；本命令不宣称能对并行调用提供全局容量互斥，依靠 §6.3 已验证的不重叠消费前提，不改变旧入口。

### 9.4 小队领取后的处理

Lead 首先核对当前固定批准事实及准备阶段引用的关键依赖是否仍适用：已准备并批准且无已知变化的需求直接交 Engineer，不重新要求 Analyst 提交同一契约。只有发现具体实质缺口或环境变化时，才暂停受影响工作，按现有规则交 Analyst 定向修订并重新确认。不得把例行检查扩大成第二次完整需求分析。

Lead、Analyst 和 Engineer 的指令应明确专业工件、批准与 Issue 状态的权威关系，避免通用运行结束规则覆盖 `analysis_review`、backlog 或现行 Rondo 流转结果。

## 10. TFS 与原流程保持规则

| 内容 | 方案要求 |
| --- | --- |
| TFS 来源同步 | 保留现有 WIQL、来源身份、附件和正文同步方式，不修改 Sync 使其自动撤回批准；已同步来源变化由准备路径复核和领取校验处理 |
| 准备及入队阶段 | 不提前创建 TFS 研发子任务，不因“已澄清”或“已入队”提前置父项交付状态 |
| Requirement 收口 | 继续依据批准 Tasks 和真实业务 Commit 归并 1–5 个子任务，每项 0.5–4 小时，source_refs 与任务、Commit 关联规则不变 |
| Requirement 目标状态 | 父项“已解决”、子任务“已关闭”，仍由现有回写流程确认 |
| 工时 | 沿用 OriginalEstimate / RemainingWork / CompletedWork 的既有约定 |
| 独立 Bug | 原独立 Bug 路径及“活动”写回目标不变，不创建 Requirement 子任务 |
| PR 与完成 | PR 合并按原授权；现有 PR Status Sync / Finalize 确认后才置 done |
| 在途工作 | 不批量改状态、负责人、批准或 PR；旧接口默认行为保留 |

不开设新状态机、不把 TFS 状态与 Multica 状态重新做一套镜像、不自动重放历史 unsupported。

## 11. 实施清单与验证

### 11.1 资产及代码范围

| 位置 | 拟改内容 |
| --- | --- |
| `agents/requirement-preparation/` | 新 Agent 的职责、说明；只维护长期契约 |
| `agents/wayfinder-agent/instructions.md` | 新功能支持范围和准备路由选择 |
| `agents/delivery-lead/instructions.md`、Squad Instructions | 消费已批准工作，保留旧分析路径 |
| `workspace-config/provisioning.json` 及目标 Workspace Overlay | 新 Agent、Skill/MCP/Runtime 绑定和单一 run_only 消费入口；按实际供给能力实现 |
| Multica 原生保存视图 | 按准备 Agent 及 backlog 筛选待实施列表；不假设现有 Provision 已支持保存视图 |
| `rondo/src/commands/delivery/handoff.ts` | 可选准备路由，旧默认不变 |
| `rondo/src/commands/workitem/approve.ts` | `--queue` 的来源复核、验收限制、批准及恢复入队校验和确认 |
| 既有 Metadata 写入能力 | 准备 Agent 登记及回读唯一新增字段 `analysis.prepared_tfs_changed_at`，不增加专用记录命令 |
| 新领取命令及 CLI 注册 | 来源版本与验收限制校验、区分交接重放、一次受控移交；复用已有客户端和事实读取能力 |
| 原生命周期设计与操作说明 | 补充准备、入队、领取的接口与责任 |

队列消费步骤优先写入该 Autopilot 的任务提示；若实际长度和复用价值需要，再放同目录参考文件，不因多一个步骤先新增 Skill。

### 11.2 实施顺序

1. 回读在线 Agent、Squad、状态、项目资源、Runtime 和实际 Rondo 路径，确认本地定义与部署差异；核实平台消费任务不重叠机制及配置，不从“仅一个 Autopilot”推断已满足。
2. 实现三个接口变化及最小来源复核记录，验证旧默认行为、新路径和拒绝条件，不改 TFS Sync 或独立验收闭环。
3. 定向供给准备 Agent 和必要绑定，创建待实施视图；消费 Autopilot 保持停用。
4. 用一个正式关联的测试需求，从澄清、固定契约审核、批准入队、手动领取，一直完成真实研发、PR 及 TFS 收口；记录准备成果是否能直接消费。
5. 在隔离测试条件下验证消费运行超过调度周期时仍不重叠，以及容量占用、重复领取和来源变化等行为。通过后再启用正式单一 Autopilot；条件不成立则继续手动领取，不扩大为调度系统项目。由新需求逐步使用，不迁移在途项。

### 11.3 必要验证

- 兼容性：旧 Bug、旧 Requirement 的默认准入及批准流转不变。
- 准备边界：新功能只启动准备 Agent，未批准前无 Engineer 实施派工。
- 批准入队：有真实 Human 批准、匹配 Source、已复核且同步完整的来源才进入 backlog；入队不启动 Squad。
- 来源变化：TFS 已同步内容发生变化而 Git Source 未变时，领取仍被拒绝；正文或附件同步未完成同样拒绝。验证非实质变化可复用批准恢复入队，实质变化须经 in_progress、重新发布审核和 Human 批准；未知影响保持阻断。
- 初始化未完成：首次附件同步失败、三个来源时间相等但 `tfs.intake_pending=true` 时，仍拒绝入队及首次领取；未知标记值或 Metadata 读取不完整同样拒绝。初始化正常完成并清除标记、来源复核完成后才可继续，不新增同步标记。
- 复核恢复：退出 backlog 后，本轮能自主完成的非实质来源复核在当前 Run 完成，可重新入队但本轮不再派发；需等待的事项进入 blocked 并写明 Human mention 的恢复责任。条件满足后，由 Human 在当前 Issue mention 准备 Agent，实际形成恢复 Run、回到 in_progress，并按需复核、修订或重新入队；不以单纯改状态或等待下一轮 backlog 扫描视为已恢复。
- 暂停授权：Human 最新有效决定暂停或撤回排队时，不因旧批准仍存在而派发。
- 独立验收：`--queue --verify-required true` 拒绝入队；现存此类批准也不能被 dispatch 派发；默认 approve 行为不变，不将 true 改写为 false。
- 固定版本：批准版本不匹配、缺失 Gate、缺少必要授权时拒绝入队或领取，保留已有事实。
- 派发确认：一次领取只形成一次有效交接；重复调用或响应不明时复用已确认结果。
- 消费行为：有占用小队工作时不发放；准备 Agent 的工作不误占小队容量；队列为空无副作用；空闲时按既定顺序发一项。
- 不重叠运行：消费 Run 超过一个调度周期时，平台串行等待或跳过下一轮，未产生并行派发；机制无法确认则自动消费保持停用。手动领取前确认调度停用且在途消费 Run 已结束。
- 依赖就绪：A 仅进入 in_review、B 依赖的接口尚未在 B 的实际基线可用时，B 不入队或领取；依赖满足后按是否影响批准契约恢复。
- 阶段完成：进入 in_review 后允许下一项，PR 同步及 TFS 收口按原规则执行。
- 完整样例：一项新功能从讨论到研发交付及最终收口，核对无新增状态、无重复 Issue、无提前 TFS 交付写回。Engineer 无需准备 Agent 口头补交关键契约，也无需 Analyst 重做完整分析，即可依据固定来源开工；PR 与 TFS 按原路径闭环。

以上为未来实施后的验收要求，当前均未因 V2 文档修订而执行。接口变更须有对应行为测试，不以只读配置检查代替验证。

试点评估记录实际发生的“领取后补充业务决定、重复分析、授权范围外返工、无法消费工件”等情况及原因。若 Engineer 仍需重做大部分需求分析，应修正准备交付标准后再扩大使用；不以派发成功或文档数量证明收益，也不预设未经测量的效率提升比例。确由实现中新事实触发的必要修订单独说明，不视为准备阶段必须消除的全部失败。

## 12. 当前约束与回退

V1 编制及后续评审核对了本地 handoff、approve、submit-review、批准来源读取、TFS Sync 及 Requirement Finalize 逻辑；V2 据此完善执行契约。V1 记录的 shell 全局 Rondo 为 1.2.41，仅为历史环境观察，未在本次文档修订中重新验证，不能据此确定应用 Runtime 版本，部署前必须核实实际执行路径。

V1 曾记录 Multica 服务连接失败及原生桌面操作接口不可用；这些记录不证明当前在线状态。V2 本轮仅修改文档，没有实施代码、修改角色资产或在线配置，也没有创建或启用 Multica / TFS / 定时任务。在线成员、Runtime、不重叠调度能力和端到端交付均须在未来实施阶段实际回读及验收。

需要回退时，停用新增的队列消费 Autopilot，停止让新需求选择准备路由；旧入口仍按原默认行为运行。已准备或排队的 Issue 保留，由用户决定后续处理；已进入小队的工作继续按原流程交付。不得通过删除批准、Issue、PR 或 TFS 事实回退。

## 附录：本次主要核对来源

本地配置根：`/Users/baosen/workspace-local/winning-platform-rondo`。

- `agents/wayfinder-agent/instructions.md`：现有新功能限制及准入职责。
- `agents/workitem-analyst/instructions.md`、`agents/engineer/instructions.md`：专业能力及边界。
- `squads/squad-instructions.md`、`workspace-config/provisioning.json`：当前协作约定和声明成员。
- `skills/requirement-analysis/SKILL.md`、`skills/spec-preparation/SKILL.md`、`skills/analysis-publish/SKILL.md`：澄清、契约和审核提交。
- `rondo/src/commands/delivery/handoff.ts`：准入后目标及启动行为。
- `rondo/src/commands/workitem/approve.ts`：批准登记和默认状态迁移。
- `rondo/src/commands/openspec/submit-review.ts`：固定审核来源和 analysis_review。
- `rondo/src/commands/delivery/verify-decision.ts`：有效批准及 Source 匹配。
- `rondo/src/commands/tfs/reconcile-workitem.ts`：同步来源时间、正文及附件，保留存量状态和负责人。
- `rondo/src/commands/delivery/requirement-mode.ts`：当前 Independent Verification 为 true 时阻断 Finalize。
- `02-multica-delivery-lifecycle-design.md`、`skills/workitem-finalize/SKILL.md`：现有状态、TFS 和最终收口。

在线实际定义在部署时回读，并作为最终实施依据。
