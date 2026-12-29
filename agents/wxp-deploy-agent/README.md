# WxP Deploy Agent

独立的 Multica Agent，绑定 [wxp-deploy](../../skills/wxp-deploy/SKILL.md)，不加入 Squad，不配置 Autopilot。见 [简介](description.md) 和 [角色边界](instructions.md)。与 [WxP Build Agent](../wxp-build-agent/README.md) 通过构建历史 ID、模块、分支和 Commit 交接。部署不要求重新打包。

## @mention 示例

- `@WxP Deploy Agent 预演把上面 DF-基础框架的成功制品部署到 96 的 51980，只检查。`
- `@WxP Deploy Agent 将上面确认的数据集成后端部署到 96 的 6810，再部署对应的数据集成前端。`
- `@WxP Deploy Agent 查询部署 frame-51980.<原评论ID> 的结果。`
- `@WxP Deploy Agent 回滚 96 的 frame-51980.<原评论ID>，恢复到这次部署之前。`

## 实现范围

依据 [部署设计](../../docs/deployment/97-wxp-artifact-auto-deployment-design.md) 和 [96 环境说明](../../docs/deployment/96-server-deployment-guide.md)。本版用 Node.js ESM 脚本完成本地编排和远端操作，不依赖 Rondo CLI、Python 或额外 npm 包。发布时须包含 Skill 下的两个脚本。环境登记来源于文档，实际使用前需在目标机验证工具、包结构、目录、健康检查以及启停脚本。仓库资产不代表已上线。

运行条件和命令见 [Skill](../../skills/wxp-deploy/SKILL.md)。离线测试需要 Node.js 22.2+ 和 Info-ZIP 的 `unzip` 在 PATH 中，执行 `node --test validation/wxp-deploy.test.mjs`。测试使用临时目录、模拟接口和模拟进程，不连接服务器。
