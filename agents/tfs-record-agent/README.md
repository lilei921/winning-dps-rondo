# TFS Record Agent

Human 在独立 Issue 中通过 @mention 触发，准入条件由 Rondo CLI 校验。不加入 Squad，不设 Autopilot，不绑定 Skill。配置目标 TFS_PROJECT 与现有 PAT；由当前 PAT 对应账号统一指派新建需求和任务；每项任务必须关联真实独占 Commit，无可用 Commit 不创建工作项。

首次执行 `rondo workitem record --inspect`，根据实际成果形成 JSON 计划并执行 `rondo workitem record --plan <path>`；已登记计划直接 `rondo workitem record` 恢复。仅补录需求及其子任务。工时区分实际与估算。详见 [02](../../02-multica-delivery-lifecycle-design.md)。
