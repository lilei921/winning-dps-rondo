# TFS Record Agent

Human 在已完成的独立 Issue 中通过 @mention 触发，例如：`@TFS Record Agent 补录 TFS 需求、任务及工时，研发人 DOMAIN\\user。` 不加入 Squad，不设 Autopilot，不绑定 Skill。使用当前 TFS_PROJECT / PAT 配置；已有 PR 未登记时提供真实 TFS PR URL；无 PR 的直接交付使用真实 TFS Commit URL。

执行 `rondo workitem record --inspect`，复用已有计划或准备 JSON 后执行 `rondo workitem record --plan <path>`。需求任务须具备真实业务 Commit；Bug 默认只补父项。首次计划中的 `assigned_to` 为已核实 TFS 身份。工时为估算回填。方案见 [02](../../02-multica-delivery-lifecycle-design.md)。
