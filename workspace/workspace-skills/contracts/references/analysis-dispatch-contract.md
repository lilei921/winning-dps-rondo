# Analysis Dispatch 契约（`dispatch_analysis`）

本文件由 contracts 维护，是 `rondo delivery next` 返回 `action=dispatch_analysis` 时 Delivery Lead 的确定性动作唯一权威；不替代 Human 决策、Analysis Gate 或任何既有边界。

## 适用

- `rondo delivery next --config "<config-path>" --issue <KEY>` 输出 `action=dispatch_analysis`（Issue 处于 `backlog`/`todo`/`in_progress`、`analysis.gate.result` 缺失且无 active 派发、非独立 Bug）。
- 只由 Delivery Lead 执行；不得据此重跑准入、改写 Decision、伪造批准或跳过 Analysis Agent。

## 确定性动作（按序，仅此）

1. **置状态**：若 Issue 状态不是 `in_progress`，执行 `multica issue status <issue-id> in_progress`（已是 `in_progress` 则跳过）；状态写入失败/不确定则停手。
2. **确认 Analysis Agent 身份**：从最新 `/note` 准入评论的 `author_id`（或平台上下文已给出的 Analysis Agent id）取 id；不猜 URL、不扫其他评论/成员/配置。
3. **发委派评论（1 条）**：提及 `[@Analysis Agent](mention://agent/<id>)`，正文：`准入已判定 eligible（TFS <tfs-id>），请进入正式分析：产出 OpenSpec Change 与 Analysis Gate 事实。需求正文仅模板/范围无法唯一确定时按 open-decisions 契约声明 open_decisions，不得猜测。`。comment-triggered Run 使用平台本轮 `--parent <触发评论ID>`，否则顶层评论；Windows 中文用 `--content-file` 写 workdir 临时文件发送，发完删除临时文件（`multica issue comment add <issue-id> --parent <id> --content-file <tmp.md>`；无 parent 时省略 `--parent`）。
4. **记录**：`multica squad activity <issue-id> action --reason "准入 eligible，已 @Analysis Agent 进入正式分析"` 一次。
5. **结束并汇报**本轮动作（状态、委派评论、activity）；不重跑准入、不重复派发、不触发其他动作。

## 预算（非闸门）

- 探索 0（仅入口 `delivery next` 与上述动作；不读其他 Skill/契约/`--help`、不 grep、不查 runs/配置/其他 workdir）。
- 总工具 ≤10、模型请求 ≤8、墙钟 ≤45s、tokens ≤300k；到限整理已有事实并明确出口，不降低 Gate/证据要求。

## 失败处理

- 任一命令 FAIL/UNKNOWN：如实报告并停止；不重复发委派评论、不重试未知副作用、不盲写 status；状态更新失败时不得继续派发。
- 委派依据（`author_id`/`tfs-id`）缺失或冲突：停手并报告缺口，走人工/既有异常出口。
