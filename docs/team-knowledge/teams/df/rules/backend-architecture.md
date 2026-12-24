---
key: df.backend-architecture
title: "DF 后端架构与实现规范"
audience:
  groups: ["df"]
category: rules
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["winning-platform-monorepo 内采用相应 Java/Spring 架构的后端子仓"]
  versions: ["以目标仓库当前工程配置和已批准变更为准"]
consumers:
  - agent: Engineer
    when: "修改 DF 后端代码、接口或公共模块时"
    required: true
  - agent: Bug Fix Agent
    when: "修复 DF 后端问题或修改公共模块时"
    required: true
  - agent: Workitem Analyst
    when: "分析涉及 DF 后端架构边界的工程变更时"
    required: false
source:
  repository: winning-platform-monorepo
  path: docs/conventions/convention-contract.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---

> 迁移草稿：源规则尚未逐项核对当前子仓实现与 CI 配置，不作为已验证的自动检查清单。

## 架构边界

1. `winning-dps-df-common` 已稳定公共接口不得随意修改；确需变更时，先分析调用方、兼容策略和影响范围，并按工程流程获得批准。
2. 禁止跨服务直接引用非 Common 模块的业务类；服务间通信遵循目标项目现有 RPC/HTTP 机制。
3. RPC 是否同时支持 Nacos 服务发现和原生直连，以目标项目现有契约和已批准设计为准；不为无此能力的项目强行增加双模式。
4. 修改 Common 后，后续服务开发前按目标项目构建要求安装或发布到正确的本地依赖仓库；该 `mvn install` 与环境工具的依赖预取不是同一操作。
5. 不在根仓提交各业务子仓的实现代码，SQL、配置和业务文档随所属子仓维护。

## 后端实现规则

| 规则 | 当前迁移口径 | 落实方式 |
| --- | --- | --- |
| 对象转换 | 已采用 MapStruct 的模块不得新增 `BeanUtils.copyProperties` 替代路径 | 核对模块现有依赖和检查规则 |
| 嵌套深度 | `if/for/while/try` 嵌套原则上不超过 4 层；复杂逻辑优先拆分 | 静态检查或 Review |
| 函数与文件规模 | 源规则的 150 行函数、1500 行文件作为风险信号，不作为未批准的统一硬 Gate | Review 结合可维护性判断 |
| 资源超时 | 外部资源和网络调用必须设置与业务相适应的超时 | 代码检查和测试 |
| 依赖 | 禁止未声明依赖 | Maven 构建与依赖分析 |
| 命名 | 禁止拼音和无意义缩写 | Review，已有检查可复用 |
| Java 风格 | 遵循目标仓库已配置的 Google Java Style/Spotless 等规则 | 仅在实际配置后声称自动执行 |
| 固定值 | 业务固定值和复用值合理抽取常量或枚举 | Review，不机械处理所有字面量 |

源文档声称的 Checkstyle、PMD、Spotless、Graph 和 CI 检查，必须逐项核实目标仓库后才能写成机器 Gate。

## API 与接口契约

- 新增 API 遵循目标服务现有 REST 风格、统一响应结构和异常协议，不另建返回结构。
- 接口路径、DTO/Entity 和错误语义先满足真实调用方需求，避免为假想调用方堆积无依据字段。
- 修改接口时评估兼容性、路由、Nacos/Nginx 配置和调用方影响；仅修改代码不代表链路可达。
- 前端交互或 RPC 实体属于跨方契约，需人工审查其字段、兼容性和序列化影响。

## 异常、日志与资源

- 业务异常使用目标项目统一异常类型，不在 Controller 中无意义捕获后吞掉。
- 关键业务入口、结果和异常按项目日志规范记录，禁止输出敏感参数或凭据。
- 外部调用设置超时并处理失败路径；不得因未设置超时导致线程无限阻塞。
- 缓存优先沿用目标项目已验证方案。源项目对 Ehcache 的偏好不自动扩展为所有新项目的强制选型。

## 数据库变更边界

- 涉及物理表、索引或视图时，脚本放在对应业务子仓，目录和命名遵守知识键 `df.sql-conventions`。
- PostgreSQL 是源项目主库 DDL 基线；其他方言按目标仓库数据库支持矩阵维护，不能要求所有脚本无条件兼容所有数据库。
- DDL/DML 的生成不等于获准执行。执行数据修改、权限或破坏性操作前必须遵守授权、备份和确认要求。
- 不自动执行删除表、索引或视图等破坏性操作。

## 开发顺序与审查

- 开发顺序以已批准 `tasks.md` 和真实依赖为准，不强制所有任务套用固定模板。
- 通常先明确类型与接口，再实现业务逻辑、适配层和界面；测试随实现推进，而不是交付前补写。
- Review 输入包含实际 diff、影响范围、测试和静态检查结果；没有执行的检查不得列入已通过项。
- 架构例外或暂不处理的问题按已批准工程流程记录，不静默绕过。
