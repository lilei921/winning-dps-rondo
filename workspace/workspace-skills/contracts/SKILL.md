---
name: contracts
description: 本包登记的跨角色冻结契约单一 Owner（分析来源/结论/待定/审批范围、派发事实、收口事实、PR 事实、仓库写隔离、Bug 交付）。正常开工、交付、Gate FAIL 或恢复时，按当前场景指向的契约取读。
---

# contracts

本表登记的契约正文只存本包一份；Analysis 场景契约由 `analysis/references/` 各自持有。其他位置只保留按名指针，默认**不预加载**——只有当前场景明确指向某份契约时才读取。

| 契约 | 何时读 |
| --- | --- |
| `references/analysis-source-contract.md` | 分析来源固定、merge-approved、提交推送与 `root_commit` |
| `references/analysis-conclusion-contract.md` | `conclusion` 六字段、投影阈值、指针形态与读端复核 |
| `references/analysis-open-decisions-contract.md` | 范围歧义判定顺序、进入待定与从待定恢复续跑（含答复快道） |
| `references/analysis-approval-scope-contract.md` | 申报 `approval_scope` 自动批策略 |
| `references/analysis-intake-facts-contract.md` | 准入事实包 `analysis.intake_facts` 与 Change 命名规则 |
| `references/dispatch-facts-contract.md` | 派发、派发恢复与 Human Decision（`dev.dispatch` / `dev.decision`） |
| `references/finalize-facts-contract.md` | 收口 Prepare/Complete、免 PR 路由与摘要 |
| `references/pr-facts-contract.md` | PR 物化事实（`pr_prep` / `current_pr`） |
| `references/repo-write-isolation-contract.md` | 开工分支准备、每任务独占工作树与并发写隔离 |
| `references/bug-delivery-contract.md` | 独立 Bug 的修复证据与 PR 交付 |
| `references/analysis-dispatch-contract.md` | `delivery next` 判 `dispatch_analysis`：Lead 置 in_progress → @Analysis Agent → activity |
| `references/delivery-wait-contract.md` | `delivery next` 判 `wait_human`/`noop`：最小动作集与等待态预算口径（不含 `resume_analysis`） |
规则：

- 契约冲突时以对应文件声明的唯一 Owner 为准；其他位置出现契约全文即为漂移，改为指针。
- 本包契约的引用格式固定为 `` `contracts/references/<file>` ``；发布前校验目标存在且当前 Agent 已绑定 `contracts`。
- 修改本包契约须同步配套实现与消费方指针，不复制正文。
