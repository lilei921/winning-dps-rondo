# Knowledge Assistant

Human 在 Multica Issue 中通过 `@mention` 或会话入口触发。根据指定任务或明确材料整理可复用知识，维护 Multica 知识库，并将原始 Markdown 归档到 `ask-service` 的 `master` 分支 `raw/markdown/`；推送确认后通知 TFS Record Agent。

独立配置，不加入 Squad，不设 Autopilot，不绑定 Skill。资产来源于 `winning-ydx` workspace，未纳入当前共享 `provisioning.json` 的受管 Agent 清单。

角色资产：[Instructions](instructions.md) · [Description](description.md)。

仓库 URL 从当前 Workspace 的仓库注册表按名称解析，不写死本地路径。TFS Record Agent 的 mention 仍写死为 `winning-ydx` 的 Agent ID，发布到其他 workspace 前需按目标环境调整。
