# Delivery Wait 契约（`wait_human` / `noop`）

本文件由 contracts 维护，是 `rondo delivery next` 返回 `action=wait_human` 或 `noop` 时 Delivery Lead 最小动作集与等待态预算的唯一权威；不替代任何 Gate、证据或人工审批门。

## 适用

- `rondo delivery next --config "<config-path>" --issue <KEY>` 输出 `action=wait_human`（分析待批、`blocked`、`open_decisions_pending`、`pr.abandoned` 等）或 `action=noop`（含 `done` 无残留、已有 active 派发、独立 Bug 等）。
- 等待态语义=本轮无 Lead 确定性动作；不得展开明细探索或绕过等待门。
- 不含 `resume_analysis`（`todo + analysis.open_decisions_pending` 按 `analysis-open-decisions-contract.md` 待定恢复段执行，不走本最小动作集）。

## 最小动作集（仅此）

1. **不再探索**：探索 0（唯一读命令为入口 `delivery next`）；不读 Skill/契约/`--help`、不 grep、不查 runs/配置/其他工作区、不复读已读内容。
2. **回复（仅 comment-triggered）**：仅当平台本轮给出 `--parent <触发评论ID>` 时，在触发线程回复 1 条简短状态（1–3 行：`reason` 事实 + 正等待的 Human 动作），用 `multica issue comment add <issue-id> --parent <触发评论ID> --content-file <tmp.md>` 写入 workdir 临时文件发送后删除；非 comment-triggered（无触发线程）不主动发评论，不新开顶层评论。
3. **记录**：`multica squad activity <issue-id> no_action --reason "<wait_human/noop 原因>"` 一次；等待态统一用 `no_action`，不用 `action`。
4. **结束**：汇报结果并结束，不触发其他动作、不新增其他写入。

**最小动作模板（P2-1）**：`delivery next` 已给出 `action/reason/blocked_by` 后，回复与 `squad activity` 可合并为**单次 Bash**完成（`--content-stdin`/heredoc 发评论；仅 comment-triggered 带 `--parent`；临时内容同轮清理；失败保留原始输出按契约停手）；不要求每轮重读本契约正文（Skill 已加载入口，语义不确定时才读）。

## 预算（非闸门）

- 探索 0（仅入口 `delivery next` 1 次）；含必做回复与 activity 的总工具数 ≤5（`delivery next` 1 + 回复写/发 ≤2 + activity 1，留 1 余量）、墙钟 ≤45s、tokens ≤500k。
- 旧「≤3 次工具」口径未计入必做回复与 activity，以本契约为准；预算不降低任何 Gate、证据或审批门。

## 失败处理

- `delivery next` FAIL/UNKNOWN：如实报告并停止，不猜测状态、不重放未知副作用；回复/activity 失败按返回原样报告，不重复发送。
