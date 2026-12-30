# WxP Deploy Agent

单一 Multica 部署 Agent，绑定 [wxp-deploy](../../skills/wxp-deploy/SKILL.md) 和 [ssh-deploy](../../skills/ssh-deploy/SKILL.md)，不加入 Squad，不配置 Autopilot。见 [简介](description.md) 和 [角色边界](instructions.md)。与 [WxP Build Agent](../wxp-build-agent/README.md) 通过成功构建历史、模块、分支和完整 Commit 交接。

## 使用示例

- `@WxP Deploy Agent 预演把上面 DF-基础框架的成功制品部署到 96 的 51980，只检查。`
- `@WxP Deploy Agent 将上面确认的数据集成后端部署到 96 的 6810。`
- `@WxP Deploy Agent 只使用 WxP 将指定制品部署到 96 的 51980，禁止降级。`
- `@WxP Deploy Agent 使用 SSH 将指定制品部署到 96 的 6820。`
- `@WxP Deploy Agent 查询部署 frame-51980.<原评论ID> 的结果。`
- `@WxP Deploy Agent 回滚 96 的 SSH 部署 frame-51980.<原评论ID>。`

## 安装和迁移

1. 使用包含本次改动的 Rondo CLI 执行工作区供给。先预演确认已有的 `WxP Deploy Agent` 沿用原 ID。若工作区此前已改为 `Deploy Agent`，则按原 ID 改回 `WxP Deploy Agent`。两种情况均绑定两个部署 Skill。新旧名称同时存在时先核实归属。旧 CLI 仅按名称创建，不能用于这次改名。
2. 迁移期间暂停发起新部署。按 [受管清单](../../workspace-config/provisioning.json) 供给后，先同步 ssh-deploy，再同步 wxp-deploy，回读两个包的文件和 Agent 绑定。重新预演旧计划，原 SSH 部署仍可按 ID 续查。切换前先核查历史未决任务，旧版和人工操作不共享新索引。
3. Runtime 保留构建会话和原 SSH 配置，另注入运维 Cookie。两个包不相邻时为统一入口设置 `DEPLOY_SSH_DIR`。同一实例的所有执行者必须使用同一个持久化 `DEPLOY_STATE_DIR`。配置、输入及状态说明见两个 Skill。

## 验证

在仓库根目录使用 Node.js 22.2+ 运行 `node --test validation/wxp-deploy.test.mjs validation/wxp-build.test.mjs`。SSH 完整回归需用 Linux 普通账户执行 `node --test validation/ssh-deploy.test.mjs`。测试拦截外部请求或使用本地回环服务。真实调用边界见 [Ansible 实测](../../docs/WxP微服务Ansible部署实测.md) 和 [96 环境说明](../../docs/deployment/96-server-deployment-guide.md)。
