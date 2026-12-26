# TFS 定时补标

工作日晚间定时补标（共享工作区 bot 自动跑方案 D11）：把补标名单成员名下的开放工作项批量打准入标。本文唯一持有补标配置、查询、写入、报告和停止规则。

**只写 TFS 准入标，不写任何评论**；标变化不触发通知，避免噪音。

## 1. 读取配置并判定工作区

读取 platform-sync 配置 `<config-path>`（`sync-config.json`）的顶层 `tag_batch` 段，按是否含 `sync.service_account` 区分：

- **bot 工作区（含 `sync.service_account`）**：需要 `tag_batch.assignees` 与 `tag_batch.tag`。`assignees` 缺失/为空数组或 `tag` 缺失 → 汇报「补标未配置（名单/准入标待定）」，本轮零写入并结束。
- **个人工作区（不含 `sync.service_account`）**：只需要 `tag_batch.tag`，范围固定本人名下项；不需要且不得使用 `assignees` 扩大范围。`tag_batch` 段或 `tag` 缺失 → 汇报「补标未配置（准入标待定）」，本轮零写入并结束。

未配置不是失败；不得自行猜名单或标名。

## 2. 渲染 WIQL 并查询

共同条件为类型/状态白名单、未 hold、未 blocked、未打准入标。负责人条件按工作区选择：

- bot：`AND [System.AssignedTo] IN (<tag_batch.assignees 逐项，单引号包裹，逗号分隔>)`；名单原样进入 `IN (...)`，括号/反斜杠无需转义。
- 个人工作区：`AND [System.AssignedTo] = @me`。

```sql
SELECT [System.Id], [System.AssignedTo] FROM workitems
WHERE [System.WorkItemType] IN ('需求','Bug')
  AND [System.State] IN ('已建议','已分析','活动')
  AND [System.AssignedTo] IN (<名单逐项，单引号包裹，逗号分隔>)   -- bot；个人工作区改为 = @me
  AND [System.Tags] NOT CONTAINS 'multica:hold'
  AND [System.Tags] NOT CONTAINS 'multica:blocked'
  AND [System.Tags] NOT CONTAINS '<准入标>'
```

执行 `rondo query --wiql "<上面的 WIQL>"`，输出须为 JSON 数组，取各项 `id`。查询失败、输出非 JSON 或结果为 UNKNOWN → 停止本轮，如实汇报，不重试、不写入。

## 3. 写入与报告

- **命中为空**：汇报「命中 0 项」，零写入并结束。
- **命中非空**：执行 `rondo tfs tag-batch --ids <逗号分隔的 id 清单> --add "<准入标>"`。单项失败不中断其余项；命令内置幂等回读，不得省略，也不要求 Agent 额外二次读取。

按退出码处理：

| 退出码 | 含义与报告 |
|---|---|
| `0` | 全部成功（含幂等 NOOP）；汇报 `total` / `changed_count` / `noop_count` 与命中清单（id + AssignedTo） |
| `2` | 存在单项失败；如实汇报 `failed` 清单（id + error），不自动重试，下轮定时跑自然覆盖仍符合条件的项 |
| `3` | UNKNOWN（环境/凭据/写未确认）；整体停止，禁止自动重试，汇报原因并等待人工核对 |

除 `tag-batch --add` 外不做任何 TFS 写操作：不改派、不评论、不动其他标记。`multica:hold` 项已被 WIQL 排除，绝不再碰。
