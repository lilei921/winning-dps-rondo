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

标准工作区配置共六项。以下四项为非敏感值，另在 Multica Agent 环境变量中直接维护构建会话 `WXP_TENANTSESSION` 和完整运维 Cookie `WXP_COOKIE`，不填文件路径。构建和运维站点由 Skill 固定。仅在受信内网使用 HTTP。

```dotenv
WXP_PRODUCT_NAME=WiNEX数据平台
WXP_PRODUCT_BRANCH=develop_datafactory
WXP_GROUP_NAME=WiNEX数据平台_DF_应用开发96
DEPLOY_SERVER=172.17.1.96
```

[共享默认配置](../../skills/ssh-deploy/config/defaults.json) 管理模式、迭代、目录、端口、SSH 账户、制品源和传输参数。目标按服务器 IPv4 分组，未登记时不继承其他主机目标。前端运维同样使用 web 映射进行健康检查。特殊工作区按需用同名环境变量覆盖，详见 [SSH Skill](../../skills/ssh-deploy/SKILL.md)。

切换到默认配置前先确认新文件已发布、直接会话已注入，核对状态目录和有效配置摘要。默认状态目录是运行账户的 `.winning-deploy`。使用其他账户或多 Runtime 的工作区保留原来的共享目录。

## 供给和迁移

1. 暂停发起新部署。使用原版本按原 ID 核清未决记录。所有执行同一实例的 Runtime 必须共享持久的 `DEPLOY_STATE_DIR`。若原目录包含旧版 `96/<target>/head`，核实归属并保留备份，将整个实例记录目录迁移至 `<服务器IPv4>/<target>/`，不可覆盖已有记录或仅删除索引。旧版没有配置摘要，历史查询和回滚须保留原版本与配置。新旧计划不能混用。
2. 按 [受管清单](../../workspace-config/provisioning.json) 先预演供给，沿用原 Agent ID。旧名称 `Deploy Agent` 通过受管迁移恢复为 `WxP Deploy Agent`，两个名称同时存在时核实归属。先同步完整 ssh-deploy，再同步 wxp-deploy，回读 Agent 指令和两个 Skill 的脚本。目录不相邻时设置 `DEPLOY_SSH_DIR`。
3. 注入工作区配置后先用 `resolve` 核对产品、分组、服务器、制品及目标，再用 `plan` 检查实际实例。配置有变化时重新预演。切勿将会话、制品 URL 或私钥写入仓库。

## 验证

仓库根目录使用 Node.js 22.2+ 运行 `node --test validation/wxp-deploy.test.mjs validation/wxp-build.test.mjs`。SSH 完整隔离回归在 Linux 普通账户执行 `node --test validation/ssh-deploy.test.mjs`。测试拦截外部请求或使用本地回环服务。真实接口依据见 [Ansible 实测](../../docs/WxP微服务Ansible部署实测.md) 和 [微服务运维 API](../../docs/WxP微服务运维API梳理.md)。
