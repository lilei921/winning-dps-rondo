# Multica Agent 配置资产

本目录维护 Multica Agent 的角色说明、长期执行指令与 Autopilot Prompt。协作配置见 [Squad 索引](../squads/README.md)，执行方法见 [Workspace Skill 索引](../workspace-skills/README.md)。

本页按 2026-12-16 轮次优化重构后的仓内源文件与 [provisioning manifest](../workspace-skills/_shared/provisioning.json) 整理，仅提供导航；不代表目标 Workspace 已发布或完成验收。

## Agent 索引

| Agent | 定位 | 配置入口 |
| --- | --- | --- |
| Delivery Lead | Delivery Squad Leader，负责派发、对账、收口与跨角色异常。 | [说明](delivery-lead/README.md) · [Description](delivery-lead/description.md) · [Instructions](delivery-lead/instructions.md) |
| Analysis Agent | Delivery Squad 成员，另有独立 Intake + 分析触发路径：准入评估、需求与 Bug 分析、OpenSpec 研发准备。 | [说明](analysis-agent/README.md) · [Description](analysis-agent/description.md) · [Instructions](analysis-agent/instructions.md) |
| Backend Engineer | 在批准范围内完成后端实现、验证、审查与研发证据交付。 | [说明](backend-engineer/README.md) · [Description](backend-engineer/description.md) · [Instructions](backend-engineer/instructions.md) |
| Frontend Engineer | 在批准范围内完成前端实现、本地及必要浏览器验证与研发证据交付。 | [说明](frontend-engineer/README.md) · [Description](frontend-engineer/description.md) · [Instructions](frontend-engineer/instructions.md) |
| Bug Fix Agent | Squad 外的独立 Bug 修复：诊断、修复、验证与 PR 交付。 | [说明](bug-fix-agent/README.md) · [Description](bug-fix-agent/description.md) · [Instructions](bug-fix-agent/instructions.md) |
| Platform Sync Agent | Squad 外的 Autopilot 适配器：平台同步单周期 + 晚间 TFS 补标。 | [说明](platform-sync-agent/README.md) · [Description](platform-sync-agent/description.md) · [Instructions](platform-sync-agent/instructions.md) · [Prompt](platform-sync-agent/autopilot-prompt.md) · [补标 Prompt](platform-sync-agent/autopilot-tag-batch-prompt.md) |

当前 manifest 登记上述 6 个 Agent（重构前 8 个：Wayfinder Agent + Workitem Analyst 合并为 Analysis Agent，TFS Sync Agent + PR Status Sync Agent 合并为 Platform Sync Agent）。Flink Engineer、Verify Agent 尚未登记；其他文档中的角色描述不等于已完成注册。

## 文件职责与配置来源

| 文件 | 用途 |
| --- | --- |
| `<agent>/description.md` | 平台展示用的角色简介。 |
| `<agent>/instructions.md` | Agent 的长期职责、边界、原则与交付要求（≤25 行）。 |
| `<agent>/autopilot-prompt.md` | Autopilot 触发时使用的任务提示词，仅相关 Agent 提供。 |
| `<agent>/README.md` | 角色资产说明及注册、维护记录。 |
| [_shared/review-checklist.md](_shared/review-checklist.md) | Agent / Skill 资产评审清单。 |

Agent 名称、可见性、Skill 绑定及 Squad 关系由 [provisioning.json](../workspace-skills/_shared/provisioning.json) 维护，本页不另设绑定矩阵。全部 6 个 Agent 均绑定 `contracts`；跨角色契约只从该包按名取读。Workspace 的对象 ID 映射见 [_shared/workspaces/](../workspace-skills/_shared/workspaces)，远端实际状态需回读核实。

## 维护与发布入口

- 修改职责与边界时编辑对应 `instructions.md`；执行方法及其契约在绑定 Skill 中维护。
- 新增 Agent 或调整绑定时同步修改 manifest；更新本页的配置入口。
- 内容质量按 [docs 文档索引](../../docs/README.md) 和 [评审清单](_shared/review-checklist.md) 核对。
- Agent、Squad、Autopilot 配置通过 `rondo workspace provision --workspace <name>` 收敛；Skill 内容使用 `rondo workspace sync`。文档入口见 [docs 文档索引](../../docs/README.md)，具体行为以 `rondo` 实现为准。

规范性契约引用 `contracts` Skill 的 `references/` 或 `rondo` 实现；设计文档仅作语义背景，现行入口以 docs 索引为准。
