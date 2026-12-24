# 团队知识

`knowledge/` 维护成员和 Agent 共同使用的长期知识。需要统一下发的内容在这里评审和修订。Multica Doc 自动分发与 Agent 引用仍在设计中，详见[分发方案](../Multica-Doc-团队知识共享与Agent引用方案.md)。

[查看迁移文档索引](#迁移文档索引)

## 选择目录

一篇文档一个主题，路径为 `knowledge/<scope>/<category>/<topic>.md`。

| 路径段 | 约定 |
| --- | --- |
| `scope` | `shared` 面向全部受管 Workspace。团队专用知识使用 [workspace_groups](../workspace-config/provisioning.json) 中的组名，如 `df`、`bi` |
| `category` | `rules` 存放团队规则，`business` 存放业务知识，`environment` 存放环境准备说明 |
| `topic` | 用简短的英文文件名描述主题，例如 `backend-testing.md` |

例如，公共术语表放在 `knowledge/shared/business/glossary.md`，DF 开发环境说明见[环境准备入口](df/environment/overview.md)，BI 权限规则放在 `knowledge/bi/rules/permissions.md`。

## 编写与评审

- 发布范围和分类只由路径决定。跨目录移动时检查可见范围，保留原文档的 `key`，避免在同一 Workspace 重复建 Doc。
- 使用 UTF-8、LF、无 BOM 的 Markdown。按[分发方案第 4.3 节](../Multica-Doc-团队知识共享与Agent引用方案.md#43-markdown-front-matter)填写文档信息。新文档从 `draft` 开始，评审时核实适用范围、依据和负责人。
- 用 `applies_to` 描述产品、项目或模块及版本边界。Agent 根据任务选择知识，必须读取的条件由对应角色的 Instructions 维护。
- 只记录凭据的安全获取方式。示例使用占位符，避免写入真实凭据、个人信息或现场敏感参数。
- 只有约定路径下的主题 Markdown 参与发布。`README.md`、模板和测试样例不参与发布。

## 引用其他知识

在主题正文里使用目标文档的稳定键，例如 `[DF SQL 目录与命名规范](knowledge:df.sql-conventions)`。这是仓内逻辑引用，GitHub 阅读时可通过[本页索引](#迁移文档索引)打开原文。发布工具将按目标 Workspace 解析为 Multica Doc 链接。代码示例中的文本保持原样。

草稿可引用同一批待评审的草稿。正式发布前，引用目标必须在该 Workspace 内生效且可读。共享知识应只引用共享知识，团队知识可引用本团队或共享知识。

## 内容归属

| 内容 | 维护位置 |
| --- | --- |
| 团队共同使用的业务口径、协作约定、环境前提 | `knowledge/` |
| 可复用的执行步骤、单个 Skill 专用的接口资料 | [skills/](../skills/README.md) 中的 `SKILL.md` 或对应的 `references/` |
| Rondo 工程设计与使用说明 | 对应的[设计文档](../README.md#设计文档)或组件 README |
| 个人笔记和临时 Issue 总结 | 个人 Workspace，确定需要团队共享后再提交评审 |
| 已由专业知识库维护的 Wiki、案例与原始材料 | 保留在原知识库，如 `winning-df-ask-service`，按需引用 |

## 迁移文档索引

这批文档来自 `winning-platform-monorepo` 的 `docs/conventions/`，基线为 `71d3ea38007f922d74263bbcb2e45dffc4b98673`。各篇的 `source` 记录原始出处，评审状态以各篇的 `status` 为准。此表用于仓内追溯。各 Workspace 的团队知识索引将由发布工具按可见范围生成，只收录已核验的 `active` 文档。

| 源文件 | 维护位置 | 整理说明 |
| --- | --- | --- |
| `convention-contract.md` | [通用工程实现原则](shared/rules/engineering-principles.md)、[DF 后端架构与实现规范](df/rules/backend-architecture.md) | 只提取跨团队原则与 DF 架构要求，Git 和交付流程沿用现行工程契约 |
| `sql-conventions.md` | [DF SQL 目录与命名规范](df/rules/sql-conventions.md) | 按目录、命名和数据库方言分层整理 |
| `testing.md` | [DF 后端测试规范](df/rules/backend-testing.md) | 保留 JUnit 5、断言和测试数据规则，校准统一覆盖率与 TDD 要求 |
| `frontend-testing.md` | [DF 前端测试规范](df/rules/frontend-testing.md) | 保留 Vue 2/Jest、Mock 和断言规则 |
| `design-convention.md` | [DF 前端设计规范](df/rules/frontend-design.md) | 保留 Design Tokens、布局和样式工程化规则 |
| `rondo-env.md` | [DF 项目环境准备入口](df/environment/overview.md) | 环境准备工具为源项目的 `rondo-env`，与 Rondo CLI 分开使用 |
| `backend-runtime.md` | [DF Maven 后端环境准备](df/environment/backend-runtime.md) | 保留 Maven 项目候选基线和真实操作边界，等待重新验证 |
| `frontend-runtime.md` | [DF Node 前端环境准备与验证](df/environment/frontend-runtime.md) | 保留 Node/pnpm 项目候选基线和真实操作边界，等待重新验证 |
| `overview.md` | 本页索引 | 只保留当前文档入口 |
| `agent-authoring.md` | [统一设计规范](../01-multica-openspec-design-guideline.md) | Agent 编写规范由 01 维护 |

### 迁移草稿转正式前的核对项

- 由相应负责人核对目标仓库、模块和版本，确认规则的唯一维护位置。评审完成前，继续沿用目标项目已生效的规范。
- 核实测试覆盖率、TDD 和 CI 硬性要求的批准依据与实际检查入口。按用途分别确认 PostgreSQL 和 MySQL 5.7 的适用范围。
- 在目标操作系统和项目中复核环境命令，记录实际结果与未完成项。清理本机路径、个人配置、敏感信息、失效链接和未经证实的结论。
- 评审通过后移除正文中的草稿提示，保留尚未验证的适用边界，填写实际评审日期 `reviewed_at`，再将状态改为 `active`。
