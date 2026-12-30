# WxP Build Agent

独立的 Multica Agent，使用 [wxp-build](../../skills/wxp-build/SKILL.md)。通过原 Issue 评论的成员选择器 @ 提及，不加入 Delivery Squad，不配置 Autopilot。见 [角色职责](instructions.md)、[简介](description.md) 和 [接口依据](../../docs/WxP产品整包构建接口梳理.md)。

## 评论示例

- `@WxP Build Agent 构建 dataintegration 后端。`（使用已配置的工作区默认值）

- `@WxP Build Agent 打包 WiNEX数据平台，版本 develop_datafactory，未选迭代，应用 DF-基础框架，取 dev 分支最新代码。`
- `@WxP Build Agent 强制构建上面确认的工程，必须包含本次 PR 合并的变更。`
- `@WxP Build Agent 查一下上次打包结果，只查不重打。`

## 运行条件

构建站点固定在 Skill 内。Multica 仅维护三项变量，包括产品 `WXP_PRODUCT_NAME`、版本 `WXP_PRODUCT_BRANCH` 和会话原值 `WXP_TENANTSESSION`。认证过期时在 Multica 更新。不要把凭据写入仓库、命令或评论。

按 [受管资产发布流程](../../skills/README.md) 同步 Agent 和完整 Skill，使用 Node.js 20+。[默认配置](../../skills/wxp-build/config/defaults.json) 随 Skill 分发，工程前缀和模块分支仅适用于文件声明的产品版本。特殊工作区可显式覆盖；[rondo-sync](../../.claude/skills/rondo-sync/SKILL.md) 不回填内置默认值。

当前按整包页面已知参数提交，一次一个应用，可选择多个模块，未选租户，不生成轻量包。回执同时保留组合应用包和本模块制品包，前端优先交接已核实的组合应用包，后端交接模块包。脚本不额外触发组合打包，不支持切换源码分支、指定租户、下载或部署。真实写权限及多模块、指定迭代的服务端行为需在目标环境验证。离线测试在仓库根目录执行 `node --test validation/wxp-build.test.mjs`。
