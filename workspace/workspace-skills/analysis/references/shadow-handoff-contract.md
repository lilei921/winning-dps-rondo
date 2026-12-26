# Shadow Handoff Contract（个人工作区）

本契约仅适用于个人工作区的 Human 补充信息恢复、TFS 接管守卫及 bot 镜像影子免动；通用交接见 [Multica Handoff Contract](multica-handoff-contract.md)，bot 共享工作区规则见 [Bot Handoff Contract](bot-handoff-contract.md)。

> 个人工作区统一执行 `rondo analysis triage`；本契约只定义其 TFS 接管守卫和影子边界，Agent 不手工重演接管或 Multica 交接步骤。

## Human 补充信息后的重新准入

Human 在原 Issue 补充信息并将 Status 改为 `todo`，保留 Analysis Agent Assignee，由原生状态触发重新准入；无需解除后重新指派，也不以 Mention 为触发条件。依据当前事实重新评估；存在可关联的 Human Comment 时在相应线程记录 Decision，否则使用顶层 `/note`。**本路径仅个人工作区成立**；bot 共享工作区恢复见 [Bot Handoff Contract](bot-handoff-contract.md)。

## TFS 接管守卫（个人工作区，由 triage 执行）

个人区在 `/note` 前读取 TFS `System.Tags` 与 `System.AssignedTo`；读不到或结果不确定即 UNKNOWN，不猜状态。metadata `tfs.assignee` 是人类 owner 的唯一来源，缺失即 FAIL 零写。

- `multica:running`、`multica:review`、`multica:pr_review` 均不在位且 AssignedTo 匹配 owner：无需接管，继续统一 triage。
- 任一持有标在位或 AssignedTo 不匹配：核验 PAT 属主与 owner 为同一人（unique name / 显示名 / 整串兼容）；不符即“接管停手”，零写。
- 身份通过后复用 takeover：摘三个持有标 → 改派 AssignedTo 回本人 → 写统一接管评论，再回读确认三个持有标均不在位且 AssignedTo=本人。不得改动 `multica:hold` 或准入标。
- 任一步失败或回读不一致：停止后续 `/note` 与 Issue 交接。摘标后中断会由负责人不符再次触发守卫并续接；改派后、评论前中断只能确认当前安全状态，不得伪称已补回评论，审计评论由人工按 takeover 补录。
- `--dry-run` 只读并输出计划，TFS 与 Multica 全部零写。正常入口仍按 [Multica Handoff Contract](multica-handoff-contract.md) 由 triage 完成。

## bot 镜像影子的评论触发免动（个人工作区）

平台机制：member 在 Issue 上评论会自动触发该 Issue Owner 的 Run（kind=comment、source=direct_human）。带 `tfs.bot_state` 胎记的 Issue 是 Platform Sync 镜像的 bot 影子，Owner=Analysis Agent 是「处女影子」判定的载重设计，不可改派。人在影子上评论整行「批准」或行首「不批准」/「分析不合理」是反向通道的正式用法，由 `rondo tfs mirror-approval` 确定性镜像到 TFS，无需任何 agent 处理；因此被评论触发的 Analysis Agent Run 必须免动。

规则（被评论触发的 Run 启动后**先读 Issue metadata** 再决定行为）：

- **含 `tfs.bot_state`（任意值，含空串）= bot 镜像影子**：不做准入评估、不发 `/note` Decision、不改 Status、不改派，立即安全退出（Run 报告注明"bot 镜像影子，免动退出"）。该闸先于阶段判定，触发评论不得解释为正式派发；`rondo analysis preflight/run` 与分步 `stage/complete` 同样以 `PASS noop` 硬拦截，收到 `noop=true` 后不得继续任何后续命令或写入。默认**不回复评论**（静默）；仅当评论明显是在向 agent 求助/提问时，允许回一句指引评论（指明"本 Issue 是 TFS 镜像影子：`review` 态审批请回复整行『批准』，`question` 态直接回复答复内容即可（将自动镜像到 TFS 并解除阻断），其余操作请到 TFS 工作项"），此外零副作用。
- **【TFS 镜像】/【TFS 待定镜像】评论 = bot 里程碑的只读投影**（认领/待批/升级/待审/交付完成/终态说明）：表态须**另发新评论**，回复镜像块不生效，agent 不得把镜像块当作人的表态；镜像与拨态由 Platform Sync 负责，不重复写入。
- **独立 Bug 的【bot 交付完成】镜像与处女影子 TFS 终态兜底拨 `done`** 属 Platform Sync 既定收口行为，收到即视为预期；需求影子不适用。
- **无胎记**（含 `tfs.id` 但无 `tfs.bot_state` 的人自建/已接管项）：正常按 [Multica Handoff Contract](multica-handoff-contract.md) 评估与交接。

红线：影子侧任何 agent 不得因评论含「批准」字样就代摘任何 TFS 标记或代拨 Issue 状态——摘 `multica:review` 是审批桥放行时的自主动作，镜像评论能否生效由桥三守卫裁决（含"作者==AssignedTo""整行精确"），agent 代行 = 绕过守卫。
