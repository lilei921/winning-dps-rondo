# 团队知识库编写与迁移说明

本目录保存需要统一评审、按需发布到 Multica Doc 的长期团队知识。当前文档均为**迁移草稿**，尚未成为强制规范，也未发布到任何 Workspace。

总体发布模型见 [Multica Doc 团队知识共享与 Agent 引用方案](../../Multica-Doc-团队知识共享与Agent引用方案.md)。

## 目录职责

```text
team-knowledge/
├── shared/                         # 跨团队通用原则
│   └── rules/
└── teams/
    └── df/                         # 仅适用于 DF 团队
        ├── rules/                  # 架构、测试、SQL、前端规范
        └── environment/            # 环境准备和验证说明
```

- `shared/` 使用 `audience.groups: ["*"]`。
- `teams/df/` 使用 `audience.groups: ["df"]`，不得发布到 BI Workspace。
- 个人笔记、临时分析和未评审经验不进入本目录。
- 本 `README.md` 只说明维护方法，不参与 Multica Doc 发布。

## 文档格式

受管文档使用 UTF-8、LF、无 BOM 的 Markdown，并包含 YAML front matter：

```yaml
---
key: df.example-topic
title: "示例主题"
audience:
  groups: ["df"]
category: rules
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["明确适用的仓库或模块"]
  versions: ["以目标仓库受版本控制的工程配置为准"]
consumers:
  - agent: Engineer
    when: "执行与该主题相关的任务时"
    required: true
source:
  repository: winning-platform-monorepo
  path: docs/conventions/example.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---
```

| 字段 | 说明 |
| --- | --- |
| `key` | 稳定逻辑键；共享文档使用 `shared.<topic>`，DF 文档使用 `df.<topic>` |
| `audience.groups` | 发布团队；不在这里重复登记人员或 Workspace |
| `category` | `rules`、`business` 或 `environment` |
| `status` | `draft` / `active` / `deprecated`；当前迁移文档均为 `draft` |
| `owner` | 负责评审和维护的团队角色 |
| `reviewed_at` | 转为 `active` 前必须补充的真实评审日期 |
| `applies_to` | 产品、仓库或模块范围及版本依据；不得把单一项目基线泛化到所有项目 |
| `consumers` | 后续 Agent 按需读取的条件，不表示当前已自动注入或绑定 |
| `source` | 迁移来源仓库、相对路径和 Commit，用于追溯，不表示目标仓已验证 |

## 当前迁移映射

来源基线：`winning-platform-monorepo@71d3ea38007f922d74263bbcb2e45dffc4b98673`，源目录 `docs/conventions/`。

| 源文件 | 当前处理 |
| --- | --- |
| `convention-contract.md` | 拆分为共享工程原则和 DF 后端架构规范；未照搬 Git 和固定流程契约 |
| `sql-conventions.md` | 迁移目录、命名和方言分层规则，移除历史待办与失效链接 |
| `testing.md` | 保留 JUnit 5、断言和测试数据规则，校准统一覆盖率与 TDD 要求 |
| `frontend-testing.md` | 保留 Vue 2/Jest、Mock 和断言规则 |
| `design-convention.md` | 保留 Design Tokens、布局和样式工程化规则 |
| `rondo-env.md` | 作为 DF 环境准备入口，不将工具改写为当前仓库的 Rondo CLI |
| `backend-runtime.md` | 保留 Maven 项目候选基线和真实操作边界，等待重新验证 |
| `frontend-runtime.md` | 保留 Node/pnpm 项目候选基线和真实操作边界，等待重新验证 |
| `overview.md` | 由本 README 替代，不复制原状态清单 |
| `agent-authoring.md` | 不迁移；当前仓库 `01-multica-openspec-design-guideline.md` 已承担该规则权威 |

## 草稿转正式的条件

1. DF Owner 核对规则是否仍适用于目标仓库和当前版本。
2. 测试覆盖率、TDD、CI 检查等硬约束有明确批准及真实执行入口。
3. PostgreSQL 与 MySQL 5.7 的要求按实际用途区分，不形成相互矛盾的通用约束。
4. 环境命令在目标操作系统和目标项目重新验证，记录实际结果与未完成项。
5. 清理本机路径、个人配置、敏感信息、失效链接和无依据的验证结论。
6. 明确迁移后的唯一权威位置；原项目规范尚未调整前，本目录草稿不反向覆盖原规则。
7. 转为 `active` 后，才允许进入 Multica Doc 发布和 Agent 引用配置。
