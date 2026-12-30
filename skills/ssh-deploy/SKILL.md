---
name: ssh-deploy
description: 提供 WxP 共享的构建与应用类型核验、部署登记和 SSH 通道。仅在明确指定 SSH 时更新前端模块 ZIP，支持预演、查询和回滚。
---

# SSH 制品部署

使用 [SSH 入口](scripts/ssh-deploy.mjs)，下文 `<cli>` 替换为其绝对路径。入口与 [SSH 适配器](scripts/ssh.mjs)、[远端 Bash 脚本](scripts/remote.sh)、[环境配置](scripts/config.mjs) 及 [应用和制品查询](scripts/discover.mjs) 一起发布。脚本通过 SSH stdin 传递 Bash，不直接调用 `update_deploy.sh`，不手工替换目录，不透传用户提供的命令。

WxP Deploy Agent 通过 wxp-deploy 的统一入口选择通道。此处直连 CLI 仅限明确指定 SSH，使用 `mode=ssh` 或省略 mode。两入口共享 `DEPLOY_STATE_DIR`（默认运行账户主目录下的 `.winning-deploy`），所有访问同一实例的 Runtime 必须使用同一持久目录。计划绑定通道和上次操作，旧计划重新预演。任何未决记录均只按 ID 查询，不能手工删除或改用另一目录。原 SSH 部署 ID 的状态和备份仍由服务器保存。

共享查询按应用类型选择实际 packageName。WINNING_WEB 默认交给 wxp-deploy 前端运维，优先取组合应用包名字 app_pkg_version。WINNING_MS 取本模块制品包名字 build_pkg_Name。SSH 只接受本模块制品 ZIP，前端只在本次明确要求 SSH 且目标模块和成功 ZIP 已核实时使用本入口。微服务缺少节点不能触发前端 SSH 降级。

## 范围与条件

两个部署入口共用 [默认配置](config/defaults.json)，由脚本按安装目录读取。工作区非敏感参数和直接会话与 wxp-deploy 共用。以下目录、端口、制品源、SSH 登记和下载参数仅在需要覆盖时设置。禁止从评论指定主机或新增目标。

- `WXP_PRODUCT_NAME`、`WXP_PRODUCT_BRANCH`、`WXP_GROUP_NAME`、`WXP_ARTIFACT_ORIGINS` 与 wxp-deploy 共用。构建和运维站点由 `apiHost` 和 `opsBaseUrl` 固定，不接受环境变量覆盖。构建平台只接受 HTTPS 源，受信制品源使用英文逗号分隔。可选 `WXP_ITERATION`，不选填 -1。
- `DEPLOY_SERVER` 是服务器 IPv4，`DEPLOY_SSH_USER` 是普通用户。可选 `DEPLOY_SSH_PORT`，默认 22。SSH 与 SCP 复用已验证的主机指纹和身份。
- `DEPLOY_APP_ROOT` 是 Linux 绝对部署根目录。后端使用 `<根目录>/<模块>/<DEPLOY_APP_VERSION>/<端口>/boot`，另配日志根目录 `DEPLOY_LOG_ROOT`。前端使用 `<根目录>/html/<web>`，健康检查使用 `DEPLOY_WEB_PORT`。
- 默认读取 targets 中与 DEPLOY_SERVER 完全相同的 IPv4 键。其他服务器无默认目标。可用 `DEPLOY_SSH_TARGETS` 整体覆盖当前主机的登记，值为 JSON 数组，每项提供完整 module 和 port 或 web 二选一。示例值为 `[{"module":"winning-dps-df-frame","port":51980},{"module":"winning-dps-df-dataintegration-web","web":"webui-integration"}]`。同一端口或目录只能登记一次。未登记时不得尝试 SSH。切换服务器时核实所有登记项。
- Runtime 需要 Node.js 20+、OpenSSH。构建和部署使用相同的构建会话配置规则。构建会话直接从 Multica 的 `WXP_TENANTSESSION` 读取，不查找本机文件。不要写入请求、计划、命令、日志或评论。会话只用于本地查询，不传递给服务器。
- 远端使用普通账户、Bash 4+、GNU coreutils、`curl`、Info-ZIP `unzip`、`flock`、`find`、`awk`、`grep` 等 Linux 工具，无需 Node.js 或 jq。后端还要能读取进程信息、运行 `sh` 和 `ss`（优先 `/usr/sbin/ss`，其次从补充过 sbin 的 PATH 查找）。切换目录与工作区须可写、位于同一文件系统。
- 远端仅在计算目录指纹时优先使用 Node.js 20+，不可用时使用 Shell 和系统工具。每次执行前选定实现，执行失败不换实现重试。部署和回滚共用一套 Bash 切换与恢复逻辑。
- 显式环境变量优先于默认配置。默认模式为 auto，未选迭代为 -1。条件不满足时报告具体阻塞，不改用任意主机、路径或未核实的制品。没有明确成功历史时先取得打包回执，状态 7 要追溯原始成功构建。

## 输入与命令

每个实例单独保存 UTF-8 JSON。使用发起部署的原评论 ID，不能使用会变化的 Run ID。示例中的占位值须换成当前请求对应的事实。

默认由服务器直接下载。已知服务器无法直连制品源时，可在预演前设置 `"transfer": "scp"`，由本地下载校验、SCP 上传、服务器再次校验。切勿在执行结果不确定时改通道重发。

在预演前按需设置以下本地环境变量。计划记录分段数和时限，变更后重新预演。

| 变量 | 默认值 | 用途 |
|---|---|---|
| `WXP_DOWNLOAD_PARTS` | `4` | 服务器直连时并发下载 1–16 段。设为 1 禁用分段。SCP 中转使用单连接。 |
| `WXP_DOWNLOAD_TIMEOUT_SECONDS` | `7200` | 1–86400 秒。直连的探测、分段与重试共用时限。中转时本地下载和 SCP 各使用该时限。 |

直连且配置多段时先探测 HTTP Range。仅在 WxP 提供 SHA-256 或源返回强 ETag 时分段。源忽略 Range、返回 416 或缺少这两种依据时使用单连接。MD5 仅用于传输校验。强 ETag 通过每段的 `If-Match` 和响应 ETag 复核。逐段核对 206、Content-Range 和长度，失败段最多重试一次，收到 412 或重试耗尽时取消其他段。合并后检查总字节数、可用摘要、ZIP 及程序结构，再进入切换。

```json
{
  "app": "winning-dps-df-frame",
  "target": "frame-51980",
  "requestId": "<原评论ID>",
  "buildLogId": "<构建历史ID>",
  "branch": "dev",
  "commit": "<完整40位Commit>"
}
```

| 意图 | 命令与判定 |
|---|---|
| 解析目标 | `node "<cli>" resolve request.json`，按应用显示名、编码或 packageName 核实工作区产品和 SSH 候选，未指定制品时返回候选，不自动取最新 |
| 仅核对制品 | `node "<cli>" artifact request.json`，只查 WxP 构建平台，不连服务器 |
| 预演 | `node "<cli>" plan request.json plan.json`，只读检查远端，在本地新建计划。核对实例、PID、制品、版本、当前主文件 `before.mainFile` 和替换路径。Frame 还须确认 `before.patchDirectory` 为 `boot/patch`。预演不下载包，不证明下载速度、包内文件或启动健康 |
| 部署 | 仅有明确部署授权时执行 `node "<cli>" apply plan.json`，自动复核明细、线上文件和运行状态 |
| 查询 | `node "<cli>" status <部署ID>`，部署 ID 为 `<target>.<原评论ID>`。SSH 断开或重入时仅续查，不能因查不到记录而重新提交 |
| 历史回滚 | 仅有明确回滚授权时执行 `node "<cli>" rollback <当前部署ID> <新评论ID>`。只恢复该实例当前成功部署前的备份，校验现状与备份，生成独立回滚记录 |

## 结果解释

- 健康检查和目录指纹通过后，原子替换 `current.json` 提交版本。提交前切换中断时核对备份、原程序、运行状态和版本记录，无法确认恢复时保留阻塞标记。提交后保留新版本。`recordWarning` 表示最终记录写入或解除阻塞失败，需人工核查。`cleanupWarning` 表示临时文件或备份清理异常，不改变已确认的部署结果。
- 服务器在 `<DEPLOY_APP_ROOT>/.deploy/<target>/<部署ID>/` 保存状态与备份。实例锁和请求记录共同防重。默认保留最近 3 次成功操作的备份。断电、进程被强杀或恢复失败后可能留下阻塞标记，必须先核实实际状态，禁止擅自删锁或清理备份。
- 前端只切换唯一匹配的站点目录，连续核对 HTTP 入口和首个可用 JS/CSS 文件的内容，不重载 Nginx。后端只替换 `boot/`，原本停机时保持停机。后端按登记模块名匹配唯一主 JAR，线上目录、暂存包和回滚备份使用相同规则。支持短名或全名、可选 `-server` 和数字开头的版本，例如 `frame.jar`、`winning-dps-df-frame-server-1.0.1.jar`。零个或多个匹配均阻断。
- 运行中的实例核对 Java 启动路径、PID、监听端口和可见启动日志。当前未登记后端 HTTP 健康地址，不能声称已验证业务接口。若 `health.logFiles` 为 0，注明没有可检查的日志。
- Frame 的启动器需要可读、可进入的真实 `boot/patch` 目录。预演检查当前实例，缺失时阻断。新包未附该目录时，在停服前只在暂存区补建空目录，已有内容保留。历史回滚先校验备份。
- 后端启动输出仅保存在对应部署目录的 `startup.log`，恢复启动使用 `recovery-startup.log`，每份最多 1 MiB，仅运行账户可访问。排障只提取脱敏摘要。健康检查区分真实异常与 Ehcache 风险提示，不凭 WARN 中的异常名称判断启动失败。
- `SUCCEEDED` 表示本次操作通过已配置的检查。`BLOCKED` 或 `FAILED` 时核实错误和执行阶段。`FAILED_RESTORED` 表示本次操作失败、原状已恢复。`RECOVERY_FAILED` 表示恢复也失败，需要人工介入。`IN_PROGRESS` 仅表示还没有最终记录。不要依据命令退出、文件存在或单一端口判断服务已可用。
