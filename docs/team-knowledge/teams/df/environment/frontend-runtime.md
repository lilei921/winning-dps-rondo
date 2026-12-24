---
key: df.frontend-environment
title: "DF Node 前端环境准备与验证"
audience:
  groups: ["df"]
category: environment
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["已接入 rondo-env frontend 适配器的 DF 前端项目；源试点为 winning-dps-df-dataintegration-web"]
  versions: ["以目标项目 .node-version、package.json、pnpm-lock.yaml 和 .dev-env.json 为准"]
consumers:
  - agent: Engineer
    when: "准备、安装依赖或验证 DF 前端环境时"
    required: false
  - agent: Bug Fix Agent
    when: "修复任务需要准备、安装依赖或验证 DF 前端环境时"
    required: false
source:
  repository: winning-platform-monorepo
  path: docs/conventions/frontend-runtime.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---

> 迁移草稿：以下版本和命令来自源试点，本次未重新运行。已有项目应优先使用 rondo-env 上层入口，本文保留底层 JS 入口用于理解兼容约束和排障。

## 项目声明

| 文件 | 职责 |
| --- | --- |
| `.node-version` | 精确 Node 版本 |
| `package.json#packageManager` | 精确 pnpm 版本 |
| `pnpm-lock.yaml` | 锁定依赖和完整性 |
| `.dev-env.json` | Registry、版本探针、Install 布局和 Targets 映射 |

源试点使用 Node `16.13.1`、pnpm `6.32.11`，这是旧工程兼容基线，不是新项目推荐版本。其他项目不得直接复制该版本。

## 优先使用上层入口

在 `winning-platform-monorepo` 根目录按以下顺序操作：

```text
python tools/rondo_env.py inspect --project winning-dps-df-dataintegration-web
python tools/rondo_env.py setup --project winning-dps-df-dataintegration-web
python tools/rondo_env.py check --project winning-dps-df-dataintegration-web --online
python tools/rondo_env.py install --project winning-dps-df-dataintegration-web
python tools/rondo_env.py verify --project winning-dps-df-dataintegration-web --target unit
```

`setup` 准备精确工具链，不修改全局 NVM、PATH 或 npm Registry。没有目标平台发行包时报告不支持，不自动换版本或架构。

## 底层 JS 入口

已有工具链且需要直接调用源 JS 入口时，使用目标项目声明的完整 Node 和 pnpm CLI JS：

```text
node tools/dev-env.mjs check --project winning-dps-df-dataintegration-web --node <Node绝对路径> --pnpm <pnpm-CLI-JS绝对路径>
node tools/dev-env.mjs check --project winning-dps-df-dataintegration-web --node <Node绝对路径> --pnpm <pnpm-CLI-JS绝对路径> --online
node tools/dev-env.mjs install --project winning-dps-df-dataintegration-web --node <Node绝对路径> --pnpm <pnpm-CLI-JS绝对路径>
node tools/verify.mjs --project winning-dps-df-dataintegration-web --node <Node绝对路径> --pnpm <pnpm-CLI-JS绝对路径> --target unit
```

- Windows Node 路径指向 `node.exe`；macOS/Linux 通常指向完整发行包的 `bin/node`。
- pnpm 参数指向实际 CLI JS，例如 `bin/pnpm.cjs`，不是 `.cmd`、`.ps1` 或 Shell Shim。
- 路径含空格时加双引号；占位符必须替换为当前机器真实且经探测可执行的路径。
- 选项优先于对应 `DEV_ENV_*` 环境变量；未确认的环境变量不得当作成功依据。

## 预检和安装

- Check 校验声明、版本、锁文件、Scripts 和必要目录写权限；Online Check 只检查精确版本包元数据。
- Install 使用锁文件冻结安装，按声明设置 Registry、Cache、Store、Temp 和安装布局，不自动升级依赖或切换布局。
- 网络失败不自动换源，完整性失败不跳过校验或重写锁文件。
- 不共享可写 `node_modules`；同项目安装通过锁互斥，异常锁需人工确认进程状态后处理。
- Store 可在同机、同 OS/架构且明确可写的任务间复用；缓存位于 `node_modules` 外。
- Runtime 沙箱必须实际具备工具和缓存访问权限，普通终端成功不能替代 Runtime 探测。

## 验证目标

具体 Targets 由项目 `.dev-env.json` 映射到真实 Scripts。源试点包含：

| 目标 | 含义 |
| --- | --- |
| `unit` | 项目已声明的业务回归脚本集合 |
| `components` | 既有组件相关 Jest 配置 |
| `lint` | 不自动修复源码的 Lint |
| `build` | 生产构建 |
| `all` | 按声明逐项执行并汇总结果 |

- Verify 不隐式安装依赖；缺依赖时先明确执行 Install。
- 不得把其他项目的脚本名复制为新项目 Targets。
- 单目标失败、部分目标未执行和总退出码必须如实记录。
- 测试、Lint、Build、浏览器和真实环境验收是不同证据，不能相互替代。

## 诊断与报告

| 失败类别 | 处理方向 |
| --- | --- |
| 工具缺失或版本不一致 | 使用项目精确工具链并显式绑定 |
| 权限或磁盘不足 | 修复目录授权、链接能力或磁盘空间 |
| 认证或包不存在 | 核对当前用户权限、Registry 和精确版本 |
| 完整性失败 | 核对制品来源和锁文件，不跳过校验 |
| 网络或超时 | 检查网络、代理、证书和实际阶段 |
| 安装互斥或锁文件变化 | 等待真实任务结束，保留并核对现场 |
| 验证失败 | 区分环境失败与业务断言失败 |

报告可记录平台、架构、工具版本、锁文件摘要、阶段、耗时和结果；不得输出凭据或完整敏感环境。

## 工具自身测试

源工具回归使用 Node 22+ 启动测试，不代表业务项目也使用 Node 22：

```text
node --test tests/frontend-runtime.test.mjs
```

工具模拟测试不能代替目标项目在 Windows、macOS、Linux 上分别执行真实 Check、Install 和 Verify。
