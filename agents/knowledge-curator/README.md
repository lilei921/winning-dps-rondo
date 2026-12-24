# Knowledge Curator

在 Multica Issue 评论区由 Human 通过 `@Knowledge Curator` 主动触发，将当前会话/讨论总结提炼为带草稿标记的 **SOP 流程文档**（`流程文档/`）或模块级 **QA 知识条目**（`知识QA/`）并归档至当前工作区 Multica Docs；在真实成员显式授权后，可按需将定稿导出并跨工作区投递给 `DF-Ingest` 发起知识库 PR 审核。

角色资产：[Instructions](instructions.md) · [Description](description.md)。

定位与边界：

- 独立受管 Agent，不属于 Delivery Squad，不配置 Autopilot。
- 当前 [Manifest](../../workspace-config/provisioning.json) 不绑定外部 Skill，不绑定 MCP，设置 `tfs_env: false`（不注入 TFS 凭据）。
- 默认仅基于当前上下文整理并写入当前工作区 Multica Docs；不访问业务 Git 仓库，不修改研发 Issue 状态，不创建或变更 OpenSpec / TFS 对象。
- **可选 `DF-Ingest` 跨区投递配置**（通过目标知识库工作区的官方 Autopilot Webhook 接收，按需写入对应工作区 `Knowledge Curator` 的 `custom_env`，不硬编码入仓、不存放个人 PAT；未配置时自动关闭投递功能）：
  - `DF_INGEST_WEBHOOK_URL`（必填）：目标工作区（如 `winning-df-ask`）为 `DF-Ingest` 创建的官方 Autopilot Webhook URL；
  - `DF_INGEST_WORKSPACE_SLUG`（可选）：目标工作区 slug，用于汇报投递去向。

仓内配置以 Manifest 为准，远端发布和实际运行结果需分别通过 `rondo workspace provision` 与回读验证。
