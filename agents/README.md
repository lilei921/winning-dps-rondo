# Agent 配置

本目录维护 Multica Agent 的角色资产。职责与执行边界在各 Agent 的 `instructions.md` 中定义；专业方法由绑定的 [Skills](../skills/README.md) 提供，Squad 协作规则见 [squads/](../squads/README.md)。

## 当前受管 Agent

以下清单与 [provisioning.json](../workspace-config/provisioning.json) 的 `agents` 对应；实际 Workspace 状态需通过 Rondo 回读确认。

| Agent | 定位 | 文件 |
| --- | --- | --- |
| Delivery Lead | 交付协调、阶段交接和异常处理 | [README](delivery-lead/README.md) · [Instructions](delivery-lead/instructions.md) · [Description](delivery-lead/description.md) |
| Wayfinder Agent | Work Item 准入评估与受控移交 | [README](wayfinder-agent/README.md) · [Instructions](wayfinder-agent/instructions.md) · [Description](wayfinder-agent/description.md) |
| Workitem Analyst | 现有功能需求与问题分析、OpenSpec Change 准备 | [README](workitem-analyst/README.md) · [Instructions](workitem-analyst/instructions.md) · [Description](workitem-analyst/description.md) |
| Feature Agent | 新增功能需求探索、人机协同设计及 OpenSpec Change 准备 | [README](feature-agent/README.md) · [Instructions](feature-agent/instructions.md) · [Description](feature-agent/description.md) |
| Engineer | 已批准 Change 的完整开发、验证和 PR 交付 | [README](engineer/README.md) · [Instructions](engineer/instructions.md) · [Description](engineer/description.md) |
| Issue Replay Agent | 按人工提及发布当前 Issue 的跨 Runtime 脱敏回放 | [README](issue-replay-agent/README.md) · [Instructions](issue-replay-agent/instructions.md) · [Description](issue-replay-agent/description.md) |
| WxP Build Agent | 按 Issue 评论中的 @mention 打包 WxP 工程并回报制品名 | [README](wxp-build-agent/README.md) · [Instructions](wxp-build-agent/instructions.md) · [Description](wxp-build-agent/description.md) |
| WxP Deploy Agent | 按应用或包名定位配置的测试实例，优先 WxP，提交前按条件降级 SSH | [README](wxp-deploy-agent/README.md) · [Instructions](wxp-deploy-agent/instructions.md) · [Description](wxp-deploy-agent/description.md) |
| Bug Fix Agent | Bug 诊断、修复、验证与 PR 交付 | [README](bug-fix-agent/README.md) · [Instructions](bug-fix-agent/instructions.md) · [Description](bug-fix-agent/description.md) |
| System-Architect | 架构设计与技术方案评估 | [README](system-architect/README.md) · [Instructions](system-architect/instructions.md) · [Description](system-architect/description.md) |
| Performance-Engineer | 性能瓶颈诊断与调优建议 | [README](performance-engineer/README.md) · [Instructions](performance-engineer/instructions.md) · [Description](performance-engineer/description.md) |
| Bug-Analyst | Bug 根因分析与修复方案 | [README](bug-analyst/README.md) · [Instructions](bug-analyst/instructions.md) · [Description](bug-analyst/description.md) |
| Data-Engineer | 数据需求可行性分析与数据方案设计 | [README](data-engineer/README.md) · [Instructions](data-engineer/instructions.md) · [Description](data-engineer/description.md) |
| TFS Sync Agent | TFS Work Item 与 Multica Issue 同步 | [README](tfs-sync-agent/README.md) · [Instructions](tfs-sync-agent/instructions.md) · [Autopilot Prompt](tfs-sync-agent/autopilot-prompt.md) |
| PR Status Sync Agent | PR 状态同步与符合条件的 Issue 收口 | [README](pr-status-sync-agent/README.md) · [Instructions](pr-status-sync-agent/instructions.md) · [Autopilot Prompt](pr-status-sync-agent/autopilot-prompt.md) |
| Keeper | Workspace 主备 Runtime 自动协调 | [Instructions](keeper-agent/instructions.md) · [Description](keeper-agent/description.md) · [Autopilot Prompt](keeper-agent/autopilot-prompt.md) |
| Knowledge Curator | 将 Issue 会话讨论提炼整理为草稿 SOP / 模块级 QA 并归档至 Multica Docs（按需经 Webhook 投递 DF-Ingest） | [README](knowledge-curator/README.md) · [Instructions](knowledge-curator/instructions.md) · [Description](knowledge-curator/description.md) |
| Knowledge Assistant | 根据指定任务或材料提炼可复用知识，维护 Multica 知识文档并归档原始 Markdown | [README](knowledge-assistant/README.md) · [Instructions](knowledge-assistant/instructions.md) · [Description](knowledge-assistant/description.md) |

## 保留但不受管

[Backend Engineer](backend-engineer/README.md)、[Frontend Engineer](frontend-engineer/README.md) 的源码仍在仓库中，但不在当前 `agents` 或 Squad 成员清单中。现行 Requirement 研发由统一的 Engineer 承担。

## 文件与发布

| 文件 | 职责 |
| --- | --- |
| `description.md` | Agent 展示简介 |
| `instructions.md` | 长期职责、执行边界与交付约定 |
| `autopilot-prompt.md` | Autopilot 任务入口（仅适用 Agent） |
| `README.md` | 本地资产说明 |

Agent 名称、Skill / MCP 绑定、Squad 和 Autopilot 配置以 [workspace-config/provisioning.json](../workspace-config/provisioning.json) 为唯一维护入口；Workspace 对象 ID 在 [workspace-config/workspaces/](../workspace-config/workspaces/) 中维护。

修改角色资产后，通过 `rondo workspace provision --workspace <name>` 更新受管配置，按需通过 `rondo workspace sync --workspace <name>` 同步 Skill。Provision 不会自动删除远端未受管 Agent；仓内配置不等于实际部署状态。

编写原则参见 [01 统一设计规范](../01-multica-openspec-design-guideline.md)，不在本目录另设评审规则。
