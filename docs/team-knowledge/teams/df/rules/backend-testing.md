---
key: df.backend-testing
title: "DF 后端测试规范"
audience:
  groups: ["df"]
category: rules
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["使用 JUnit 5 和 Spring 的 DF 后端子仓"]
  versions: ["以目标仓库测试依赖和构建配置为准"]
consumers:
  - agent: Engineer
    when: "为 DF 后端变更编写或更新测试时"
    required: true
  - agent: Bug Fix Agent
    when: "为 DF 后端修复建立复现和回归测试时"
    required: true
source:
  repository: winning-platform-monorepo
  path: docs/conventions/testing.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---

> 迁移草稿：源文档的统一步骤和覆盖率要求已按风险验证原则校准，正式阈值需 DF 团队另行批准。

## 测试类型

### 单元测试

适用于 Service 业务规则、工具类、参数转换和错误分支。优先使用轻量测试，避免为单纯业务规则启动完整 Spring 容器。

### Web 层测试

适用于 Controller 参数校验、路由、响应结构和异常映射，可使用目标项目已有的 Spring MVC 测试工具。

### 数据访问测试

适用于 Mapper SQL、分页、条件查询和数据转换。数据库方言按测试目标确定：

- 只有目标仓库明确声明需要 MySQL 5.7 兼容时，相关测试 SQL 才遵守该约束。
- PostgreSQL 主库脚本与 MySQL 兼容测试分别验证，不把一种方言的执行结果冒充另一种方言的证据。
- 测试优先使用隔离数据库、事务回滚或目标项目已有测试设施，不依赖开发人员本地脏数据。

## 命名与结构

- 测试类命名为 `XxxTest`。
- 测试方法表达场景与预期，例如：

```java
void updateStatus_shouldThrowException_whenProjectNotFound()
```

- 一个测试聚焦可辨识的行为，准备、执行和断言结构清晰。

## 覆盖重点

根据变更风险选择：

- 正常业务流程；
- 非法参数和边界值；
- 数据不存在；
- 权限不足；
- 外部服务失败和超时；
- 事务回滚；
- 与本次修改有关的回归路径。

源文档的“新增代码行覆盖率不低于 80%”不在草稿阶段升级为全团队 Gate。目标项目已有覆盖率配置时遵守实际配置；其他场景按已批准任务和风险确定验证深度。

## 断言与测试数据

- 测试必须包含明确断言，禁止只调用方法而不验证结果。
- 断言应验证可观察结果、状态变化、异常类型和关键交互，避免无意义地重复实现细节。
- 测试数据在测试内部或 Fixture 中构造，覆盖正常值、空值、边界值和异常格式。
- 测试之间不得依赖执行顺序或共享可变副作用。

## Bug 与新功能

- Bug 修复优先先建立能暴露问题的测试，再修复并运行同一测试确认通过。
- 无法自动复现时，记录实际限制和替代验证，不伪造失败测试或声称完成 TDD。
- 新功能在接口风险较高时先建立契约测试；不要求所有变更机械套用同一实现顺序。
- 验证结果记录真实命令、退出结果和适用范围；编译或无数据库构建不能替代测试结论。
