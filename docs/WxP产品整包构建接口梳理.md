# WxP 产品整包构建接口梳理

调查日期：2026-12-28。目标是为后续 Agent 或 Skill 提供产品构建和返回制品包名称所需的接口依据。本次继续通过页面实际发起普通和强制构建并抓包；没有实现 Agent、Skill 或 MCP 工具。

## 1. 结论与证据范围

- 页面入口：`/cloud/wxp-ops/index.html#/page/page-6` → 新制品管理 → 产品构建（新）→ 整包构建。
- 已通过登录态浏览器重放**只读操作并抓取请求和响应**：产品、版本、迭代、应用、模块、构建历史和构建明细。接口样本仅代表本环境和本次数据。
- 已通过浏览器抓取普通和强制构建的完整请求体及响应体，均返回 HTTP 200、业务码 20000、`data: null`；请求头只记录了 `Content-Type` 和脱敏的 Cookie 标记，其他原始请求头未完整保存。最小必填字段及 API 密钥权限仍需验证。
- 之前的 UI 操作已验证：普通构建触发后可因已有制品而跳过执行；强制构建确实执行并生成新制品。触发成功只表示提交成功，最终结果必须查询构建明细。
- `wxp-mcp` 使用 API 密钥作为 `TENANTSESSION` Cookie，不是自动进行账号密码登录。**尚未验证该 API 密钥对本文构建接口的访问及写权限**；浏览器登录态可访问不代表 MCP 密钥必然可用。

## 2. 认证与 wxp-mcp 参考

参考源码仓库：<http://tfs2018-web.winning.com.cn:8080/tfs/WinCode/MCP/_git/wxp-mcp>。认证实现见 `src/httpUtils.ts`，使用说明见 `README.md`。具体做法：

1. 用户登录 WxP 运营中心，从右上角工号菜单的“API密钥”创建密钥。
2. 调用参数 `tenantSession` 优先，其次环境变量 `WXP_TENANTSESSION`；基础地址优先显式配置，其次 `WXP_API_HOST`，最后为 `https://wxpcpp.winning.com.cn:2443`。
3. 发请求时注入 `Cookie: TENANTSESSION=<密钥>`，JSON 请求携带 `Content-Type: application/json` 和 `Accept: application/json`。
4. `callWxpApi` 检查 HTTP 状态，再检查 JSON 的 `success` 和 `code === 20000`；`AUTH_EXPIRED` 或身份验证失败应提示更新密钥。密钥不要写入文档、日志或示例。

上述是 `wxp-mcp` 的实现约定，本文页面捕获到的只读响应也使用 `success: true, code: 20000`。**是否所有构建接口均遵守同一约定待验证**。密钥过期不等同于可自动刷新；当前参考实现没有账号密码登录或自动续期逻辑。

## 3. 数据流与接口清单

以下路径均相对 `WXP_API_HOST`，均为 `POST`，请求体为 JSON。`iteraterId`、`queryInerator...` 等拼写是接口实际拼写，不应自行修正。

| 顺序 | 用途 | 路径 | 证据 |
|---|---|---|---|
| 1 | 查询产品 | `/api/v1/pub/product/queryProductWiNEXList` | 只读请求、响应实测 |
| 2 | 查询版本 | `/api/v1/pub/product/queryProductVersionListById` | 只读请求、响应实测 |
| 3 | 查询迭代 | `/api/v1/ops/productbuild/queryIneratorListByVersionId` | 只读请求、响应实测 |
| 4 | 查询租户 | `/api/v1/ops/productbuild/queryTenantListByIterationId` | 默认迭代下实测；未选迭代时页面未调用 |
| 5 | 查询应用 | `/api/v1/ops/productbuild/queryProductAppListByVersionId` | 包含 `iteraterId=-1` 的实测 |
| 6 | 查询默认构建工具 | `/api/v1/ops/productbuild/queryDefBuildToolByPverionId` | 只读请求、响应实测 |
| 7 | 查询轻量包默认配置 | `/api/v1/ops/productbuild/queryDefBuildLightPackageByPversionId` | 只读请求、响应实测 |
| 8 | 查询模块及最新提交 | `/api/v1/ops/productbuild/querySubAppListByProductAppId` | 只读请求、响应实测；刷新提交的参数由前端代码确认 |
| 9 | 一键或强制构建 | `/api/v1/ops/productbuild/batchSubBuild` | 两种模式请求体和响应体均实测 |
| 10 | 查询构建历史 | `/api/v1/ops/productbuildlog/queryBuildLog` | 只读请求、响应实测 |
| 11 | 查询某次构建的模块明细与制品名 | `/api/v1/ops/productbuildlog/queryBuildDetailLog` | 成功和复用两条记录实测 |

页面初始化还会调用菜单、用户检查、收藏等接口，它们属于页面框架流程，尚无证据表明脚本直接调用上述业务接口必须先调用这些接口。日志、下载和取消相关函数在前端存在，但未调查请求契约，也不是返回包名的必要步骤。

## 4. 查询产品、版本、迭代和应用

### 4.1 产品

`POST /api/v1/pub/product/queryProductWiNEXList`，请求体 `{}`。按 `data[].name` 匹配产品，取 `product_id`；避免在脚本中固化示例 ID，重名或无匹配应明确报错。

本次样本：`WiNEX数据平台` → `product_id=ddb5b62c7b3d47129be74b27110accb2`，`code=datafactory`。

### 4.2 版本

`POST /api/v1/pub/product/queryProductVersionListById`：

```json
{"product_id":"ddb5b62c7b3d47129be74b27110accb2"}
```

从 `data[]` 匹配 `pv_branch`，取得 `version_id`。样本 `develop_datafactory` 对应 `49635a10865f4c3bab278ea2418f1f1d`；`is_common_version=true`，`name=开发版本`。

### 4.3 迭代和租户

`POST /api/v1/ops/productbuild/queryIneratorListByVersionId`：

```json
{"product_version_id":"49635a10865f4c3bab278ea2418f1f1d"}
```

响应 `data[]` 的 `id`、`iteration_name` 可用于选择实际迭代。样本默认迭代 ID 为 `3f4221beb10b439ca7573092f15993e0`，名称 `默认(V6.0.2404.30)`。

页面“未选迭代（应用和分支来源于产品定义）”对应特殊字符串 `"-1"`，不是 `null`。选实际迭代时，页面调用 `POST /api/v1/ops/productbuild/queryTenantListByIterationId`，请求 `{"iteraterId":"<迭代ID>"}`；样本返回空数组。未选租户时后续页面参数为 `soid: "-1"`。

**观察到的差异**：提交前 UI 和查询入参均为未选迭代 `-1`，但本次构建历史响应的 `product_iteration_id` 是上述默认迭代 ID，名称是 `V6.0.2404.30`。服务端如何映射尚未确认；不能仅按历史记录迭代名称判断提交时是否选择了迭代。

### 4.4 应用和构建工具

`POST /api/v1/ops/productbuild/queryProductAppListByVersionId`：

```json
{"product_version_id":"49635a10865f4c3bab278ea2418f1f1d","iteraterId":"-1"}
```

按 `data[].typeshow` 或 `type` 定位应用，读取 `id_app`、`type`、`typeshow`、`appType` 等。样本 `DF-基础框架` 的 `type=winning-dps-df-frame`、`id_app=0f79edaee2ff45ab983c4c8ce2de205c`、`appType=WINNING_MS`。

同一版本分别调用以下接口，请求体均为 `{"product_version_id":"<版本ID>"}`：

- `queryDefBuildToolByPverionId`：样本 `data: "tekton"`。
- `queryDefBuildLightPackageByPversionId`：样本 `data: "0"`。前端会结合页面开关计算 `generateLightPkg`；不同应用类型、轻量包语义未全面验证。

## 5. 查询模块及最新提交

`POST /api/v1/ops/productbuild/querySubAppListByProductAppId`，本次请求：

```json
{
  "product_app_id_array": ["0f79edaee2ff45ab983c4c8ce2de205c"],
  "product_version_id": "49635a10865f4c3bab278ea2418f1f1d",
  "selectBranchSubApps": {},
  "cleanCommitCache": false,
  "iteraterId": "-1",
  "soid": "-1",
  "searchModuleKeywords": "",
  "paginationInfo": {"pageSize": 120, "pageIndex": 0}
}
```

`data[]` 每项是页面所用的模块原始对象；需要的字段包括 `product_app_id`、`product_sub_app_id`、`product_sub_app_name`、`product_sub_app_mapping_id`、`product_sub_app_branch`、`product_iteration_id` 和 `gitCommitRecord`。分页从 `pageIndex=0` 开始，必须处理所有页，不能假设只有一个模块。

本次模块分支 `dev`；`gitCommitRecord.commitId=a9effd24b6a4efc80dd9bb1afc9f09653f198ad2`，`commiterName=lilei921`，`commitTime=2026-12-17 11:47:15`，`comment=提交bi 登陆df 的集成文档`。这只是该次查询时的快照。

页面“刷新提交记录”重新调用同一接口，前端传 `cleanCommitCache: true`；普通“刷新状态”传 `false`。查询结果中还包含 `showAppBuild`、`showAppPkg`，用于显示先前构建和制品状态，不应拿它们代替本次构建明细。

## 6. 触发构建：普通与强制构建实测

2026-12-28 在 WiNEX数据平台 / develop_datafactory / 未选迭代 / DF-基础框架 / dev / Tekton 下分别提交一次。以下是浏览器抓获的**完整 JSON 请求体与响应体**；用户、邮箱、内部服务地址已替换，其他字段和 `null` 保留。主机地址为页面使用的 `https://wxpcpp.winning.com.cn:2443`，两次请求均为 `POST /api/v1/ops/productbuild/batchSubBuild`，HTTP 200。采集仅记录 `Content-Type: application/json`，将 Cookie 标记脱敏；其他原始请求头未完整采集，不能视为完整 HTTP 报文。不要直接把脱敏内容用于发送请求。

### 6.1 普通构建完整请求体

```json
{
  "productVersionSubAppVOList": [
    {
      "buildToolsName": "tekton",
      "product_version_id": "49635a10865f4c3bab278ea2418f1f1d",
      "product_app_name": "winning-dps-df-frame",
      "product_app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
      "product_sub_app_name": "winning-dps-df-frame",
      "product_sub_app_desc": "DF-基础框架",
      "product_sub_app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
      "product_sub_app_repo_url": "<内部服务地址>/tfs/wn_data_platform/WiNEX%20DataFactory/_git/winning-dps-df-frame",
      "product_sub_app_branch": "dev",
      "batchId": null,
      "product_sub_app_mapping_id": "ae17b7cd88b84d05ad05861d63b4345e",
      "product_iteration_id": "-1",
      "gitCommitRecord": {
        "tail": null,
        "commitId": "a9effd24b6a4efc80dd9bb1afc9f09653f198ad2",
        "commiterName": "<已脱敏>",
        "commiterEmail": "<已脱敏>",
        "commitTime": "2026-12-17 11:47:15",
        "comment": "提交bi 登陆df 的集成文档",
        "workItemId": null,
        "filePath": null,
        "fileUrl": null,
        "isFolder": null,
        "hashValue": null,
        "repositoryId": "winning-dps-df-frame",
        "repositoryUrl": null,
        "repositoryName": "winning-dps-df-frame",
        "pushId": null,
        "branch": "dev",
        "projectCode": "10008",
        "buildId": null,
        "buildStatus": null,
        "updateStatus": null,
        "appName": null,
        "appType": null,
        "buildStatusRemark": null,
        "buildBy": null,
        "parentCommit": null,
        "parents": null,
        "createTime": "2026-12-17 11:47:15",
        "cacheId": "dev-a9effd24b6a4efc80dd9bb1afc9f09653f198ad2"
      },
      "showAppBuild": {
        "tail": null,
        "id": "2137549376392806400218725",
        "iteration_id": "-1",
        "soid": null,
        "demand_id": null,
        "app_name": "winning-dps-df-frame",
        "app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
        "config_id": null,
        "build_id": "pmgv7",
        "build_by": "<已脱敏>",
        "build_status": "1",
        "build_result": "succeeded",
        "build_branch": "dev",
        "commit_id": "a9effd24b6a4efc80dd9bb1afc9f09653f198ad2",
        "commit_info": "提交bi 登陆df 的集成文档",
        "commit_time": "2026-12-17 11:47:15",
        "commit_by": "<已脱敏>",
        "job_name": "winning-dps-df-frame",
        "job_status": "completed",
        "create_time": "2026-12-28 22:00:59",
        "start_time": "2026-12-28 22:01:03",
        "finish_time": "2026-12-28 22:03:47",
        "build_time": "2分 44秒 ",
        "build_version": "winning-dps-df-frame-20261228220116",
        "queue_reference": "<内部服务地址>/api/v1/dashboard/namespaces/tekton-run/pipelineruns/winning-dps-df-frame-pmgv7",
        "project_code": null,
        "work_item_id": null,
        "request_id": null,
        "repository_id": null,
        "repository_name": null,
        "last_deploy_queue_id": null,
        "collection": null
      },
      "showAppPkg": {
        "tail": null,
        "appid": "0f79edaee2ff45ab983c4c8ce2de205c",
        "pkg_version": "33567b97740e4946a6255ec00f57dd38",
        "pkg_size": "797379182",
        "url": "<内部服务地址>/release/sources64/winning-dps-df-frame/develop_datafactory/base/winning-dps-df-frame-20261228220116.zip",
        "sha1Sum": "null",
        "sha256Sum": "null",
        "build_time": "2026-12-28 22:03:10",
        "create_time": "2026-12-28 22:03:39",
        "md5": "a6b1c21d3056a626689d856b9f6d8b1c",
        "zippwd": null,
        "build_id": "2137549376392806400218725",
        "create_usetime": null,
        "create_method": null,
        "files_number": null,
        "prepublish": null,
        "publish": null,
        "publish_by": null,
        "appReleaseId": null,
        "appVersion": null,
        "iterationId": null,
        "iterationCode": null,
        "createTime": null,
        "base_appversion": null
      },
      "tfsRequestException": false,
      "generateLightPkg": false,
      "buildAlreadySuccessHandle": null,
      "updateStatusHandle": null,
      "appSubModuleMapping": {
        "tail": null,
        "id": null,
        "product_id": null,
        "product_app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
        "product_version_id": "49635a10865f4c3bab278ea2418f1f1d",
        "sub_app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
        "branch": null,
        "build_sort": null,
        "last_version": null,
        "last_version_for_newbuild": null,
        "created_by": null,
        "created_at": null,
        "updated_by": null,
        "updated_at": null,
        "build_options_json": null,
        "app_count": null
      },
      "voId": "49635a10865f4c3bab278ea2418f1f1d0f79edaee2ff45ab983c4c8ce2de205c0f79edaee2ff45ab983c4c8ce2de205c",
      "buildResult": "1"
    }
  ],
  "product_version_id": "49635a10865f4c3bab278ea2418f1f1d",
  "forceBuild": false,
  "iteraterId": "-1",
  "buildFullPkg": false,
  "soid": "-1",
  "buildToolsName": "tekton"
}
```

### 6.2 普通构建完整响应体

```json
{
  "code": 20000,
  "message": "成功",
  "errorDetail": null,
  "data": null,
  "paginationInfo": null,
  "warning": false,
  "failed": false,
  "success": true
}
```

### 6.3 强制构建完整请求体

```json
{
  "productVersionSubAppVOList": [
    {
      "buildToolsName": "tekton",
      "product_version_id": "49635a10865f4c3bab278ea2418f1f1d",
      "product_app_name": "winning-dps-df-frame",
      "product_app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
      "product_sub_app_name": "winning-dps-df-frame",
      "product_sub_app_desc": "DF-基础框架",
      "product_sub_app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
      "product_sub_app_repo_url": "<内部服务地址>/tfs/wn_data_platform/WiNEX%20DataFactory/_git/winning-dps-df-frame",
      "product_sub_app_branch": "dev",
      "batchId": null,
      "product_sub_app_mapping_id": "ae17b7cd88b84d05ad05861d63b4345e",
      "product_iteration_id": "-1",
      "gitCommitRecord": {
        "tail": null,
        "commitId": "a9effd24b6a4efc80dd9bb1afc9f09653f198ad2",
        "commiterName": "<已脱敏>",
        "commiterEmail": "<已脱敏>",
        "commitTime": "2026-12-17 11:47:15",
        "comment": "提交bi 登陆df 的集成文档",
        "workItemId": null,
        "filePath": null,
        "fileUrl": null,
        "isFolder": null,
        "hashValue": null,
        "repositoryId": "winning-dps-df-frame",
        "repositoryUrl": null,
        "repositoryName": "winning-dps-df-frame",
        "pushId": null,
        "branch": "dev",
        "projectCode": "10008",
        "buildId": null,
        "buildStatus": null,
        "updateStatus": null,
        "appName": null,
        "appType": null,
        "buildStatusRemark": null,
        "buildBy": null,
        "parentCommit": null,
        "parents": null,
        "createTime": "2026-12-17 11:47:15",
        "cacheId": "dev-a9effd24b6a4efc80dd9bb1afc9f09653f198ad2"
      },
      "showAppBuild": {
        "tail": null,
        "id": "2137549376392806400218725",
        "iteration_id": "-1",
        "soid": null,
        "demand_id": null,
        "app_name": "winning-dps-df-frame",
        "app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
        "config_id": null,
        "build_id": "pmgv7",
        "build_by": "<已脱敏>",
        "build_status": "1",
        "build_result": "succeeded",
        "build_branch": "dev",
        "commit_id": "a9effd24b6a4efc80dd9bb1afc9f09653f198ad2",
        "commit_info": "提交bi 登陆df 的集成文档",
        "commit_time": "2026-12-17 11:47:15",
        "commit_by": "<已脱敏>",
        "job_name": "winning-dps-df-frame",
        "job_status": "completed",
        "create_time": "2026-12-28 22:00:59",
        "start_time": "2026-12-28 22:01:03",
        "finish_time": "2026-12-28 22:03:47",
        "build_time": "2分 44秒 ",
        "build_version": "winning-dps-df-frame-20261228220116",
        "queue_reference": "<内部服务地址>/api/v1/dashboard/namespaces/tekton-run/pipelineruns/winning-dps-df-frame-pmgv7",
        "project_code": null,
        "work_item_id": null,
        "request_id": null,
        "repository_id": null,
        "repository_name": null,
        "last_deploy_queue_id": null,
        "collection": null
      },
      "showAppPkg": {
        "tail": null,
        "appid": "0f79edaee2ff45ab983c4c8ce2de205c",
        "pkg_version": "33567b97740e4946a6255ec00f57dd38",
        "pkg_size": "797379182",
        "url": "<内部服务地址>/release/sources64/winning-dps-df-frame/develop_datafactory/base/winning-dps-df-frame-20261228220116.zip",
        "sha1Sum": "null",
        "sha256Sum": "null",
        "build_time": "2026-12-28 22:03:10",
        "create_time": "2026-12-28 22:03:39",
        "md5": "a6b1c21d3056a626689d856b9f6d8b1c",
        "zippwd": null,
        "build_id": "2137549376392806400218725",
        "create_usetime": null,
        "create_method": null,
        "files_number": null,
        "prepublish": null,
        "publish": null,
        "publish_by": null,
        "appReleaseId": null,
        "appVersion": null,
        "iterationId": null,
        "iterationCode": null,
        "createTime": null,
        "base_appversion": null
      },
      "tfsRequestException": false,
      "generateLightPkg": false,
      "buildAlreadySuccessHandle": null,
      "updateStatusHandle": null,
      "appSubModuleMapping": {
        "tail": null,
        "id": null,
        "product_id": null,
        "product_app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
        "product_version_id": "49635a10865f4c3bab278ea2418f1f1d",
        "sub_app_id": "0f79edaee2ff45ab983c4c8ce2de205c",
        "branch": null,
        "build_sort": null,
        "last_version": null,
        "last_version_for_newbuild": null,
        "created_by": null,
        "created_at": null,
        "updated_by": null,
        "updated_at": null,
        "build_options_json": null,
        "app_count": null
      },
      "voId": "49635a10865f4c3bab278ea2418f1f1d0f79edaee2ff45ab983c4c8ce2de205c0f79edaee2ff45ab983c4c8ce2de205c",
      "buildResult": "1"
    }
  ],
  "product_version_id": "49635a10865f4c3bab278ea2418f1f1d",
  "forceBuild": true,
  "iteraterId": "-1",
  "buildFullPkg": false,
  "soid": "-1",
  "buildToolsName": "tekton"
}
```

### 6.4 强制构建完整响应体

```json
{
  "code": 20000,
  "message": "成功",
  "errorDetail": null,
  "data": null,
  "paginationInfo": null,
  "warning": false,
  "failed": false,
  "success": true
}
```

### 6.5 对比和边界

- 本次两份脱敏请求体仅 `forceBuild` 不同：普通为 `false`，强制为 `true`；均为 `buildFullPkg: false`、`generateLightPkg: false`、`iteraterId: "-1"`、`soid: "-1"`。该对比仅适用于本次单模块、同一页面状态。
- 页面把模块查询返回的完整原始行放入 `productVersionSubAppVOList`，并覆盖 `buildToolsName` 和 `generateLightPkg`。其中的 `showAppBuild`、`showAppPkg` 是提交时的旧构建快照，不是新任务的结果。各字段的服务端最小必填集合尚未验证。
- 两次响应体均为 `code: 20000`、`success: true`、`data: null`，没有返回构建历史 ID。该样本不能证明所有情况均如此，也不能通过该响应判断执行结果。
- 普通构建历史 ID `34a6cf16b7d540268db3e780ec72f816`，创建于 `2026-12-28 22:23:51`；明细 `build_status: "7"`，复用 `winning-dps-df-frame-20261228220116.zip`，没有重新构建。
- 强制构建历史 ID `1290291e96be49538c220238485fc086`，创建于 `2026-12-28 22:24:37`；明细由 `build_status: "0"` 变为 `"1"`（构建成功），构建 ID `2137555323915878400033893`，完成于 `22:28:32`。新制品为 `winning-dps-df-frame-20261228222452.zip`（`760.44M`），提交 ID 与请求中一致。
- 响应没有用于精确关联历史的 ID：本次按连续操作、版本、应用、创建人、时间和明细定位；并发时此方法不能保证唯一，应检测歧义，不可盲取最新一条。

## 7. 构建历史与制品

### 7.1 历史列表

`POST /api/v1/ops/productbuildlog/queryBuildLog`：

```json
{
  "product_version_id": "49635a10865f4c3bab278ea2418f1f1d",
  "product_app_id_array": ["0f79edaee2ff45ab983c4c8ce2de205c"],
  "iteraterId": "-1",
  "detail_build_status_array": [],
  "paginationInfo": {"pageSize": 20, "pageIndex": 0}
}
```

返回 `data[]`，其中 `id` 是构建历史 ID，另有 `product_version_id`、`build_status`、`create_by`、`create_time`、`finish_time`、`error_detail` 和迭代信息。本次强制构建记录 ID 为 `a3b9a1a708054d38847a15de0dd7d0e5`，创建时间 `2026-12-28 22:00:59`，`build_status="2"`、`build_status_remark=构建结束`，结束时间 `22:03:50`。

前端父记录状态映射：`0` 未开始、`1` 进行中、`2` 构建结束、`3` 构建被终止（系统中途重启）、`4` 构建失败。父记录 `2` **不是**模块全部成功的证明。

### 7.2 详细结果和包名

`POST /api/v1/ops/productbuildlog/queryBuildDetailLog`：

```json
{"buildLogId":"a3b9a1a708054d38847a15de0dd7d0e5"}
```

本次成功明细的关键字段：

```json
{
  "product_version_buildlog_id": "a3b9a1a708054d38847a15de0dd7d0e5",
  "app_name": "winning-dps-df-frame",
  "sub_app_name": "winning-dps-df-frame",
  "commit_branch": "dev",
  "commit_id": "a9effd24b6a4efc80dd9bb1afc9f09653f198ad2",
  "build_status": "1",
  "build_id": "2137549376392806400218725",
  "build_pkg_Name": "winning-dps-df-frame-20261228220116.zip",
  "build_pkg_size": "797379182",
  "build_pkg_size_human": "760.44M",
  "start_time": "2026-12-28 22:00:59",
  "finish_time": "2026-12-28 22:03:50"
}
```

`build_pkg_Name` 中 `N` 为大写；`build_pkg_url` 是内部制品地址，本次样本存在，本文不复制内部存储地址。`app_pkg_version` 是组合应用包名字，与本模块制品包名不同，本次为 `null`。

前端明细状态映射：`0` 构建中、`1` 构建成功、`2` 构建失败、`3` 构建被取消、`4` 构建超时、`5` 构建异常、`6` 未构建、`7` 存在进行中或已成功的构建，本次不执行。以上是页面代码定义，其中本次实际验证了 `1` 和 `7`。

普通构建的历史记录 `eaefbf253b164c2b8af23d1eaafb9b7f` 明细为 `build_status="7"`，带 `reuse_source_desc` 和旧制品名 `winning-dps-df-frame-20261217131207.zip`。复用应单独报告，不应说本次重新打包成功；尤其状态文字包含“进行中或已成功”，不能单凭 `7` 断言旧构建成功。

## 8. 后续实现建议

建议先做一个独立的构建执行工具或脚本，Agent/Skill 负责参数收集、调用与结果解释；若要与现有生态一致，可复用 `wxp-mcp` 的认证与 HTTP 封装模式，是否扩展原 MCP 或独立服务留待设计决定。

建议最小输入：产品名、版本分支、迭代（明确未选或名称）、应用、模块、构建模式（普通/强制）。可按查询结果确定构建工具，允许显式覆盖；租户和多模块按实际需要传入。名称必须精确匹配，歧义时返回候选，不静默选第一个。

构建回执保留表格中的“组合应用包名字” `app_pkg_version` 和“本模块制品包名字” `build_pkg_Name`。同时列出产品、版本、应用类型、模块、分支、Commit、历史 ID、状态、复用情况及起止时间。Build 和 Deploy 使用同一选包口径。

| 应用类型 | 交付包名 packageName | 大小来源 |
|---|---|---|
| WINNING_WEB | 本次组合应用包名字，规范为完整 ZIP 文件名 | 部署时核实 app_pkg_url 的 Content-Length |
| WINNING_MS | 本模块制品包名字 | build_pkg_size |

仅成功明细允许交接。前端若关联旧组合包，明确标记待核实，不使用模块大小、地址或校验值替代组合包数据。参见 [前端运维两种包名的实际样本](WxP前端运维部署接口与实测.md)。

建议执行顺序：

1. 验证认证与权限，查询并唯一解析产品、版本、迭代、应用、模块；刷新提交并记录快照。
2. 根据用户指定的普通或强制模式提交一次；对超时、断连或不明确结果**不要自动重试提交**，先查历史，避免重复构建。
3. 优先使用提交响应中的服务端标识关联历史（如果后续抓包证明存在）。否则以提交前后记录集合、创建人、时间、版本、应用和明细等交叉筛选；并发或候选不唯一时返回“无法确定”，不要把最新一条直接当成本次记录。
4. 对唯一关联的 `buildLogId` 轮询历史和明细，设置合理轮询间隔及总超时；父记录结束后仍以各模块明细为准。等待超时返回历史 ID 和最后状态，避免误报失败或成功。
5. 返回制品名称及状态；如果请求的实际构建提交与查询到的提交 ID 不一致，提示差异并以构建明细为依据。

## 9. 待验证事项

1. 使用 `WXP_TENANTSESSION` 对上述只读和构建接口的认证、用户身份和权限；过期与无权限的实际响应。
2. 验证 `batchSubBuild` 在其他模式或失败情况下的响应、是否返回唯一构建标识、服务端最小必填字段及 `generateLightPkg` 的更多取值；本次没有完整保存所有 HTTP 请求头。
3. 不同应用类型、多模块、分页、指定迭代及租户时的请求字段；尤其 `buildFullPkg` 和组合应用包语义。
4. 未选迭代 `-1` 与历史写入默认迭代的服务端规则；构建中、失败、取消及超时的真实响应。
5. 并发构建的关联、重复触发及服务端幂等能力；`build_status=7` 在复用进行中和复用成功两种情况下的区别。
6. 制品名称非空与制品实际可下载之间的关系；本任务只要求返回名称，未下载或校验文件。
