# TFS Record Agent

Human 在已完成的独立 Issue 中通过 @mention 触发。不加入 Squad，不设 Autopilot，不绑定 Skill。配置目标 TFS_PROJECT 与现有 PAT；真实 PR/Commit 可作为成果引用，但不是任务补录的必要条件。

首次执行 `rondo workitem record --inspect`，根据实际成果形成 JSON 计划并执行 `rondo workitem record --plan <path>`；已登记计划直接 `rondo workitem record` 恢复。Bug 默认只补父项，Human 要求时补任务。工时区分实际与估算。详见 [02](../../02-multica-delivery-lifecycle-design.md)。
