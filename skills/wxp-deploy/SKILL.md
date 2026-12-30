---
name: wxp-deploy
description: WxP Deploy Agent 的 96 测试环境统一部署入口。优先通过 WxP 运维 API 选择已确认制品、预检和提交 Ansible 更新，提交前不可用时自动降级 SSH，按原部署 ID 续查。
---

# WxP 更新部署

仅处理明确授权的 96 实例。使用 Node.js 20+ 运行 [统一入口](scripts/wxp-deploy.mjs)，下文 `<cli>` 替换为其绝对路径。始终同时安装 ssh-deploy，复用其构建校验、请求登记和部署调度代码。两包不相邻时用 `DEPLOY_SSH_DIR` 指向已安装的 ssh-deploy 根目录。使用 WxP 时不需要登录 SSH 或注册 Web SSH。

## Runtime 配置

- 按 `WXP_PRODUCT_NAME` 与构建回执人工核对产品。运维制品清单的 pvBranch 必须匹配 `WXP_PRODUCT_BRANCH`，未设置时沿用 96 的 `develop_datafactory`。模块源码分支始终以指定的成功构建为准。用户指定其他产品或版本范围时不能自动改用工作区默认值部署。

- 构建明细使用 `WXP_TENANTSESSION` 或 `WXP_TENANTSESSION_FILE`。可选 `WXP_API_HOST` 仅允许受信 HTTPS 源。两条路径均要求原始成功构建，校验模块、分支、完整 Commit、包名、地址及大小。跳过或复用记录须追溯原始成功构建。
- 运维站点 `WXP_BASE_URL` 只允许已登记的 96 站点，默认 `http://172.16.7.77:8089`。站点使用明文 HTTP，限受信内网。运行时注入完整的 `WXP_COOKIE` 或仓库外绝对路径 `WXP_COOKIE_FILE`，前者优先。文件为 UTF-8 单行，限运行账户读取，保留重名 Cookie。MCP 子进程的环境变量不会自动传入 Skill。过期后人工登录更新，不保存密码或动态码。
- `DEPLOY_STATE_DIR` 为可信持久目录的绝对路径，默认运行账户主目录下的 `.winning-deploy`。同一实例的所有调用必须共享该目录并支持互斥新建和原子改名。多 Runtime 不共享此目录时只能固定单个 Runtime 执行。不要用临时 Task 目录、仓库目录或每次运行变化的路径。
- 不从工单读取地址、可执行文件、密钥或命令。请求、计划、日志和回复均不得出现会话或制品下载链接。

## 输入与命令

在 Task 工作目录为每个目标单独保存 UTF-8 JSON，使用原始 Human 评论 ID。省略 mode 等同于 auto。

```json
{
  "environment": "96",
  "target": "frame-51980",
  "requestId": "<原评论ID>",
  "buildLogId": "<构建历史ID>",
  "branch": "dev",
  "commit": "<完整40位Commit>",
  "mode": "auto"
}
```

| 命令 | 行为 |
|---|---|
| `node "<cli>" artifact request.json` | 只核对构建回执 |
| `node "<cli>" plan request.json plan.json` | 只读预演，在新文件保存目标、通道 channel、降级原因 fallback、原状态及制品。不会下载完整包或提交任务 |
| `node "<cli>" apply plan.json` | 仅在 Human 明确授权后使用。重新校验计划，独占登记后最多提交一次。计划变化时停止并重新预演 |
| `node "<cli>" status <部署ID>` | 按原渠道续查，历史 SSH 记录按原 ID 回查服务器 |
| `node "<cli>" rollback <部署ID> <新评论ID>` | 仅限明确授权的当前 SSH 成功部署，核对备份及版本。WxP 回滚未验证，禁止跨通道替代 |

## 选择通道

1. `auto` 首选 WxP，`wxp` 只用平台，`ssh` 只用 SSH。仅对 SSH 支持可选的 `transfer=direct|scp`。SSH 的传输条件和健康判定见 ssh-deploy。
2. WxP 仅支持 `frame-51980` 和 `dataintegration-6810` 的已运行实例。按 test224 测试环境和实际分组绑定、工程、IP、端口、部署路径定位。查询本地制品不限定默认迭代，按成功构建精确选包。预检必须允许更新和 Ansible，禁止初始部署、数据库升级及 JDK 升级。本次选择更新并重启。
3. auto 仅在提交前、明确不可用时改用 SSH 并完成其预演。包括运维会话缺失或失效、平台只读请求不可达、目标未登记、不支持的部署类型、本地制品缺失，以及仅支持 SSH 的 `dataintegration-6820` 和 `dataintegration-web`。权限不足、歧义、构建不符、安全检查失败、状态异常均停止。预演后条件变化不能用旧计划换通道执行。
4. 唯一提交 ID 为 `<target>.<原评论ID>`。先写入持久记录再发出请求。相同 ID、当前已成功部署的同一制品、未决操作或并发旧计划都禁止再次执行。严禁收到错误后自行改走 SSH。历史手工操作、外部平台操作和未使用此入口的部署不受该目录互斥保护。

## 结果解释

- `SUBMITTED` 表示任务受理。用原 ID 查询，按需每 20–30 秒复核。脚本比对两类日志新增 ID、成功内容、节点版本、releaseid、部署时间和运行状态。普通“更新部署”日志、旧进程可访问或单次状态刷新均不能确认成功。
- `SUCCEEDED` 仅表示对应通道已满足设定检查，未验证登录后的业务接口。WxP 无明确终态、提交超时、服务端失败、恢复异常或证据冲突时保留未决记录。报告 `UNKNOWN` 和可核实信息。禁止重发、改渠道、自动回滚或删除状态文件，须结合平台后台任务和服务器状态人工核实。
- SSH 的 `FAILED_RESTORED`、`RECOVERY_FAILED`、`recordWarning` 等按 ssh-deploy 规则处理。任何失败或未决都暂停后续实例。
