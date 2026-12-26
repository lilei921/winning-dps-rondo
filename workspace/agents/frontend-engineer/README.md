# Frontend Engineer 配置资产

Delivery Squad 的专业实现成员。长期职责以 [Instructions](instructions.md) 为准；展示文案见 [Description](description.md)。

## 执行方法

- [engineering](../../workspace-skills/engineering/SKILL.md)：开工 / 工程闭环 / 收尾入口与领域 references。
- [contracts](../../workspace-skills/contracts/SKILL.md)：写隔离、PR 事实等冻结契约（按需取读）。

Agent 的 Skill 绑定和 Squad 成员配置唯一来源为 [provisioning.json](../../workspace-skills/_shared/provisioning.json)；本页不维护复制的绑定 ID 或历史 Runtime 快照。

平台对象通过 `rondo workspace provision --workspace <name>` 发布与回读；Skill 内容通过 `rondo workspace sync --workspace <name>` 同步。
