# WxP Deploy Agent

部署 Agent 独立响应 Multica Issue 中的 Human 直接提及，绑定 [wxp-deploy](../../skills/wxp-deploy/SKILL.md) 和 [ssh-deploy](../../skills/ssh-deploy/SKILL.md)，不加入 Squad，不配置 Autopilot。见 [简介](description.md) 和 [角色边界](instructions.md)。

## 使用示例

以下前三种快捷输入均授权在当前工作区配置的测试范围内部署。仅核对时明确写“查询”或“预演”。

- `@WxP Deploy Agent winning-dps-df-dataintegration-web`
- `@WxP Deploy Agent DF-集成调度-Web`
- `@WxP Deploy Agent winning-dps-df-dataintegration-web-<应用包时间戳>.zip`
- `@WxP Deploy Agent 预演 DF-集成调度-Web，只检查。`
- `@WxP Deploy Agent 将上面确认的 winning-dps-df-dataintegration 部署到 6810。`
- `@WxP Deploy Agent 只使用 WxP 部署上面确认的 DF-基础框架，禁止降级。`
- `@WxP Deploy Agent 查询部署 frame-51980.<原评论ID> 的结果。`
- `@WxP Deploy Agent 回滚 SSH 部署 frame-51980.<原评论ID>。`

## 前后端分流

按实时应用类型选择通道。WINNING_WEB 使用[前端运维](../../docs/WxP前端运维部署接口与实测.md)，WINNING_MS 使用微服务运维。前端须匹配本次构建的应用整包和唯一主机，配置中的 web 目录用于定位静态站点。前端整包缺失或与模块包不一致时不自动改用 SSH。SSH 模块更新仅在用户明确指定后执行。

## Runtime 配置示例

以下是该工作区的示例值，脚本没有内置这些地址或应用。每个 Runtime 使用同一套经核实的配置。WxP 平台站点、构建站点和实际应用服务器相互独立。切换站点时同时更换对应会话。仅在受信测试网络使用 HTTP。

```dotenv
WXP_API_HOST=https://wxpcpp.winning.com.cn:2443
WXP_BASE_URL=http://172.16.7.77:8089
WXP_PRODUCT_NAME=WiNEX数据平台
WXP_PRODUCT_BRANCH=develop_datafactory
WXP_ITERATION=-1
WXP_GROUP_NAME=WiNEX数据平台_DF_应用开发96
WXP_ARTIFACT_ORIGINS=http://172.16.7.77:18081,http://172.16.0.198:2200
DEPLOY_SERVER=172.17.1.96
DEPLOY_MODE=auto
DEPLOY_APP_ROOT=/winning/app
DEPLOY_APP_VERSION=1.0.1
DEPLOY_LOG_ROOT=/winning/log
DEPLOY_WEB_PORT=8888
DEPLOY_SSH_USER=winning
DEPLOY_SSH_TARGETS=[{"module":"winning-dps-df-frame","port":51980},{"module":"winning-dps-df-dataintegration","port":6810},{"module":"winning-dps-df-dataintegration","port":6820},{"module":"winning-dps-df-dataintegration-web","web":"webui-integration"}]
```

另通过 Runtime 密钥配置注入 `WXP_TENANTSESSION` 和 `WXP_COOKIE`，或使用对应后缀为 `_FILE` 的绝对路径变量。SSH 登记只列实际允许的备用目标。若不允许更新 6820，应从登记中移除该项。前端即使使用平台也要保留 web 站点映射和 DEPLOY_WEB_PORT，供部署后验证。仅使用平台微服务的工作区可不配置 SSH 登记。参数边界见两个 Skill。

## 供给和迁移

1. 暂停发起新部署。使用原版本按原 ID 核清未决记录。所有执行同一实例的 Runtime 必须共享持久的 `DEPLOY_STATE_DIR`。若原目录包含旧版 `96/<target>/head`，核实归属并保留备份，将整个实例记录目录迁移至 `<服务器IPv4>/<target>/`，不可覆盖已有记录或仅删除索引。旧版没有配置摘要，历史查询和回滚须保留原版本与配置。新旧计划不能混用。
2. 按 [受管清单](../../workspace-config/provisioning.json) 先预演供给，沿用原 Agent ID。旧名称 `Deploy Agent` 通过受管迁移恢复为 `WxP Deploy Agent`，两个名称同时存在时核实归属。先同步完整 ssh-deploy，再同步 wxp-deploy，回读 Agent 指令和两个 Skill 的脚本。目录不相邻时设置 `DEPLOY_SSH_DIR`。
3. 注入工作区配置后先用 `resolve` 核对产品、分组、服务器、制品及目标，再用 `plan` 检查实际实例。配置有变化时重新预演。切勿将会话、制品 URL 或私钥写入仓库。

## 验证

仓库根目录使用 Node.js 22.2+ 运行 `node --test validation/wxp-deploy.test.mjs validation/wxp-build.test.mjs`。SSH 完整隔离回归在 Linux 普通账户执行 `node --test validation/ssh-deploy.test.mjs`。测试拦截外部请求或使用本地回环服务。真实接口依据见 [Ansible 实测](../../docs/WxP微服务Ansible部署实测.md) 和 [微服务运维 API](../../docs/WxP微服务运维API梳理.md)。
