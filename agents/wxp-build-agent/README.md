# WxP Build Agent

独立的 Multica Agent，使用 [wxp-build](../../skills/wxp-build/SKILL.md)。通过原 Issue 评论的成员选择器 @ 提及，不加入 Delivery Squad，不配置 Autopilot。见 [角色职责](instructions.md)、[简介](description.md) 和 [接口依据](../../docs/WxP产品整包构建接口梳理.md)。

## 评论示例

- `@WxP Build Agent 构建 dataintegration 后端。`（使用已配置的工作区默认值）

- `@WxP Build Agent 打包 WiNEX数据平台，版本 develop_datafactory，未选迭代，应用 DF-基础框架，取 dev 分支最新代码。`
- `@WxP Build Agent 强制构建上面确认的工程，必须包含本次 PR 合并的变更。`
- `@WxP Build Agent 查一下上次打包结果，只查不重打。`

## 运行条件

通过 [rondo-sync](../../.claude/skills/rondo-sync/SKILL.md) 按工作区维护构建会话与默认产品、分支、迭代、应用编码前缀。会话过期时使用定向轮换，完整同步只补缺项。

按 [受管资产发布流程](../../skills/README.md) 供给 Agent 并同步 Skill 及脚本。Runtime 需安装 Node.js 20+，按 [会话配置](../../skills/wxp-build/SKILL.md#会话配置) 注入 `WXP_TENANTSESSION`，或设置 `WXP_TENANTSESSION_FILE` 指向受控密钥文件。可配置 `WXP_API_HOST`（可信 HTTPS 源）和 `WXP_BUILD_CREATOR`（密钥对应的历史记录 `create_by`，用于排除其他人的构建）。不要把密钥放进评论、配置清单或脚本。仅对本机 wxp-mcp 的配置不会自动传给 Agent。

当前按整包页面已知参数提交，一次一个应用，可选择多个模块，未选租户，不生成轻量包。回执同时保留组合应用包和本模块制品包，前端优先交接已核实的组合应用包，后端交接模块包。脚本不额外触发组合打包，不支持切换源码分支、指定租户、下载或部署。真实写权限及多模块、指定迭代的服务端行为需在目标环境验证。离线测试在仓库根目录执行 `node --test validation/wxp-build.test.mjs`。
