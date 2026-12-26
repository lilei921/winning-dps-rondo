# Multica Issue 准入结果交接契约

本契约仅适用于当前 Multica Delivery 入口的 Issue 交接，提供该场景的 Status、Assignment、Run 回读及恢复规则；不定义通用准入语义。准入 Decision 及 `/note` 内容遵循 [Decision Contract](decision-contract.md)。

## 适用条件

- 当前 Issue 属于已配置的 Analysis Agent 准入入口时，必须完成交接，不得仅记录结论。适用入口由 `analysis/SKILL.md` 判定；bot 与个人工作区的 triage 输出即回读事实，exit 2/3 停止并如实转述，不手工补写或重复写入。
- 交接前回读 Issue 当前负责人、Status、适用来源版本及已有执行事实；已进入其他有效执行路径或交接权限不明确时停止，不覆盖既有决定。
- 对关联 TFS 来源的 Issue，按 `tfs.id`、`tfs.changed_at` 核对本轮 Decision 所据版本；发生可能影响准入的变化时先增量复核。两个来源字段的 Comment 持久化要求归 Decision Contract。

## 交接动作

仅在 Decision Comment 回读成功后，按照本轮唯一结论执行：

- `eligible`：确认 Issue 仍由 Analysis Agent 持有，读取当前 `tfs.type` 来源事实，确定唯一交接目标：
  - `tfs.type=Bug`：查当前 Workspace Agent 列表，按准确名称 `Bug Fix Agent` 查找唯一 Agent ID；交接给独立 Bug Fix Agent。
  - `tfs.type=Requirement` 或 `tfs.type=需求`：沿用当前 Workspace 的 `Delivery Squad` ID；这是来源管理类型，不得仅因技术性质为 `corrective` 就改派 Bug Fix Agent。
  - 来源类型缺失、不受支持，或目标对象不存在/不唯一：停止交接并说明原因，不猜测默认 Owner。
  - 获得并核实目标 ID 后，通过**一次** Multica 原生 Issue Update 同时设置 `status=todo`、`assignee=<目标ID>`，不带 `--no-start`；禁止拆成状态与指派两次写入。
- `needs_human`：保持 Analysis Agent 为负责人，设置 `status=blocked`（请求级不启动），明确待确认事项与恢复条件。
- `unsupported`：保持 Analysis Agent 为负责人；实际需要写入时核对工作区状态表存在 `unsupported` 且其 Category 为终态（`cancelled` / `closed`），再更新状态（请求级不启动）；不修改 TFS Work Item。

交接 Update 是本轮最后一次有副作用的操作，此后只读核验。不得通过仅修改当前 Issue Status 来替代 `eligible` 的负责人变更。

## 回读与恢复

- `/note` 回读成功后、状态交接前，检查是否产生非预期 `comment.created` Wakeup / Run；存在异常时停止交接并先对账。
- 回读 Decision Comment、Issue 负责人及 Status；`eligible` 必须核查与本次交接目标一致的唯一预期 Run（Bug 为 Bug Fix Agent Run；Requirement 为 Delivery Lead Run）。Issue Update 成功不等于 Run 已启动。
- `/note` 写入超时或结果未知时，先查顶层及回复 Comment、Issue 和 Run，不盲目再次发布。
- Status / Assignment 结果未知时，先回读 Issue、Comment、revision 和 Run；已经交接的 Issue 不重复 Update，未观察到预期 Run 时不得报告交接成功。
- 个人工作区的 Human 补充信息恢复、TFS 接管守卫与镜像影子免动，见 [Shadow Handoff Contract](shadow-handoff-contract.md)。
- bot 共享工作区的恢复、标记、hold、升级与 PR 规则，见 [Bot Handoff Contract](bot-handoff-contract.md)。
- 认领、接管与升级评论模板仅在需要写对应评论时读取 [Handoff Comment Templates](handoff-comment-templates.md)。
