# 团队知识

`knowledge/` 维护成员和 Agent 共同使用的长期知识。需要统一下发的内容在这里评审和修订。Multica Doc 自动分发与 Agent 引用仍在设计中，详见[分发方案](../Multica-Doc-团队知识共享与Agent引用方案.md)。

## 选择目录

一篇文档一个主题，路径为 `knowledge/<scope>/<category>/<topic>.md`。

| 路径段 | 约定 |
| --- | --- |
| `scope` | `shared` 面向全部受管 Workspace。团队专用知识使用 [workspace_groups](../workspace-config/provisioning.json) 中的组名，如 `df`、`bi` |
| `category` | `rules` 存放团队规则，`business` 存放业务知识，`environment` 存放环境准备说明 |
| `topic` | 用简短的英文文件名描述主题，例如 `development.md` |

例如，公共术语表放在 `knowledge/shared/business/glossary.md`，DF 开发环境说明放在 `knowledge/df/environment/development.md`，BI 权限规则放在 `knowledge/bi/rules/permissions.md`。

## 编写与评审

- 发布范围和分类只由路径决定。跨目录移动时检查可见范围，保留原文档的 `key`，避免在同一 Workspace 重复建 Doc。
- 使用 UTF-8、LF、无 BOM 的 Markdown。按[分发方案第 4.3 节](../Multica-Doc-团队知识共享与Agent引用方案.md#43-markdown-front-matter)填写文档信息。新文档从 `draft` 开始，评审时核实适用范围、依据和负责人。
- 只记录凭据的安全获取方式。示例使用占位符，避免写入真实凭据、个人信息或现场敏感参数。
- 只有约定路径下的主题 Markdown 参与发布。`README.md`、模板和测试样例不参与发布。

## 内容归属

| 内容 | 维护位置 |
| --- | --- |
| 团队共同使用的业务口径、协作约定、环境前提 | `knowledge/` |
| 可复用的执行步骤、单个 Skill 专用的接口资料 | [skills/](../skills/README.md) 中的 `SKILL.md` 或对应的 `references/` |
| Rondo 工程设计与使用说明 | 对应的[设计文档](../README.md#设计文档)或组件 README |
| 个人笔记和临时 Issue 总结 | 个人 Workspace，确定需要团队共享后再提交评审 |
| 已由专业知识库维护的 Wiki、案例与原始材料 | 保留在原知识库，如 `winning-df-ask-service`，按需引用 |
