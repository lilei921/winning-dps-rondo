# WxP 微服务 Ansible 更新部署实测

2026-12-30，96 测试环境，DF-基础框架 `winning-dps-df-frame`，端口 `51980`。以下时间均为北京时间。

## 1. 结论与验证范围

**本次验证了不建立 Web SSH 也能通过 HTTP 提交 Ansible 更新请求。平台已受理，尚无证据证明已执行完成。** 此结论只适用于本次站点、节点类型及制品。客户端没有建立 WebSocket，也没有调用 `registerWebSshSession`。没有确认服务端是否复用了其他会话，不能由客户端行为反推后台实现。

本次只向 WxP 发送一次更新提交。为独立核验，另用普通 SSH 只读查询服务器文件、进程和已有作业状态。该连接未用于发起部署、传输制品或发送启停指令。没有改动旧作业记录。

## 2. 目标与制品

| 核对项 | 本次取值 |
|---|---|
| 环境 | WiNEX数据平台_DF_应用开发96，`test224`，类型 `test` |
| 目标 | `172.17.1.96:51980`，`deploytype=ansidepl` |
| 目录 | `/winning/app/winning-dps-df-frame/1.0.1/51980` |
| 构建历史 | `78403eb43cc3411fb909b2e557829bc9`，构建 ID `2137822506583605248357323` |
| 模块分支与 Commit | `dev`，`a9effd24b6a4efc80dd9bb1afc9f09653f198ad2` |
| 包名 | `winning-dps-df-frame-20261229160636.zip` |
| 大小 | 797,378,461 字节，制品源 HEAD 与本地构建明细一致 |
| 运维制品 ID | `0ee9155e1de7414a82b83b67ae761263` |

构建身份来自 12 月 29 日已有的成功回执、制品检查记录和本地预演明细。本次使用运维站点查询制品，未重新打包。构建端复查可用 [整包构建接口](WxP产品整包构建接口梳理.md) 中的 `queryBuildDetailLog`，它需要构建平台的 `TENANTSESSION`。运维平台的包列表不带 Commit，不能仅凭包名反推 Commit。

## 3. 调用链

下表按依赖关系整理。现场已有分组 ID，先反查环境和节点，再交叉核对环境列表。

### 3.1 认证和目标定位

使用 [WxP 微服务运维 API 梳理](WxP微服务运维API梳理.md) 中的 Cookie 复用方式。用独立 HTTP 客户端向受信的 `WXP_BASE_URL` 发送完整 `WXP_COOKIE`，拒绝跳转。Cookie 不发送给制品源或应用。认证异常、返回登录页或业务失败时停止。接口先检查 HTTP，再检查业务码、成功标记和数据结构。

下表的相对接口均以 `/cop/msops/` 为前缀，绝对路径除外。示例符号 `G`、`E`、`N`、`A` 分别代表当前分组 ID、环境 ID、节点 ID 和节点业务 appid。执行时应从上一阶段响应取值，不能把这个环境中相同的分组 ID 和环境 ID 当作通用规则。

| 顺序 | 请求 | 入参与结果 |
|---|---|---|
| 1 | GET `/api/v1/cop/portal/getEnvList` | 按环境编码、类型、名称唯一匹配，取 E。首次定位分组可用 `POST getGroupTree`，本次已有分组 G |
| 2 | GET `findEnvByGroup?groupId=G` | 核对返回环境与 E 一致 |
| 3 | POST `getNodeList` | `{"id_group":"G","appDeployType":"main"}`。按分组、应用、IP、端口唯一匹配，取 N、A、product_version_id 和部署前状态 |
| 4 | POST `getDeployFullAddr` | `{"nodeId":"N"}`，校验完整实例目录 |
| 5 | POST `getMiddeplSelectInit` | `{"nodeId":"N"}`，查看迭代不一致提示和云端查询开关 |
| 6 | POST `getIterationList` | `{"productVersionId":"<节点的 product_version_id>","groupId":"G"}`，识别默认迭代 |
| 7 | POST `getPackageListEnhanced` | `{"nodeId":"N","cloudSelect":false,"pageIndex":0,"pageSize":100}`，按模块分支、包名、releaseid 和制品来源匹配 |
| 8 | POST `getDeployPrecheck` | `{"nodeId":"N","version":"winning-dps-df-frame-20261229160636","iterationId":"","mode":"update"}` |
| 9 | HEAD 制品链接 | 不带运维 Cookie，禁止跳转，核对来源、路径和 Content-Length |
| 10 | 查询部署前基线 | 留存节点版本、操作时间、升级和操作日志 ID、应用响应与启动日志，见第 4 节 |

**迭代选择。** 此包在构建时未指定迭代。若沿用节点默认迭代 `V6.0.2404.30`，列表会漏掉目标包。查询时省略 `iterationId`，匹配行的 `iteration_id` 及 `iteration_name` 均为空。本地和云端都能命中同一 releaseid，部署选用本地列表。分页从 0 开始，曾观察到短页之后仍有数据，不宜遇到短页即停止。

**预检结果。** `deployState=UPDATEDEPL`、`jdkCheckPassed=true`、`needCheckUpdate=true`、`useAnsibleDeployMS=true`、`isWxpCloudServer=false`、`dbPatch.total=0`。这些字段说明当前节点可进入更新部署选择，不能作为完成凭据。

### 3.2 单次提交

`POST /cop/msops/deploySelectedPackage`，Content-Type 为 `application/json`。以下为本次请求，已替换节点标识和制品地址。

```json
{
  "nodeId": "N",
  "releaseid": "0ee9155e1de7414a82b83b67ae761263",
  "sourceUrl": "<同一制品行的 links>",
  "resourceName": "winning-dps-df-frame-20261229160636.zip",
  "version": "winning-dps-df-frame-20261229160636",
  "iterationId": "",
  "iterationName": "",
  "deployState": "UPDATEDEPL",
  "selectOnCloud": false,
  "isrestart": true,
  "isAnsibleDeploy": true,
  "confDbUpdate": false
}
```

`releaseid`、`links`、`rname`、`code`、迭代字段取自同一条平台制品记录。节点原本运行，本次选择更新并重启，关闭关联数据库升级。不额外发出 nodeStop、nodeStart 或 nodeRestart。

当前页面 `MsOpsMain-B-xdH-x7.js` 的单节点更新对 `ansidepl` 节点调用 `ensureTerminal`，建立 WebSocket 后注册 `registerWebSshSession`。本次 HTTP 客户端省略这两步。页面另一分支 `deployAnsiblePackage → getAnsibleDeployStatus(taskId)` 主要面向 Docker 等类型，不能因为选择了 Ansible 就假定本次返回相同的任务 ID。

**实收响应摘要。** 本地 13:35:22 发出，耗时约 172 ms。HTTP 200，业务码 `20000`，`success=true`、`failed=false`，顶层消息“成功”。`data` 仅包含 `message`、`nodeId`、`version` 三个字段，消息为“更新部署任务已提交”。没有 `taskId`、执行终态或后台日志位置。客户端保留了脱敏摘要，未保存响应中 nodeId、version 的原值。

## 4. 部署结果查询

每次查询均限定在同一个环境和节点。两个日志接口的 `page` 从 0 开始，按 `data.list` 和 `data.total` 读取。出现大量并发记录时向后分页，直到覆盖部署前快照时间。

| 目的 | 请求和请求体 | 判定方式 |
|---|---|---|
| 确认操作落库 | POST `getOperationLogs`，`{"nodeId":"N","page":0,"pageSize":20}` | 取新增 ID，检查 nodeId、operetaType、operatetime、version、content。注意接口原始拼写 |
| 确认升级记录 | POST `getDeployUpgradeLog`，`{"nodeId":"N","appid":"A","page":0,"pageSize":20}` | 比较前后 ID 差集，核对 preVersion、version、时间和内容。历史有仅写“更新部署”的记录，不能据此判定成功 |
| 核对实际登记版本 | POST `getNodeList`，请求同上 | 复核 version、releaseid、deploytime、run_status、check_at。deployversion 为目录版本 1.0.1，不能用于判断这次包是否生效 |
| 检查启动日志 | POST `downloadLog`，`{"nodeId":"N","type":"log"}` | 读取有限长度的实例日志，按此次提交时间过滤启动完成、绑定端口和启动失败信号。不要输出原始业务日志 |
| 检查 HTTP | GET `/swagger-resources`，直连 96 的 51980，不带平台 Cookie | 验证 HTTP 200、非空 JSON 列表和资源字段，只证明应用能响应此接口，未覆盖实际业务 |
| 查看历史候选 | POST `getDeploymentHistory`，`{"appId":"A","appBranch":"dev","limit":20}` | 本次另查 main。与升级日志属于不同记录集，不能把升级 ID 当作回滚 ID |

### 4.1 这次查到了什么

- 提交前两类日志的 total 分别为 138 和 380，首次回查变为 139 和 381。两接口均返回字符串 total，比较和分页时应先转换为数字。调用 `downloadLog` 本身也会增加 download 类型的操作日志，不能以总数增长判定部署。
- 两个列表出现**同一条记录** `06aa24bbeb214ca39974bfd45efe2e5a`，节点一致，平台时间 `2026-12-30T13:35:31`，`operetaType=deploy`，`content=更新部署`。这是两种视图，不能视作两份独立的执行成功证据。客户端和服务器时钟相差约 8 秒，不能用这两个时间直接计算排队时间。
- 升级记录中 `preVersion` 和 `version` 同为目标包版本，实际部署前的节点版本为 `winning-dps-df-frame-20261217131207`。原版本必须在提交前单独保存。
- `POST getAnsibleTaskHistory` 按页面传 `{}` 和按节点带分页查询均返回空列表。`getDeploymentHistory` 按 dev、main 均为空。`POST getUpgradeHistoryDetail` 以本条日志 ID 查询返回 HTTP 404，不能把日志 ID 当成可轮询 taskId。
- 以目标 IP、模块名和提交时间窗口过滤 `/cop/shellLog/loadOperateLogList`、`/cop/shellLog/loadFileOperateLogList`，本次查询未命中。按本次提交路径查询 `/api/v1/log/link/search/links` 也未命中。空结果无法证明后台没有执行。

### 4.2 区分同时段的 SSH 部署

下表的提交与 API 观测时间取自客户端，SSH 执行和应用启动时间取自服务器。

| 时间 | 事件 | 如何归因 |
|---|---|---|
| 13:32:32 | 之前独立 SSH 作业 `frame-51980.preview-20261230-1310` 记录 RECOVERY_FAILED | 已核对旧版 boot 目录完整指纹与第一次部署前一致，作业已退出 |
| 13:33:01 | 旧版应用启动完成，PID 55783 | 早于 WxP 请求。HTTP 可用，平台 `run_status=0`、`check_at=13:29:54` 已过时，刷新也未立即纠正 |
| 13:35:22 | WxP 提交一次 Ansible 更新 | 关闭数据库升级，无终端会话 |
| 13:35:30 | 首次回查发现目标制品的 deploy 日志 | 节点仍登记 12 月 17 日版本，不能据日志认定切换 |
| 13:43:16 | 另一个 SSH 作业 `frame-51980.redeploy-20261230-1340` 开始 | 同一实例、同一制品。之后即使文件变化，也不能单独作为 WxP 的执行证明 |

旧版主 JAR 的 SHA-256 为 `0cb91ff1103a3ad45e1c56fc13e1e0436e49c8c9099130d35e87348d7bf31502`，本地已核验目标包中的主 JAR 为 `c21860c9c587379c945923fadcd58a0d3885d84d64382672f3aceafb23a8f608`。旧版通过只读 SSH 复算的 boot 完整指纹为 `ed6a59269f7543428eda417ef9c990eaea76feb34493645563aa4434e4c9dc66`。

| 服务器时间 | 交叉验证结果 |
|---|---|
| 13:51:33 | SSH 作业时间线仍为 prepare，监听 PID 55783 |
| 13:51:34 | SSH 作业进入 switch，51980 暂无监听 |
| 13:51:41 | 独立只读复核主 JAR 摘要已匹配目标版本，boot/patch 存在，新 Java 进程 PID 59879 |
| 13:52:23 | WxP 下载的实例日志中出现本次端口绑定和应用启动完成记录 |
| 13:52:34 | SSH 作业记录 SUCCEEDED，连续 3 次检查通过，5 个日志文件。SSH 作业自身未检查 HTTP |
| 13:52:35 起（客户端） | 独立 HTTP 检查连续返回 200，Swagger 资源结构有效。未验证需要登录的业务接口 |

**截止客户端 13:53:16，结论为服务器目标程序已启动，WxP 请求已受理、执行结果未知。** 平台仍登记 `winning-dps-df-frame-20261217131207`，`releaseid=b4430c659a5b4d0c900b2e93c8c12e81`，部署时间为 12 月 17 日 13:49:51。升级日志共 139 条，操作日志共 383 条，相对基线仅多 1 条 deploy 和 2 条 download。未取得本次 Ansible 作业的终态。

调用 `POST /cop/msops/refreshNodeStatus`，请求体 `{"nodeId":"N"}`，返回 `run_status=0`，随后再次查询列表仍为 0。其 `check_at=13:52:09` 早于应用启动完成时间。之前也观察到 13:33 已可访问的旧进程直到约 13:50 才在查询中显示运行。不能用单次状态判断服务已经停止，更不能因此重复启停。

本次只观察到 SSH 作业对应的实际切换。不能证明省略 Web SSH 后 Ansible 能独立完成，也不能断定未建立 Web SSH 就是未取得结果的原因。平台后台是否仍可能延迟执行，需要核查服务端任务日志。

本次保留 41 份定时及手动回查快照，全部显示同一旧版，仅 13:51:46 和 13:52:10 两次 HTTP 检查未通过，均落在 SSH 切换后的启动窗口。其他 39 次 HTTP 检查通过，包含旧进程仍运行的时间，因此 HTTP 成功本身不能证明版本已更新。

## 5. 自动化处理建议

1. 提交之前保存唯一请求标记、原版本、releaseid、节点状态、启动时间和两类日志 ID，确保同一实例只有一个写入口。
2. 收到“任务已提交”只进入已受理状态。即使 HTTP 超时、Cookie 过期或结果未知，也只续查，不自动重发、切到 SSH 或回滚。
3. 优先使用平台返回的真实任务 ID 和终态。没有任务 ID 时，结合目标制品的新增记录、节点版本及 releaseid、部署时间、提交后的启动信号和健康检查。仅有“更新部署”或旧进程仍能响应时，保持结果未知。
4. 若平台始终没有可关联终态，按节点 ID、制品 ID、操作记录 ID 和平台时间核对 WxP 运维服务端日志及 Ansible 作业记录，定位任务是否下发、何处失败以及是否依赖 Web SSH。未核清前不能将本次响应当成自动部署成功判据。

