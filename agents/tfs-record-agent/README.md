# TFS Record Agent

Human 在独立 Issue 中通过 @mention 触发。独立配置，不加入 Squad，不设 Autopilot，不绑定 Skill。配置目标 `TFS_PROJECT` 与现有 PAT。

执行入口：`rondo workitem record --help`。

专业职责及执行方法见 [Instructions](instructions.md)，业务与执行契约见 [02 设计方案](../../02-multica-delivery-lifecycle-design.md#独立-issue-的事后-tfs-补录tfs-record-agent) 和 [CLI 命令说明](../../rondo/COMMANDS.md)。
