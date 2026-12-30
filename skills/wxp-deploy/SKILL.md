---
name: wxp-deploy
description: 根据工作区配置和 WxP 实时清单，按应用名、编码或包名确认测试部署目标，统一预演、更新、查询和 SSH 回滚。
---

# WxP 更新部署

仅处理已授权的测试环境。使用 Node.js 20+ 运行 [统一入口](scripts/wxp-deploy.mjs)，下文 `<cli>` 为其绝对路径。同时安装完整 ssh-deploy，复用配置、应用发现、构建校验、请求登记和部署调度代码。两包不相邻时用 `DEPLOY_SSH_DIR` 指向已安装的 ssh-deploy 根目录。不自行拼接远程命令或调用写接口。

## Runtime 配置

| 环境变量 | 用途 |
|---|---|
| `WXP_API_HOST` | 必填。构建平台 HTTPS 源，不含路径 |
| `WXP_TENANTSESSION` / `WXP_TENANTSESSION_FILE` | 构建会话，非空变量优先，文件须为仓库外 UTF-8 单行绝对路径 |
| `WXP_PRODUCT_NAME` / `WXP_PRODUCT_BRANCH` | 必填。产品名和产品版本分支，与模块源码分支相互独立 |
| `WXP_ITERATION` | 迭代全名，未选时省略或填 -1 |
| `WXP_ARTIFACT_ORIGINS` | 受信制品源，多个 HTTP(S) 源用英文逗号分隔，只允许 /release/ 下的对应包 |
| `WXP_BASE_URL` | auto 和 wxp 必填。运维平台 HTTP(S) 源，不含路径，与构建平台分别配置 |
| `WXP_COOKIE` / `WXP_COOKIE_FILE` | 运维会话完整 Cookie，保留重名项。文件要求同上，仅向运维源发送 |
| `WXP_GROUP_NAME` / `DEPLOY_SERVER` | 必填。测试微服务分组全名与目标服务器 IPv4 |
| `DEPLOY_APP_ROOT` / `DEPLOY_APP_VERSION` | Linux 绝对部署根目录，后端还要配置版本目录段 |
| `DEPLOY_MODE` | 默认 auto。wxp 禁止降级，ssh 只用登记目标。请求明确指定时使用请求模式 |
| `DEPLOY_SSH_TARGETS` | 允许通过 SSH 更新的模块和端口或站点 JSON 数组，未配置时禁用 SSH。用户、端口、日志、健康检查配置见 ssh-deploy |
| `DEPLOY_STATE_DIR` | 可信持久目录绝对路径，默认运行账户主目录下 .winning-deploy。按服务器 IPv4 和实例分目录 |

MCP 子进程的环境变量不会自动传入 Skill。密钥文件仅允许运行账户读取。切换站点时配套切换对应会话。不得从评论取主机、路径、密钥或下载地址。登录失效时由管理员维护 Runtime。多个 Runtime 必须共享同一持久目录并支持互斥新建和原子改名，否则只能固定单个 Runtime。发现旧版索引时先核实原版本记录，不删锁。

## 输入与命令

在 Task 目录保存 UTF-8 JSON。仅查询可省略 requestId。预演和部署使用原授权 Human 评论 ID。以下任取一种输入，不能传环境、IP、URL 或文件路径。

```json
{
  "app": "DF-集成调度-Web",
  "buildLogId": "<同一 Issue 的成功回执 ID>",
  "requestId": "<原评论ID>"
}
```

```json
{
  "packageName": "winning-dps-df-dataintegration-web-20261230165427.zip",
  "requestId": "<原评论ID>"
}
```

| 命令 | 行为 |
|---|---|
| `node "<cli>" resolve request.json` | 只读解析应用、模块、成功构建和部署候选。返回 identity、scope、targets、fact 或 candidates。ready 不表示已预演或已部署 |
| `node "<cli>" artifact request.json` | 仅在构建平台核对制品 |
| `node "<cli>" plan request.json plan.json` | 重新解析并只读预演。新文件保存实际目标、通道 channel、降级原因 fallback、原状态及制品。不下载完整包或提交任务 |
| `node "<cli>" apply plan.json` | 仅在当前 Human 授权后使用。复核配置、应用、制品和实例，独占登记后最多提交一次 |
| `node "<cli>" status <部署ID>` | 使用原 Runtime 配置按原渠道续查 |
| `node "<cli>" rollback <部署ID> <新评论ID>` | 仅限明确授权的当前 SSH 成功部署。禁止跨通道回滚 |

## 解析与选择

1. 直接 @Agent 加完整包名、正式应用编码或显示名是约定的部署快捷指令。只查询、预演、引用或有否定和疑问时不 apply。先运行 resolve。按产品和版本实时查询应用及模块，app 精确匹配显示名或编码。多模块用 module 指定。完整 packageName 只提供候选线索，按应用构建历史和成功明细精确核对原包。复用或跳过记录不能代替原始成功构建。
2. 应用输入优先传用户指定历史或当前线程、同一 Issue 中唯一匹配的 WxP Build Agent 成功回执，附上已知 branch、commit、packageName 交叉校验。仅有应用时最多检查 20 条，返回至多 5 条候选，不能擅自选最新。包名反查最多检查 100 次构建，历史列表上限 50 页，超限时请用户指定历史 ID。
3. 通过 getGroupTree 按分组全名定位，findEnvByGroup 确认测试环境，按 id_group 查询节点，核对服务器、模块、端口和产品版本。合并同模块的 SSH 登记。多目标只接受用户明确选择的 target，不能自动部署全部。前端站点不要求用户提供端口。仅使用 SSH 时跳过运维平台，仍须通过构建平台复核。
4. auto 优先 WxP，适用于已运行、支持 Ansible 更新且预检通过的实例。不得初始部署、升级数据库或 JDK。仅在提交前运维会话缺失或过期、只读服务不可达、节点未登记、本地无对应制品或部署类型不支持时允许转入已登记的 SSH 目标。权限不足、歧义、范围冲突或安全检查失败均停止。SSH 可选 transfer=direct 或 scp。
5. 唯一部署 ID 为 `<target>.<原评论ID>`。当前实例已有同一制品、未决任务、相同 ID 或计划已变更时禁止提交。中断和结果不明时只能续查。不得改配置、通道、状态目录或请求 ID 强行重试。

## 结果解释

- `SUBMITTED` 表示任务受理。用原 ID 查询，按需每 20–30 秒复核。脚本比对两类日志新增 ID、成功内容、节点版本、releaseid、部署时间和运行状态。普通“更新部署”日志、旧进程可访问或单次状态刷新均不能确认成功。
- `SUCCEEDED` 仅表示对应通道已满足设定检查，未验证登录后的业务接口。WxP 无明确终态、提交超时、服务端失败、恢复异常或证据冲突时保留未决记录。报告 `UNKNOWN` 和可核实信息。禁止重发、改渠道、自动回滚或删除状态文件，须结合平台后台任务和服务器状态人工核实。
- SSH 的 `FAILED_RESTORED`、`RECOVERY_FAILED`、`recordWarning` 等按 ssh-deploy 规则处理。任何失败或未决都暂停后续实例。
