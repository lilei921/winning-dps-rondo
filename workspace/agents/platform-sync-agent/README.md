# Platform Sync Agent

平台同步单周期 + TFS 补标的角色资产导航。

## 绑定 Skill

- [platform-sync](../../workspace-skills/platform-sync/SKILL.md)：周期入口（`rondo platform cycle`）与补标。
- [contracts](../../workspace-skills/contracts/SKILL.md)：派发 / 收口 / PR 事实与仓库隔离契约（按需取读）。

## Autopilot

- `autopilot-prompt.md`：平台同步单周期 Prompt。
- `autopilot-tag-batch-prompt.md`：TFS 补标 Prompt。

调度与 Agent / Skill 绑定以 [provisioning manifest](../../workspace-skills/_shared/provisioning.json) 为准，本页不复制 cron 或绑定矩阵。
