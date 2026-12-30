---
name: wxp-deploy
description: 按应用类型识别 WxP 前端运维和微服务运维，核对应用整包、模块 ZIP、目标及升级历史，支持预演、更新、查询和 SSH 回滚。
---

# WxP 更新部署

仅处理已授权的测试环境。使用 Node.js 20+ 运行 [统一入口](scripts/wxp-deploy.mjs)，下文 `<cli>` 为其绝对路径。同时安装完整 ssh-deploy，复用配置、应用发现、构建校验、请求登记和部署调度代码。两包不相邻时用 `DEPLOY_SSH_DIR` 指向已安装的 ssh-deploy 根目录。不自行拼接远程命令或调用写接口。

## Runtime 配置

| 环境变量 | 用途 |
|---|---|
| `WXP_TENANTSESSION` | 构建会话原始值 |
| `WXP_PRODUCT_NAME` / `WXP_PRODUCT_BRANCH` | 产品名与产品版本分支 |
| `WXP_COOKIE` | 运维完整 Cookie 原值，保留重名项，仅发往对应运维源 |
| `WXP_GROUP_NAME` / `DEPLOY_SERVER` | 测试分组全名与目标服务器 IPv4 |

以上六项由 Multica 直接维护。会话过期时更新相应变量，不读本机凭据文件、不将 Cookie 写入配置、命令或评论。构建和运维站点固定在 ssh-deploy/config/defaults.json，不接受环境变量覆盖。

部署参数由两个入口共用的 ssh-deploy/config/defaults.json 提供。加载完整 ssh-deploy 包，保留 config 与 scripts 的相对位置。其余可选参数可显式覆盖，详见 ssh-deploy。服务器变更后重新核对登记，不能跨主机复用目标。状态目录默认使用运行账户主目录下的 .winning-deploy，多 Runtime 应通过 DEPLOY_STATE_DIR 共享原持久目录。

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
  "packageName": "winning-dps-df-dataintegration-web-<应用包时间戳>.zip",
  "requestId": "<原评论ID>"
}
```

| 命令 | 行为 |
|---|---|
| `node "<cli>" resolve request.json` | 只读解析应用、模块、成功构建和部署候选。返回 identity、scope、targets、fact 或 candidates。ready 不表示已预演或已部署 |
| `node "<cli>" artifact request.json` | 核对构建明细，前端还对受信应用包地址做无凭据 HEAD |
| `node "<cli>" plan request.json plan.json` | 重新解析并只读预演。新文件保存实际目标、通道 channel、降级原因 fallback、原状态及制品。不下载完整包或提交任务 |
| `node "<cli>" apply plan.json` | 仅在当前 Human 授权后使用。复核配置、应用、制品和实例，独占登记后最多提交一次 |
| `node "<cli>" status <部署ID>` | 使用原 Runtime 配置按原渠道续查 |
| `node "<cli>" rollback <部署ID> <新评论ID>` | 仅限明确授权的当前 SSH 成功部署。禁止跨通道回滚 |

## 解析与选择

1. 直接 @Agent 加完整包名、正式应用编码或显示名是约定的部署快捷指令。只查询、预演、引用或有否定和疑问时不 apply。先运行 resolve。按产品和版本实时查询应用及模块，app 精确匹配显示名或编码。多模块用 module 指定。完整 packageName 只提供候选线索，按应用构建历史和成功明细精确核对原包。复用或跳过记录不能代替原始成功构建。
2. 应用输入优先传用户指定历史或当前线程、同一 Issue 中唯一匹配的 WxP Build Agent 成功回执，附上已知 branch、commit、packageName 交叉校验。仅有应用时最多检查 20 条，返回至多 5 条候选，不能擅自选最新。包名反查最多检查 100 次构建，历史列表上限 50 页，超限时请用户指定历史 ID。
3. 通过 getGroupTree 按分组全名定位，findEnvByGroup 确认测试环境，按 identity.appType 分流。WINNING_MS 通过 getNodeList 查询微服务，WINNING_WEB 按下文使用独立前端清单。合并同模块的 SSH 登记。多目标只接受用户明确选择的 target，不能自动部署全部。前端站点不要求用户提供端口。仅使用 SSH 时跳过运维平台，仍须通过构建平台复核。
4. 微服务 auto 优先 WxP，适用于已运行、支持 Ansible 更新且预检通过的实例。不得初始部署、升级数据库或 JDK。仅在提交前运维会话缺失或过期、只读服务不可达、节点未登记、本地无对应制品或部署类型不支持时允许转入已登记的 SSH 目标。权限不足、歧义、范围冲突或安全检查失败均停止。SSH 可选 transfer=direct 或 scp。
5. 唯一部署 ID 为 `<target>.<原评论ID>`。当前实例已有同一制品、未决任务、相同 ID 或计划已变更时禁止提交。中断和结果不明时只能续查。不得改配置、通道、状态目录或请求 ID 强行重试。

## 前端运维

1. 使用随包的 [webclient.mjs](scripts/webclient.mjs)。前端不依赖微服务实例或 Ansible。resolve 返回 webclient 工作目录、当前版本、主机归属和应用整包。应用编码、应用 ID、产品版本、分组与主机必须一致。前端站点端口只用于健康检查。
2. 前端优先使用“组合应用包名字” app_pkg_version，可直接粘贴不带 .zip 的版本名。用模块 ZIP 反查时也选择该次有效组合包。fact.packageName、plan.request.packageName 和 plan.info.name 均为实际组合包 ZIP，info.size 由 app_pkg_url 的 HEAD 响应取得，模块包仅用于追溯。校验组合包版本时间戳位于本次成功构建起止时间内。组合包为空、blocked 或 ready=false 时停止。后端使用“本模块制品包名字” build_pkg_Name。明确指定 SSH 时只允许实际模块 ZIP，不替换用户指定的整包。
3. 前端 auto / wxp 通过 /cluster/app/win/webclient 和 /cluster/core 核对 ds_midnode、ds_deploy_history、ds_appinfo。应用包须在本地清单精确命中。预演显示 before.kind=webclient、version、nextVersion、nextRelease、size。缺包时说明需要核对单个制品同步。禁止自行勾选云端、删除原文件或切到 SSH。
4. 只有 apply 可触发 deploy_onclick，单节点单制品也可能出现“确认批量部署吗?”。仅接受已验证的 CONF_ 交互一次。超时、异常或额外交互时不得补发。status 需核对唯一新增升级记录、新旧版本、releaseid、部署时间及站点入口、JS 和存在的 CSS。FULL 展示日期、历史分支列或终端百分比不能独立证明成功。

## 结果解释

- `SUBMITTED` 表示任务受理。用原 ID 查询，按需每 20–30 秒复核。微服务比对两类日志新增 ID、成功内容、节点版本、releaseid、部署时间和运行状态。普通“更新部署”日志、旧进程可访问或单次状态刷新均不能确认成功。
- `SUCCEEDED` 仅表示对应通道已满足设定检查，未验证登录后的业务接口。WxP 无明确终态、提交超时、服务端失败、恢复异常或证据冲突时保留未决记录。报告 `UNKNOWN` 和可核实信息。禁止重发、改渠道、自动回滚或删除状态文件，须结合平台后台任务和服务器状态人工核实。
- SSH 的 `FAILED_RESTORED`、`RECOVERY_FAILED`、`recordWarning` 等按 ssh-deploy 规则处理。任何失败或未决都暂停后续实例。
