# WxP 前端运维更新部署接口与实测

2026-12-30，北京时间。通过 ego-browser 操作 **应用运维 → 前端运维 → 前端模块**，对一个测试站点执行一次同版本重部署。抓取页面请求、检查升级记录和 HTTP 静态文件，随后单独用 Node CLI 做只读预演。未改动 Nginx、数据库、微服务或其他站点。

## 1. 范围和结论

| 项目 | 本次取值 |
|---|---|
| 产品、版本、分组 | WiNEX数据平台、develop_datafactory、WiNEX数据平台_DF_应用开发96 |
| 服务器、站点 | 172.17.1.96（主），/webui-integration/ |
| 应用 | DF-集成调度-Web，winning-dps-df-dataintegration-web，appType=WINNING_WEB |
| 节点工作目录 | /winning/app/winning-dps-df-dataintegration-web-html/ |
| 静态发布目录 | /winning/app/html/webui-integration/ |
| 实际点击的版本 | winning-dps-df-dataintegration-web-20261225173616 |
| 页面部署时间 | 2026-12-25 17:44:38 → 2026-12-30 18:07:32 |
| 升级记录 | 294 → 295，新增 533ac80c1b0f4ba99e5abf8e64906bc4，18:07:33，新旧版本相同 |
| 结果 | 站点文件已重新发布，入口、JS、CSS 可访问。终端有一条权限命令报错，见第 6 节 |

下文用 M 表示工程编码，用 G、P、V、A、N、R 表示分组、产品、产品版本、应用、前端节点、应用整包 release ID。所有 ID 均须实时取得。接口源分别读 WXP_API_HOST、WXP_BASE_URL。构建会话、运维 Cookie、页面标识、下载地址、终端会话和完整原始行不得写入评论、计划或日志。

## 2. 先区分模块 ZIP 和应用整包

构建端接口见 [产品整包构建接口](WxP产品整包构建接口梳理.md)。用 queryProductWiNEXList、queryProductVersionListById 确认 P/V，queryProductAppListByVersionId 返回 type、typeshow、id_app、appType、app_mode。该应用为 WINNING_WEB / integration，后端为 WINNING_MS。继续用 querySubAppListByProductAppId、queryBuildLog 和 queryBuildDetailLog 交叉验证模块、分支、完整 Commit 及成功状态。

以下省略共同前缀 M-。模块字段为 build_pkg_Name，应用版本为 app_pkg_version，应用地址来自 app_pkg_url，大小单独用不带 Cookie 的 HEAD 核验。

| 构建历史 ID | 模块 ZIP | 应用版本 | 处理 |
|---|---|---|---|
| 3cfca21908cf442bbb61fee3bfb29215 | 202612251735.zip | 20261225173616 | 原应用整包 12,716,515 字节，本次明确授权重部署的版本 |
| bc36290fc1544a109a73cba755ca1611 | 20261230165427.zip | 20261225173616 | 模块 13,431,554 字节，HEAD 200。应用包早于本次构建，不能据此声称上线了该 Commit |
| a4272715b04849d3a997b1b83c274a5c | 20261230180548.zip | 20261230181025 | 后续不同 Commit 的整包 13,437,184 字节，18:10:25 构建完成，仅用于只读预演 |

当时前端运维本地列表、云端列表和单个制品同步资源窗口均未出现 16:54 的模块 ZIP。应用版本字段可能指向上次成功整包。自动化保守要求应用版本时间戳落在该明细 create_time 到 finish_time 之间，文件名、应用、分支和来源路径一致。它是关联条件，不能独立证明包内代码内容。缺项或矛盾时阻断，不能选最近一条或自动换用 SSH 部署另一种包。

## 3. 页面会话和事件协议

1. 运维站点使用当前登录会话。GET `/cluster/action/cloud/index` 从菜单打开 GET `/cluster/app/win/webclient`。脚本可直接请求后者。读取当次 HTML 中 `$cs_clientSession` 的 pageId、pageUniqueId、appUniqueId，不执行页面返回的脚本字符串。
2. 应用页面以 POST `/cluster/core` 提交表单，Content-Type 为 application/x-www-form-urlencoded。requestType=processEvent、isAjax=1，pageId=webclient，另带本页两个动态标识。xml 是序列化 JSON 文本，需按表单 URL 编码。弹窗 grouplistref 另有自己的页面标识、otherPageId 和 otherPageUniqueId。
3. 返回体的 success 是字符串，常见值为 `"true"`、`"false"`、`"interaction"`。检查 exp-text、exp-stack、show-message 和 contents。成功响应可能只有界面指令。不要把 HTTP 200 或打开对话框当成提交成功。

下面是按分组查询的精简 xml 解码示例。协议里的 componets 和 reqparas 均保留平台实际拼写。

```json
{
  "id": "webclient",
  "reqparas": [{
    "source_id": "ref_webclient_list", "widget_id": "main",
    "source_type": "input", "event_name": "onvaluechange",
    "clc": "com.winning.cdp.webmanager.node.client.WebClientDepMainCtrl",
    "m_n": "refDatabaseListValueChanged", "newValue": "<G>", "oldValue": "",
    "el": "2", "query_param_pageindex": 0
  }],
  "pagemeta": {
    "context": {"c":"PageUIDiff","hasChanged":false},
    "views": [{
      "id": "main", "context": {"c":"ViewPartDiff","visible":true},
      "componets": [{"c":"ReferenceInputDiff","id":"ref_webclient_list","value":"<G>",
        "values":[{"text":"<分组全名>","value":"<G>"}],"compType":"reference"}],
      "datasets": []
    }]
  }
}
```

实测只传 newValue 时返回“请选择一个分组”。补齐 ReferenceInputDiff 后返回 ds_appnode_tree 15 行及 ds_midnode 13 行。脚本复用 POST `/cop/msops/getGroupTree`（alignOriginal=true）与 GET `/cop/msops/findEnvByGroup?groupId=<G>` 核实测试环境。前端节点来自 webclient，不调用微服务 getNodeList、getDeployPrecheck 或 deploySelectedPackage。

## 4. 浏览器操作与调用顺序

除特别注明外，表中调用均为上述 POST。前端控制器公共包为 `com.winning.cdp.webmanager.node.client`。表中的字段为 source_id、m_n，默认 widget_id=main，控件事件 el="2"，beforeShow 用 "0"。

| 操作 | 控制器、事件 | 请求要点与响应 |
|---|---|---|
| 初始化 | WebClientDepMainCtrl.afterWebClientPagechange、loadexplorer_onDataLoad、onAfterParaTabChange、onAfterCardChange、ds_onDataLoad、treeAppnodeRootselect | 页面初始化会合并多个 reqparas。只读客户端可直接按组加载 |
| 打开分组选择 | GET /cluster/app/win/grouplistref?lrid=动态值，GroupListRefMainCtrl.ds_tree_onDataLoad / mainBeforeShow / treeRootselect | 加载分组树 |
| 选分组并确定 | dsTreeOnafterrowselect → btnConfirmOnclick → refOkPipeout | 最后一步 pipe=1，pipesource=main，回到 webclient 触发 refDatabaseListValueChanged |
| 树选应用 | WebClientDepMainCtrl，ds_appnode_tree / dsAppnodeTreeOnafterrowselect | onAfterRowSelect，结果 ds_midnode 从 13 行收窄为 1 行。脚本也可直接从全表唯一匹配 |
| 选主机行 | ds_midnode / ds_midnode_onAfterRowSelect | 提交单行选中状态，返回服务、产品、版本、迭代等显示项。树和行的旧显示名可能不同，以 ID、编码和主机交叉确认 |
| 读升级历史 | WebClientDepScriptCtrl.upgradehistory_web_module_onclick，id=N → WebclientDeployHistoryCtrl.history_beforeShow | widget_id=deployHistory，ds_deploy_history 每页 10 条。记录当前首行和已有 ID。history_cancel_onclick 关闭 |
| 部署服务 → 更新部署 | WebClientDepMainCtrl，toolbar_toolbaritem_first_depl / toolbar_toolbaritem_first_depl_onclick | contextmenu_menuitem，parent_source_id=depl，返回 app_deploy 对话框。未点批量更新或初始化 |
| 查询应用包 | WebClientAppDeployCtrl，ds_appinfo / ds_appinfo_onDataLoad → branch_beforeShow | widget_id=app_deploy，分页 query_param_pageindex 从 0 起。第 2 页实测为 1。默认 10 条，默认迭代 V6.0.2404.30 |
| 清空迭代 | iteration_checkbox / iterationCheckboxOnValueChange | newValue=""，oldValue 为原迭代 ID。界面内点击清除图标，清空后也应核对返回行实际迭代 |
| 切换云端查询 | selectOnCloudCheckBox / selectOnCloudValueChange | newValue 为布尔值。实测云端 4 行、本地 294 行。返回 recordCount 有时为 0 但 entryRows 非空。实际部署用本地包，删除原文件未选 |
| 选包、点击部署 | WebClientAppDeployCtrl，deploy / deploy_onclick | widget_id=app_deploy，source_type=button，event_name=onclick。第一次返回交互，见第 5 节 |
| 确定 | 同一 deploy_onclick | 复用原页面及选择，确认标识见第 5 节。仅允许一次。未再点部署 |
| 观察进度 | GET /cluster/action/ssh/webprint，frameId=progress，pageName=webprint_progress.ftl | sessionId 动态，终端下载进度与外层百分比不同步。完成时显示 100%，不单凭进度判成功 |
| 关闭与回查 | WebClientAppDeployCtrl，ok / ok_onclick → 升级历史 → WebClientDepMainCtrl.toolbar_toolbaritem_refresh_onclick | ok 是关闭窗口。主表关闭后仍显示旧时间，刷新才看到新部署时间 |

**缺包旁路调查**。在制品管理 → 产品包管理（/cluster/app/win/products）选择产品、版本、应用，ProductsMainCtrl 依次发出 product_selector_valueChanged、release_box_changed、dsVersionReleaseAppOnAfterRowSelect、ds_version_list_onAfterRowSelect。制品同步 → 单个制品同步触发 sync_version_onclick、ProductsUploadCtrl.upload_beforeShow、isup_NKGvpbne_valueChanged。资源窗口 /cluster/app/win/resources313 使用 ResourceRefCtrl.dataLoad、appBranchValueChanged。只核对候选，未下载同步、上传或审批。

## 5. 数据集、确认与续查

响应路径为 `contents[].pagemeta.views[].datasets[].allPage.pageDatas[].onePage.entryRows[]`。每行含 id 和 content 数组。按字段 URL 解码，空占位可为“。”。以下为本站实测从 0 开始的下标，平台升级需再核对。

| 数据集 | 字段下标 |
|---|---|
| ds_midnode | 0 节点 N，1 分组 G，2 产品 P，3 版本 V，4 版本分支，6 应用编码，9 平台端口，10 工作目录，11 服务器，12 当前 R，13 应用 A，14 版本，15 部署时间，27 允许更新，28 迭代，35 展示名，36 主机标志 |
| ds_appinfo | 0 R，1 A，2 应用包代码，4 制品地址，5 展示大小，6 迭代，7 租户，8 产品版本分支，9 云端标志 |
| ds_deploy_history | 0 历史 ID，1 G，3 主机，4 A，5 历史分支，6 N，9 新版本，10 上一版，13 操作时间，14 操作人 |

请求选择路径是 `allPage.pageDatas[i].selected=[页内行号]`，同时设置 focusRowIndex 和 onePage.rows。选中行带原始 id、state=add、isEdit=false、isEntry=true、未二次解码的 content。未选中行只带 id 和 isEntry=false。只允许一个节点和一个制品。实测树选中 12，过滤后 ds_midnode 和 ds_appinfo 均选中 0。这些数字不能跨会话复用。

第一次点击返回的关键字段如下。

```json
{"success":"interaction","contents":[{"id":"CONF_","type":"OKCANCEL_DIALOG","msg":"确认批量部署吗?","okText":"确定","cancelText":"取消"}]}
```

单应用更新也出现“确认批量部署吗?”。按选择行数验证范围，任何额外节点、不同弹窗或权限提示都必须停止。确认按钮再次发送同一事件。页面 PagePart.js 的 rePostOk 将对话框 ID 拼接 interactflag，当前为额外表单字段 `CONF_interactflag=true`。该字段依据页面代码核实。第二次请求在采集轮次结束时仍执行中，未取得完整最终响应体，不能假造成功回包。脚本仅在 apply 取得独占登记后执行两步交互；第二步未确认时保留 UNKNOWN，禁止改通道或重发。

## 6. 验证和限制

| 路径（/webui-integration/ 下） | 部署前后 HTTP | SHA-256 前 16 位 |
|---|---|---|
| index.html | 200 / 200 | 505e0b9c622bd751 |
| js/app.2a26c8ab.js | 200 / 200 | 99954bf995b1f92c |
| css/app.b8f4063c.css | 200 / 200 | 4ed0ed7e2ac356e5 |

三项 Last-Modified 从 12 月 25 日 17:44:37 变为 12 月 30 日 18:07:32，内容摘要未变，符合同版本重部署。页面展示名变为 DF-集成调度-Web_FULL_20261230，实际版本号仍为 20261225173616。历史列分支显示 rc_datafactory，节点、应用包和产品版本为 develop_datafactory。历史分支列不能单独作为部署目标依据。

终端记录提示 `chown: invalid option -- 'p'`，日志中 html_back 与 mkdir 连写。随后执行复制及发布目录授权。只读 SSH 复核发布目录和本次备份共 297 个条目的属主均为 winning:winning，两个 index.html 权限均为 644 且 SHA-256 一致。未修改权限，未验证备份可恢复性。建议单独检查 WxP 服务器脚本的命令分隔。未验证登录后业务页面。

**验证边界**。同版本操作仅在本次用户明确授权下经浏览器完成，CLI 仍拒绝重复部署、降版和自动跨通道替代。新 CLI 真实只读预演验证了分组、前端节点、历史和应用包匹配。CLI 的确认提交、网络异常和续查使用隔离测试，未为验证 CLI 再写一次服务器。详见 [部署 Skill](../skills/wxp-deploy/SKILL.md) 和 [前端协议实现](../skills/wxp-deploy/scripts/webclient.mjs)。
