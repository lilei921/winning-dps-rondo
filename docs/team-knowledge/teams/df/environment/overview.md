---
key: df.environment-overview
title: "DF 项目环境准备入口"
audience:
  groups: ["df"]
category: environment
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["winning-platform-monorepo 中已接入 rondo-env 的前端和 Maven 子项目"]
  versions: ["以目标项目受版本控制的 .dev-env.json 等声明为准"]
consumers:
  - agent: Engineer
    when: "为 DF 项目准备或核验本地构建环境时"
    required: true
  - agent: Bug Fix Agent
    when: "修复任务需要准备或核验 DF 项目环境时"
    required: true
source:
  repository: winning-platform-monorepo
  path: docs/conventions/rondo-env.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---

> 迁移草稿：以下命令来自源项目工具说明，尚未在本次迁移中重新执行。实际支持项目、平台和版本以目标仓声明及真实检查结果为准。

## 工具边界

- 工具位于 `winning-platform-monorepo`，入口为 `tools/rondo_env.py`，Skill 位于源根仓 `.agents/skills/rondo-env/`。
- 它不是当前 Rondo 仓库的 `rondo` CLI，不得把下列命令改写为 `rondo env`。
- 当前源工具声明支持 `frontend` 和 `maven` 适配器；不处理数据库，不启动业务服务，不部署制品。
- 详细后端和前端规则分别见知识键 `df.backend-environment`、`df.frontend-environment`。

## 前置条件

- 已检出源工程根仓和目标子仓，命令在源根仓执行。
- 准备 Git、Python 3.10+ 和公司网络；私有包源使用当前用户已有的合法认证。
- Windows 可使用 `python` 或 `py -3`，macOS/Linux 通常使用 `python3`。
- 入口本身仅依赖 Python 标准库，不要求先安装根仓 Python 依赖或业务 Node 依赖。

## 操作顺序

以源项目 `winning-dps-df-dataintegration-web` 为例，每一步成功后再执行下一步：

```text
python tools/rondo_env.py inspect --project winning-dps-df-dataintegration-web
python tools/rondo_env.py setup --project winning-dps-df-dataintegration-web
python tools/rondo_env.py check --project winning-dps-df-dataintegration-web --online
python tools/rondo_env.py install --project winning-dps-df-dataintegration-web
python tools/rondo_env.py verify --project winning-dps-df-dataintegration-web --target unit
```

- `--project` 可传目标子仓路径或已接入项目的绝对 Checkout 路径。
- 路径含空格时使用双引号；不使用 Shell 分隔符把失败可能忽略的命令串联执行。
- `needs-onboarding`、`unsupported` 和非零退出均表示未完成，不得继续声称环境可用。

## 操作语义

| 操作 | 行为 | 不代表 |
| --- | --- | --- |
| `inspect` | 只读展示声明、缺项和可用 Scripts | 已安装或已验证 |
| `setup` | 准备或复用受管工具链、写本机绑定并本地预检 | 业务依赖已安装 |
| `check` | 校验绑定和本地条件；`--online` 增加包源元数据检查 | 所有传递依赖均可下载 |
| `install` | 前端冻结安装；Maven 预取依赖 | Maven `install`、`deploy` 或业务测试 |
| `verify` | 执行声明的验证目标 | 未执行目标、服务或真实环境验收通过 |

## 版本和本机状态

- 项目版本依据 `.dev-env.json`、`.node-version`、`package.json#packageManager` 和锁文件，不根据技术栈猜版本。
- Node 16、JDK 8 等旧版本只用于需要它们的既有项目，不是新项目推荐基线。
- 受管工具链默认位于源根仓 `.rondo-env/`，项目本机绑定和缓存位于 `.dev-env/`；这些本机状态不提交。
- 不复制 `toolchain.json`、`node_modules` 或本机 Maven 缓存作为换机方案；新机器重新 `setup`。
- 不修改全局 PATH、NVM、npm Registry 或用户全局 Maven Settings，不自动提升权限。

## 网络、认证和失败处理

- 工具发行包按项目声明的 URL 和哈希校验；失败时不自动切换来源、版本或架构。
- 不关闭 TLS 校验，不因网络失败自动换镜像。
- 私有包认证沿用当前用户配置或项目声明的环境变量，不提交密码、Token、个人 Settings 或完整环境变量。
- 锁文件变化、制品完整性失败、权限不足和磁盘不足应保留现场并诊断，不通过清缓存、改锁或无限重试掩盖。
- 锁文件仅确认仍然有效时才继续；异常锁必须先核对 PID、主机和任务状态，不按锁年龄自动抢占。

## Multica 任务注意事项

- Runtime 必须能访问根仓、目标 Checkout、工具链和缓存目录；普通终端成功不等于沙箱任务成功。
- 并发任务使用独立 Checkout/Worktree、独立 `node_modules` 和报告路径。
- 只有明确允许且可写的同机 Store/缓存才共享，不跨 OS/CPU 架构复用依赖目录。
- 环境准备不隐式扩大任务范围，不修复无关业务断言、Lint 或数据库问题。

## 新项目接入

1. 阅读目标项目 README、工程规范、构建文件和锁文件，核对真实工具链。
2. 明确适配器和精确版本，写项目声明与真实 Scripts 映射，不复制其他项目的测试目标。
3. 在隔离副本执行 `setup → check → install → verify`，保留实际结果和平台限制。
4. 环境接入不自动承诺修复已有业务测试或 Lint 问题；需要扩展范围时另行批准。
