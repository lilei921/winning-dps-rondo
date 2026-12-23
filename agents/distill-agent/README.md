# Distill Agent

在 Multica Issue 评论区由 Human 通过 `@Distill Agent` 主动触发，将已有讨论提炼为带草稿标记的 **SOP 流程文档**（`流程文档/`）或模块级 **QA 知识条目**（`知识QA/`）并归档至当前工作区 Multica Docs。

角色资产：[Instructions](instructions.md) · [Description](description.md)。

定位与边界：

- 独立受管 Agent，不属于 Delivery Squad，不配置 Autopilot。
- 当前 [Manifest](../../workspace-config/provisioning.json) 不绑定外部 Skill，不绑定 MCP，设置 `tfs_env: false`（不注入 TFS 凭据）。
- 仅基于当前上下文整理并写入 Multica Docs；不访问业务 Git 仓库，不修改研发 Issue 状态，不创建或变更 OpenSpec / TFS 对象。

仓内配置以 Manifest 为准，远端发布和实际运行结果需分别通过 `rondo workspace provision` 与回读验证。
