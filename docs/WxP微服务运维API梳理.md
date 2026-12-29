# WxP 微服务运维 API 梳理

> 调研时间：2026-12-29  
> 平台地址：`http://172.16.7.77:8089`  
> 调研环境：`WiNEX数据平台_DF_应用开发96`（测试环境）  
> 目标服务：`winning-dps-df-frame`，节点 `172.17.1.96:51980`

## 1. 实操结果

按“停止节点 → 启动节点”的顺序完成一次操作：

1. 停止时选择默认的“直接关闭”，未移除预警模板。
2. `nodeStop` 返回成功，SSH 终端显示 `stopped`。
3. `nodeStart` 返回成功，SSH 终端显示 `service starting...`。
4. 启动完成后刷新列表，目标节点显示“已启动”，环境汇总恢复为操作前的 **8 运行 / 5 停止**。

`nodeStart`、`nodeStop` 的 HTTP 200 和业务码 `20000` 仅表示任务提交成功，不代表进程已经停止或应用已经就绪。

## 2. 登录接口与自动登录结论

### 2.1 前端实际调用

| 顺序 | 请求 | 作用 |
| --- | --- | --- |
| 1 | `GET /cluster/action/login/login` | 登录页面 |
| 2 | `GET /cluster/action/cloud/isAes` | 是否启用密码 AES 加密；本次返回 `false` |
| 3 | `GET /cluster/action/cloud/login?login_param='get_login_param'` | 获取动态密码配置 |
| 4 | `GET /cluster/action/cloud/login?...&cmd=login` | 提交登录 |
| 5 | `GET /cluster/action/cloud/index` | 登录成功后进入平台首页 |

动态密码配置本次返回：

```json
{
  "is_single_dynamic_password_enable": true,
  "force_dynamic_password_enable": true
}
```

登录代码来源：`/cluster/cluster/login/js/login.js`。前端实际拼接的参数如下：

```text
/cluster/action/cloud/login
  ?usercode={urlEncode(username)}
  &password={urlEncode(base64(password))}
  &cmd=login
  &busiCenterCode={busiCenterCode}
  &usetrends=true
  &isAgree=true
  &dynamic_password={SleepWell动态密码}
```

- `isAes=false` 时，密码仅经过 UTF-8 Base64 编码；**Base64 不是加密**。
- `isAes=true` 时，前端先执行 `EncryptPasswordByAes(username, password)`，再进行 Base64。
- 登录是 GET 请求，参数位于 URL，且当前入口为 HTTP；不应在日志、异常信息或文档中记录完整登录 URL。
- 登录成功后需要保留服务端会话，再调用 `/cop/**` 接口。本次配置仅将 Cookie 写入本地、被 Git 忽略的 `.mcp.json`，未在本文或对话中记录其值。

### 2.2 能否完全通过 API 登录

**技术上可以调用登录 API，但当前无法只靠静态账号密码实现无人值守登录。** SleepWell 动态密码被强制启用，是登录流程的必要输入。

Agent 接入优先级建议：

1. **首选：向平台申请服务账号或正式 OpenAPI / Token 认证。** 避免模拟人工登录，也避免保存个人密码和动态密码。
2. **过渡方案：复用已登录的 ego-browser 会话。** 人工完成登录和动态密码验证后，Agent 在同源页面中调用 API；会话失效后再次交由人工登录。
3. **仅当 SleepWell 提供受支持的动态口令接口时**，才将动态密码获取接入自动化。不要尝试绕过动态密码校验。

### 2.3 参考 wxp-diagnostics MCP 的登录态管理

本项目采用 `wxp-diagnostics` MCP 的静态会话方式：人工在浏览器中完成账号密码及 SleepWell 动态密码验证，再把当前会话的 `Cookie` 配置给 MCP。MCP 后续请求直接携带该 Cookie，**不需要保存账号密码，也不重复调用登录 API**。

本地配置：

| 项目 | 位置 / 值 | 说明 |
| --- | --- | --- |
| MCP 配置 | 项目根目录 `.mcp.json` | 已被 `.gitignore` 忽略 |
| MCP 源码 | <http://tfs2018-web.winning.com.cn:8080/tfs/WinCode/MCP/_git/wxp-diagnostics>（`server.py`） | 参考仓库；本地运行配置见下方示例 |
| Python 环境 | `.cache/wxp-diagnostics-venv/` | 项目本地隔离环境，不进入 Git |
| 协议测试 | `.cache/test_wxp_mcp.py` | 只读测试脚本，不进入 Git |
| `WXP_BASE_URL` | `http://172.16.7.77:8089` | 目标 WxP 站点基址 |
| `WXP_COOKIE` | 不在文档中记录 | 当前浏览器会话的完整 Cookie 请求头值 |

配置结构如下，实际文件中的占位符已替换为当前会话值：

```json
{
  "mcpServers": {
    "wxp-diagnostics": {
      "command": "D:/UserProgram/winning-dps-rondo/.cache/wxp-diagnostics-venv/Scripts/python.exe",
      "args": ["C:/Users/lilei/.cache/WinCode/wxp-diagnostics/server.py"],
      "env": {
        "WXP_BASE_URL": "http://172.16.7.77:8089",
        "WXP_COOKIE": "<当前登录会话的Cookie，不写入文档>"
      }
    }
  }
}
```

MCP 客户端在每次 WxP 请求中设置 Cookie：

```text
WXP_COOKIE → HTTP 请求头 Cookie
```

2026-12-29 已通过真实 MCP stdio 协议完成只读验证：

1. MCP 初始化及工具发现成功；
2. `list_wxp_environments` 能列出当前会话可见环境；
3. 目标环境 `WiNEX数据平台_DF_应用开发96` 唯一匹配，环境编码为 `test224`、类型为 `test`；
4. `list_wxp_nodes` 唯一定位 `winning-dps-df-frame / 172.17.1.96:51980`；
5. 返回 `run_status=1`，与页面“已启动”一致；
6. 测试未调用任何启停或配置修改接口。

验证调用：

```text
GET  /api/v1/cop/portal/getEnvList
POST /cop/msops/getNodeList
GET  /cop/msops/findEnvByGroup
```

#### 会话续期与失效处理

- 此方式是**登录态复用**，不是自动登录，也不是长期 Token。
- Cookie 过期、退出登录或服务端会话失效后，需要重新人工登录并更新 `.mcp.json` 中的 `WXP_COOKIE`，随后重启 MCP 进程。
- 不应把完整 Cookie 发送到对话、提交到 Git、写入异常日志或作为普通工具参数传递。
- 更换 WxP 站点时，必须同时更新 `WXP_BASE_URL` 和对应站点的 Cookie，避免认证错配。
- 个人会话继承该账号在 WxP 的全部权限。即使当前 MCP 只提供只读工具，也建议后续使用独立、最小权限的服务账号；接入启停前单独增加环境和应用白名单。
- 后续若实现自动续期，应更新本地配置并重启 MCP，或修改客户端以支持内存中的会话刷新；不能把 Cookie 续期误认为 SleepWell 动态密码自动登录。

## 3. 微服务运维调用链

微服务运维（新）位于 `iframe`，页面路由为：

```text
/cluster/cluster/aiops/#/microservice-ops
```

### 3.1 首页及分组查询

| 请求 | 请求体 / 参数 | 用途 |
| --- | --- | --- |
| `GET /api/v1/cop/portal/alert/getUnhandledAlerts` | 无 | 首页未处理告警 |
| `GET /api/v1/cop/portal/notice/getUnhandledNoticeList` | 无 | 首页未处理通知 |
| `GET /api/v1/cop/portal/notice/getPopupNoticeList` | 无 | 首页弹窗通知 |
| `POST /cop/msops/getGroupTree` | `{"alignOriginal":true}` | 查询环境分组树 |

本次目标分组和环境的 ID 均为：

```text
86500f64ecbd4595bad9f4aef207f0d0
```

自动化时不应写死该 ID，应通过 `getGroupTree` 按分组全名匹配，并校验环境类型。

### 3.2 选择分组、查询应用和节点

```http
GET /cop/msops/findEnvByGroup?groupId={groupId}
```

```http
POST /cop/msops/getNodeList
Content-Type: application/json

{"id_group":"{groupId}","appDeployType":"main"}
```

```http
POST /cop/msops/getNodeStats
Content-Type: application/json

{"id_group":"{groupId}","appDeployType":"main"}
```

```http
POST /cop/msops/getAppNodeTree
Content-Type: application/json

{"envId":"{envId}","id_group":"{groupId}","appDeployType":"main"}
```

`getNodeList` 返回目标节点的关键字段：

| 字段 | 本次值 | 用途 |
| --- | --- | --- |
| `id` | `810df645999346e991ec9dda1f98f9cf` | `nodeId`，启停操作的核心参数 |
| `name` / `code` | `winning-dps-df-frame` | 应用标识 |
| `nodeip` | `172.17.1.96` | 节点 IP |
| `portnumber` | `51980` | 服务端口 |
| `id_group` | 上述分组 ID | 所属环境 |
| `run_status` | 运行状态字段 | 与页面状态联动，应结合刷新结果判断 |
| `node_status` | 节点配置状态字段 | 不应单独作为运行状态使用 |

自动化必须通过“应用名 + 节点 IP + 端口 + 分组 ID”定位唯一节点，避免仅凭名称操作错误节点。

### 3.3 停止节点

点击停止后，平台先准备部署目录和 SSH 会话：

| 顺序 | 请求 | 请求体 / 参数 | 用途 |
| --- | --- | --- | --- |
| 1 | `POST /cop/msops/getDeployFullAddr` | `{"nodeId":"{nodeId}"}` | 获取完整部署目录 |
| 2 | `POST /cop/msops/getNodeDetailFull` | `{"nodeId":"{nodeId}"}` | 获取节点详情 |
| 3 | `GET /cop/hostMgr/common/getCurrentPmisUserCode` | 无 | 获取当前用户 |
| 4 | `POST /cop/aihost/getCurrentUser` | `{}` | 获取当前运维用户 |
| 5 | `POST /cop/msops/registerWebSshSession` | `{"hostid":"{nodecode}","sessionId":"{生成的UUID}"}` | 注册 Web SSH 会话 |

然后提交停止任务：

```http
POST /cop/msops/nodeStop
Content-Type: application/json

{"nodeId":"810df645999346e991ec9dda1f98f9cf"}
```

返回：

```json
{
  "code": 20000,
  "message": "成功",
  "data": "停止任务已提交，请在命令窗口查看输出",
  "success": true
}
```

随后前端调用：

```http
POST /cop/msops/refreshNodeStatus
Content-Type: application/json

{"nodeId":"{nodeId}"}
```

终端实际执行的关键命令：

```bash
cd /winning/app/winning-dps-df-frame/1.0.1/51980
sudo ./stop.sh
# 输出：stopped
```

“停止节点”的默认选项是“直接关闭”；“关闭并移除预警模板”是另一个显式选项。本次未选择移除预警模板。

### 3.4 启动节点

本次启动复用了已经建立的 SSH 会话，直接提交：

```http
POST /cop/msops/nodeStart
Content-Type: application/json

{"nodeId":"810df645999346e991ec9dda1f98f9cf"}
```

返回：

```json
{
  "code": 20000,
  "message": "成功",
  "data": "启动任务已提交，请在命令窗口查看输出",
  "success": true
}
```

随后调用 `refreshNodeStatus` 和 `getNodeStats`。终端实际执行：

```bash
cd /winning/app/winning-dps-df-frame/1.0.1/51980
./startup.sh
# 输出：service starting...
```

最终通过以下接口刷新确认：

```http
POST /cop/msops/getNodeList
Content-Type: application/json

{"id_group":"{groupId}","appDeployType":"main"}
```

目标节点恢复“已启动”，`getNodeStats` 返回：

```json
{
  "running": 8,
  "appCount": 13,
  "stopped": 5,
  "total": 13,
  "error": 0,
  "unknown": 0
}
```

## 4. Agent 调用建议

### 4.1 最小调用链

已具备有效会话时，核心流程为：

```text
getGroupTree
  → getNodeList（唯一定位 nodeId）
  → refreshNodeStatus（前置状态检查）
  → nodeStop / nodeStart（一次只执行一个动作）
  → refreshNodeStatus（轮询，带超时）
  → getNodeList + getNodeStats（最终复核）
```

`getDeployFullAddr`、`getNodeDetailFull` 和 `registerWebSshSession` 是页面展示终端及执行过程的辅助链路。直接调用启停 API 是否仍要求预先注册 SSH 会话，需要在独立 Agent 客户端中验证，不能仅凭此次页面操作省略。

### 4.2 必须实现的保护措施

1. 目标定位必须包含环境、应用、IP、端口，匹配不到或匹配多个时停止操作。
2. 停止前确认当前运行状态；启动前确认当前已停止；禁止盲目重复提交。
3. HTTP 200 后仍检查业务字段 `success`、`code`，随后轮询实际状态。
4. 状态可能出现短暂的“未知”，不能据此重复启停；设置合理退避和总超时。
5. 启动成功不等于业务就绪；后续应增加应用健康检查，例如端口、健康端点或关键依赖检查。
6. 凭据通过受控 Secret 存储注入，禁止写入源码、文档、URL 日志或对话。
7. 默认只允许指定测试环境和白名单应用；生产操作需额外授权和审计。
8. 不默认调用“强制停止”“删除节点”“关闭并移除预警模板”等附加操作。
