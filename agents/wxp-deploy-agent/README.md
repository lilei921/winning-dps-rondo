# WxP Deploy Agent

独立的 Multica Agent，绑定 [wxp-deploy](../../skills/wxp-deploy/SKILL.md)，不加入 Squad，不配置 Autopilot。见 [简介](description.md) 和 [角色边界](instructions.md)。与 [WxP Build Agent](../wxp-build-agent/README.md) 通过构建历史 ID、模块、分支和 Commit 交接。部署不要求重新打包。

## @mention 示例

- `@WxP Deploy Agent 预演把上面 DF-基础框架的成功制品部署到 96 的 51980，只检查。`
- `@WxP Deploy Agent 将上面确认的数据集成后端部署到 96 的 6810，再部署对应的数据集成前端。`
- `@WxP Deploy Agent 查询部署 frame-51980.<原评论ID> 的结果。`
- `@WxP Deploy Agent 回滚 96 的 frame-51980.<原评论ID>，恢复到这次部署之前。`

## 实现范围

依据 [部署设计](../../docs/deployment/97-wxp-artifact-auto-deployment-design.md) 和 [96 环境说明](../../docs/deployment/96-server-deployment-guide.md)。本地由 `wxp-deploy.mjs` 校验制品并编排 SSH，96 通过 Bash 执行 `remote.sh`。发布时同步两个脚本。本地会话支持 `WXP_TENANTSESSION` 或 `WXP_TENANTSESSION_FILE`。远端按模块识别主 JAR，支持分段下载。运行条件、下载参数和命令见 [Skill](../../skills/wxp-deploy/SKILL.md)。

预演只检查制品明细和当前实例，不下载、不启停、不写部署记录。用普通 Linux 用户在仓库根目录执行 `node --test validation/wxp-deploy.test.mjs`，需要 Node.js 22.2+ 和上述 Linux 工具。测试使用临时目录和本地回环 HTTP 服务，不连接 WxP 或 96。
