---
key: df.sql-conventions
title: "DF SQL 目录与命名规范"
audience:
  groups: ["df"]
category: rules
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["采用 SQL 随业务子仓维护方式的 DF 后端仓库"]
  versions: ["以目标仓库数据库支持矩阵和现有目录为准"]
consumers:
  - agent: Engineer
    when: "新增或修改 DF DDL、DML、升级或查询脚本时"
    required: true
  - agent: Bug Fix Agent
    when: "修复涉及 DF SQL 脚本的问题时"
    required: true
  - agent: Workitem Analyst
    when: "设计涉及 DF 数据库脚本交付的变更时"
    required: false
source:
  repository: winning-platform-monorepo
  path: docs/conventions/sql-conventions.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---

> 迁移草稿：目录规则来自源项目，具体模块接入范围和数据库方言仍需按目标仓库核实。

## 核心原则

1. **子仓自治**：SQL 随业务放在对应子仓，不在工程根仓堆积业务 SQL。
2. **用途分层**：按 `catalog`、`schema`、`upgrade`、`devops`、`query` 分类。
3. **日期命名**：增量升级和运维脚本使用 `yyyy-MM-dd-desc.sql`。
4. **主库优先**：PostgreSQL 主库脚本放在对应用途目录的根层级；MySQL、H2 等方言放子目录。
5. **档案驱动**：`catalog/tables.md` 维护表用途、关系和必要说明，作为理解数据模型的入口之一。
6. **脚本不等于执行授权**：生成脚本不代表可以直接在开发库、测试库或生产库执行。

## 推荐目录

```text
winning-dps-df-<module>/
└── sql/
    ├── catalog/
    │   └── tables.md
    ├── schema/
    │   ├── <module>_full.sql
    │   ├── mysql/
    │   │   └── <module>_full.sql
    │   └── h2/
    │       └── <module>_full.sql
    ├── upgrade/
    │   └── yyyy-MM-dd-desc.sql
    ├── devops/
    │   └── yyyy-MM-dd-desc.sql
    └── query/
        └── desc.sql
```

第三方组件或注册中心脚本可在 `schema/` 下按实际组件划分子目录，但不能为尚未接入的组件预建空体系。

## 命名规则

| 类型 | 格式 | 示例 |
| --- | --- | --- |
| 表目录 | `tables.md` | `tables.md` |
| 全量建表 | `<module>_full.sql` | `dataintegration_full.sql` |
| 增量升级 | `yyyy-MM-dd-desc.sql` | `2026-04-30-create-etl-job-share.sql` |
| 运维脚本 | `yyyy-MM-dd-desc.sql` | `2026-05-01-log-cleanup.sql` |
| 查询脚本 | `desc.sql` | `select-df.sql` |

日期表示脚本所属变更日期，不伪造未发生的执行日期。描述使用简短、可读的小写英文和连字符。

## 方言与注释

- PostgreSQL 建表脚本中，关键表和字段按项目要求使用 `COMMENT ON` 补充业务说明：

```sql
COMMENT ON COLUMN table_name.column_name IS '字段说明';
```

- `COMMENT ON` 示例属于 PostgreSQL 方言，不能直接当作 MySQL/H2 通用语法。
- MySQL 5.7 兼容要求只适用于明确声明该支持目标的脚本或测试，不与 PostgreSQL 主库规则混为一谈。
- 方言版本差异、保留字、索引和类型转换必须按目标数据库实际验证。

## 变更与安全

- 增量升级脚本写清适用版本、前置状态、执行顺序、验证和必要回滚说明。
- 运维和补数脚本必须包含适用条件、影响范围、备份或保护措施，不使用真实现场敏感数据作为通用示例。
- 查询脚本默认只读；包含 `UPDATE`、`DELETE`、DDL 或权限操作时，不得伪装成查询脚本。
- 禁止未经授权执行删除表、索引、视图、清空数据或其他不可逆操作。
- 脚本交付后仍需按目标环境要求评审和验证，不能仅凭语法检查声明可安全执行。
