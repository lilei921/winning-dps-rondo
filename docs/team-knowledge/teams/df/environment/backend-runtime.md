---
key: df.backend-environment
title: "DF Maven 后端环境准备"
audience:
  groups: ["df"]
category: environment
status: draft
owner: df-maintainers
applies_to:
  products: ["DF"]
  scopes: ["已接入 rondo-env maven 适配器的 DF 后端项目；源试点为 winning-dps-df-frame"]
  versions: ["以目标项目 .dev-env.json 的精确声明为准"]
consumers:
  - agent: Engineer
    when: "准备或验证 DF Maven 后端环境时"
    required: false
  - agent: Bug Fix Agent
    when: "修复任务需要准备或验证 DF Maven 后端环境时"
    required: false
source:
  repository: winning-platform-monorepo
  path: docs/conventions/backend-runtime.md
  commit: 71d3ea38007f922d74263bbcb2e45dffc4b98673
---

> 迁移草稿：下列版本和包源是源试点的候选基线，本次未重新执行安装、在线检查或构建，不能视为其他后端项目的通用配置。

## 源试点基线

| 项目 | 源声明 |
| --- | --- |
| 项目 | `winning-dps-df-frame` |
| JDK | AdoptOpenJDK `8u262-b10`，Java/Javac `1.8.0_262` |
| Maven | `3.9.0` |
| 包源 | 项目 `.dev-env.json` 声明的公司 Nexus Maven Public 地址 |
| 验证目标 | `compile` 对应编译，`build` 对应 Package |
| 测试边界 | 两个目标均按源声明跳过测试编译或执行 |

旧 JDK 是兼容基线，升级需要独立验证。Maven 项目可能包含 SNAPSHOT，预取缓存不保证后续永久离线或依赖字节永远一致。

## 准备与验证

在 `winning-platform-monorepo` 根目录依次执行，前一步失败即停止：

```text
python tools/rondo_env.py inspect --project winning-dps-df-frame
python tools/rondo_env.py setup --project winning-dps-df-frame
python tools/rondo_env.py check --project winning-dps-df-frame --online
python tools/rondo_env.py install --project winning-dps-df-frame --timeout-ms 3600000
python tools/rondo_env.py verify --project winning-dps-df-frame --target compile
python tools/rondo_env.py verify --project winning-dps-df-frame --target build
```

- `install` 在此处表示 Maven 依赖预取，不是 `mvn install`，不安装或部署业务制品。
- `verify` 不隐式执行上述预取，但 Maven 生命周期仍可能解析和下载依赖。
- 长时间预取可按实际项目调整超时；出现缺包、校验或权限错误时先诊断，不只靠延长超时重试。
- `compile`、`build` 通过不等于测试通过，更不等于服务启动或数据库兼容验证通过。

## 已有工具链绑定

已有匹配工具时可显式绑定完整目录：

```text
python tools/rondo_env.py setup --project winning-dps-df-frame --java-home "C:/tools/jdk8u262-b10" --maven-home "C:/tools/apache-maven-3.9.0"
```

- 示例路径仅说明参数格式，不是通用安装位置。
- Java/Javac/Maven 实际版本必须匹配项目声明，JRE 不能替代完整 JDK。
- 工具目录不可跨机器复制绑定；配置变化或绑定失效后重新 `setup`。

## 包源、Settings 与缓存

- 项目声明统一指定 Mirror、Repository 和 Plugin Repository；工具生成本次使用的 Settings，不修改业务 POM 或用户全局 Settings。
- 需要认证时，按项目声明成对设置 `RONDO_MAVEN_USERNAME` 和 `RONDO_MAVEN_PASSWORD`；只设置一项属于未完成配置。
- 凭据通过环境变量注入 Settings 占位符，不写入 Git、命令行、报告或文档。
- 在线检查只证明所检查的元数据可访问，不证明所有传递依赖可用。
- 默认本地仓库和缓存由项目声明与工具参数确定；`--cache-dir` 在 Check、Install、Verify 阶段保持一致。
- 首次验收宜使用隔离空缓存发现热缓存掩盖的问题；不得删除用户已有缓存来“修复”失败。

## 项目声明与限制

- `adapter` 必须为 `maven`；JDK、Maven 发行包和哈希按 OS/CPU 明确声明。
- `targets` 只映射允许的 `compile`、`package`，不接受任意 Shell、Deploy 或服务启动目标。
- 没有对应平台发行包时报告不支持，不自动使用模拟器、切换 JDK 或改变架构。
- 非空 `.mvn/jvm.config`、`.mvn/maven.config`、`.mvn/extensions.xml` 在源工具中属于需显式处理的限制，不得静默忽略或覆盖。
- 原生 Maven/IDE 并发不受 rondo-env 锁完整编排，共享缓存时仍需评估 Maven 自身并发行为。

## 诊断与证据

- 按阶段区分声明错误、版本不匹配、网络、认证、缺包、完整性、权限和构建失败。
- 报告可包含状态、耗时和脱敏输出，不能记录密码或完整敏感环境。
- Windows 结果不能代替 macOS/Linux 结果；缓存预取、编译、测试和服务验收分别记录。
