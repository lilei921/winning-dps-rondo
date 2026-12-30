---
name: wxp-build
description: 在收到明确的 WxP 工程打包请求时，预览整包构建范围、核对分支和提交、发起普通或强制构建，或只读追查历史与模块制品名。
---

# WxP 工程打包

使用本 Skill 附带的 [执行脚本](scripts/wxp-build.mjs)，下文 `<script>` 替换为其绝对路径。在同一 Task 工作目录运行 Node.js 20+，不要在业务仓库或 Skill 目录保存运行文件。仅使用 Runtime 配置的 WxP 环境和密钥。缺少脚本、认证或权限时报告阻塞，不从评论取凭据或主机地址。

## 会话配置

构建站点使用 `config/defaults.json` 的 `apiHost`，不接受环境变量覆盖。Multica 直接提供 `WXP_PRODUCT_NAME`、`WXP_PRODUCT_BRANCH` 和 `WXP_TENANTSESSION`（单行原始值）。不读本机凭据文件。不要把会话写入命令、请求 JSON、计划、回执或评论。

[默认配置](config/defaults.json) 与脚本一同安装，普通模式、轮询间隔和超时由该文件管理。只在工作区产品和版本与配置中的适用范围一致时，使用内置前缀和预期模块分支。切换产品或版本后须重新核对。以下迭代、前缀和模块分支变量均为可选覆盖。

## 工作区默认值与工程简称

用户只说“构建 dataintegration 后端”时，`dataintegration` 是应用简称，不填入 `productName`。先用 `{}` 运行 catalog 获取默认范围，按实时应用编码核对。预演请求可写为 `{"app":"dataintegration"}`。要求前端时核对清单中相应的前端编码。禁止把名称相近的应用或前后端一起选中。

| 环境变量 | 用途 |
|---|---|
| `WXP_PRODUCT_NAME` | 默认产品名，对应 productName |
| `WXP_PRODUCT_BRANCH` | 默认产品版本分支，对应 version。切换产品时不继承 |
| `WXP_ITERATION` | 默认产品版本的迭代，`-1` 表示未选迭代 |
| `WXP_APP_PREFIX` | 应用编码前缀，仅在正式名称或完整编码没有命中时拼接简称精确匹配 |
| `WXP_MODULE_BRANCH` | 默认范围内预期的模块源码分支。仅用于核对，不能切换分支 |

用户明确指定的字段优先。可用 `moduleBranch` 表达明确要求的源码分支。实际模块分支不符时停止。提交仍复核预演时解析到的完整范围、实际分支和 Commit。环境变量缺失时使用显式输入，不能根据示例猜测。

## 清单发现

清单通过内部接口实时查询，不把应用、版本或构建工具名称静态固化到 Skill。将 `productName` 写入 UTF-8 JSON 后执行 `node "<script>" catalog request.json`，只读返回产品的版本清单；增加 `version` 后，同时返回该版本的应用和默认构建工具。需要按迭代查看应用时再增加 `iteration`，未选迭代填字符串 `"-1"`，不能只提供迭代。

产品、版本或应用不明确时先用此命令发现候选，不要猜测或套用示例。`catalog` 不生成模块构建计划、不刷新 Commit、不触发构建，也不保存清单快照。

## 预览和核对

将实际请求写入 UTF-8 JSON。下例仅说明格式，不能作为默认工程。

```json
{
  "productName": "WiNEX数据平台",
  "version": "develop_datafactory",
  "iteration": "-1",
  "app": "DF-基础框架",
  "modules": ["winning-dps-df-frame"],
  "mode": "normal"
}
```

- `version` 是产品版本分支。`iteration` 填明确未选的字符串 `"-1"` 或实际迭代全名。`app` 填应用显示名或编码。单模块可省略 `modules`，多模块逐项指定完整名称。每次只处理一个应用。选择租户、轻量包或切换源码分支的请求不能按此模板降级执行。
- `node "<script>" inspect request.json plan.json` 只读刷新提交并生成新计划文件。精确匹配失败时结合候选澄清。`targets` 是模块分支和 Commit 快照。核对已授权的工程、交付范围及 `mode`，普通用 `normal`，明确强制才用 `force`。发现不一致时先澄清，不要编辑生成的计划绕过检查。

## 提交和续查

只在当前 @mention 明确要求打包且范围已核实时执行 `node "<script>" build plan.json <comment-id>`。使用触发打包的原评论 ID，不能使用每次变化的 Run ID。脚本重新查验计划，提交前独占创建 `.wxp-build-<comment-id>.json`。保留回执，允许脚本轮询约 15 分钟，每 15 秒一次。

- 同一评论重入、断连、超时或发现回执时，使用 `node "<script>" status <comment-id>` 从原目录只读续查。单查已知历史用 `node "<script>" detail <buildLogId>`。回执仅在同目录防重，跨 Runtime 或目录丢失时依据原线程历史 ID 续查。无法判定是否已提交时请人工核对，不再发起构建。
- 依据提交前后的历史差集、版本、应用、时间和明细关联，配置 `WXP_BUILD_CREATOR` 时还核对创建人。服务端未返回关联 ID，最近 20 条记录窗口不足、候选冲突或实际 Commit 不一致时报告待核实。`submitted` 只表示受理情况，`timedOut` 表示等待超时。受理不确定时只列候选记录及其实际状态，不能认定归属。
- 回执同时列出“组合应用包名字” `app_pkg_version` 和“本模块制品包名字” `build_pkg_Name`，首选交接字段为 `packageName`，来源为 `packageSource`。WINNING_WEB 取本次组合应用包，补全 .zip。WINNING_MS 只取本模块制品包。组合包与模块包大小独立，`moduleSize` 仅属于模块，组合包大小由部署端 HEAD 核实。
- 只有状态 1 且所选包名可核实时才报告本次新包。前端组合包早于本次构建、缺失或应用类型不明确时回执保留两列并说明待核实。7 表示本次未执行，不能把复用记录当成新包。单查历史时按工作区产品和版本的应用清单识别类型。不要公开制品地址。
