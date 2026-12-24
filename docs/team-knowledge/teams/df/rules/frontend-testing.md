---
key: df.frontend-testing
title: "DF 前端测试规范"
audience:
  groups: ["df"]
category: rules
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["Vue 2 前端子仓及经评审采用相应测试体系的迁移项目"]
  versions: ["以目标仓库 package.json、锁文件和测试配置为准"]
consumers:
  - agent: Engineer
    when: "为 DF 前端变更编写或更新测试时"
    required: true
  - agent: Bug Fix Agent
    when: "为 DF 前端修复建立复现和回归测试时"
    required: true
source:
  repository: winning-platform-monorepo
  path: docs/conventions/frontend-testing.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---

> 迁移草稿：框架选型和覆盖范围需与目标仓库实际测试能力核对，不为满足文档临时引入第二套测试框架。

## 框架选择

- Vue 2 子仓优先沿用现有 Jest + Vue Test Utils。
- Vue 3/Vite 项目可采用 Vitest + Vue Test Utils，但迁移测试框架是独立变更，不与业务修复混合进行。
- 实际框架、版本和脚本以目标仓库 `package.json`、锁文件及测试配置为准。

## 覆盖重点

优先覆盖：

1. 核心业务逻辑，包括状态流转、数据转换和权限判断；
2. API 请求参数、响应适配和错误处理；
3. 表单必填、格式和边界校验；
4. 路由登录态、权限拦截和关键跳转；
5. 与本次修复直接相关的回归场景。

纯展示页面、第三方组件内部行为和单纯样式通常不作为业务单元测试重点，但仍需按变更风险进行页面或构建验证。

## 测试层级

| 层级 | 主要对象 | 验证重点 |
| --- | --- | --- |
| 工具函数 | 纯函数和数据转换 | 正常、空值、边界和异常输入 |
| 组件 | Props、事件、Slot、内部状态 | 可观察渲染和交互结果 |
| 页面 | 初始化、API、路由和组合交互 | 关键业务流程 |

优先级通常为工具函数和复杂核心组件，再覆盖关键页面。源文档的“核心工具路径 100%”作为重点提示，不作为未批准的统一覆盖率 Gate。

## Mock 规则

### 避免 Mock

- Vue 响应式等基础框架能力；
- 无必要的 Vuex、Vue Router 内部实现；
- 可以直接构造的简单数据结构。

### 可以 Mock

- 网络 API，可在网络边界使用 MSW 或目标项目已有方式；
- ECharts、Monaco Editor 等重型第三方依赖；
- 测试环境无法直接支持的 Browser API。

### Mock 原则

- 模拟外部行为和必要边界，不复制被测实现。
- 只 Mock 当前测试需要的依赖，避免全量替换模块。
- 每个测试独立设置和恢复，禁止跨测试泄漏副作用。
- 优先验证请求参数、渲染结果和用户可观察行为，而不是内部函数调用次数。

## 命名和断言

- 测试文件与源文件同目录或放入项目约定的 `__tests__/`。
- 文件名采用目标仓库现有约定，例如 `userList.test.js`。
- 测试名称表达场景、条件和预期结果。
- 每个测试包含明确断言，聚焦一个可辨识行为。
- 优先断言结果而非实现过程，例如验证渲染内容，而非仅验证某个内部 Setter 被调用。

## 测试数据与完成标准

- 数据在测试文件或 `fixtures/` 中独立构造，覆盖正常、空值、边界和异常格式。
- 禁止依赖本地开发库、测试执行顺序或外部人员预先准备的数据。
- 测试通过只证明实际运行范围；不得把测试通过等同于构建、浏览器或真实环境验收通过。
- 环境失败、依赖缺失和跳过测试必须如实报告，不能归类为业务测试通过。
