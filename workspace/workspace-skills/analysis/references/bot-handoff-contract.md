# Bot Handoff Contract（共享工作区）

本契约仅适用于 bot 共享工作区（同步配置含 `sync.service_account`）；个人工作区规则见 [Shadow Handoff Contract](shadow-handoff-contract.md)。

## 准入交接引用

准入的 Decision、评论模板、公共交接与回读分别见 [Decision Contract](decision-contract.md)、[Handoff Comment Templates](handoff-comment-templates.md) 和 [Multica Handoff Contract](multica-handoff-contract.md)；本节只维护 bot 特有规则。人区/接管按 [Shadow Handoff Contract](shadow-handoff-contract.md)。

## Human 补充信息后的恢复

bot 共享工作区中 Issue 的 `blocked→todo` 翻转归 Platform Sync autopilot：检测 TFS 侧 `multica:blocked` 标消失后，由 `rondo tfs intake-activate` 先将 TFS `AssignedTo` 回派 bot（service account），再置 todo／唤醒；Squad 持有项由该命令以评论 `@mention` 队长唤醒队长 Run，同值指派不派 Run。人不动 bot Issue（纪律约束——平台无只读角色）。

## 标记生命周期（标记只活在 TFS 侧）

| 标记 | 语义 | 谁打谁摘 |
|---|---|---|
| 准入标（`AI-AUTO-DEV`） | 人类授权"这活交给 bot"；人手动 / 19:30 自动补标；人摘 = 收回当轮授权 | 人 / 补标 autopilot |
| `multica:hold` | 人侧最高优先暂停标，单条永久收回的唯一手段 | 人打人摘；命令、冻结窗与恢复见下节 |
| `multica:running` | bot 已认领（互斥锁），认领评论须带时间戳 | bot 打；仅在正常收口 / unsupported 退出 / 被接管退出时摘；独立 Bug 与需求差异见下节 |
| `multica:blocked` | bot 卡住等人工，配评论说明原因与恢复条件 | bot 打；人处理完摘（+可选重打准入标）→ 下轮自动接续 |
| `multica:review` | bot 分析完成待人批（审批桥扫描入口，仅 bot 语境有效） | 桥放行时自摘；人除接管外不碰（误摘 = 桥失明 + Issue 冻结孤儿） |
| `multica:pr_review` | PR 待审；需求与独立 Bug 同享 | bot 打；仅在 PR 合并收口 / 升级 / 被接管时摘；人除接管外不碰，审核／退回走 PR 页，PR 状态是唯一事实源 |

## 独立 Bug 与需求收口／送审差异

- **独立 Bug**：收口回写（`rondo tfs writeback`）摘 `multica:running`＋`multica:pr_review`（保留 `AI-AUTO-DEV`），并写首行 `【bot 交付完成】` 的交付完成评论；以 `bug.delivery` 替代 `dev.dispatch` 前置，不建 TFS 子任务。
- **需求**：Complete 内置 release 摘 `multica:running`，PR 合并收口时连同 `multica:pr_review` 摘除；收口评论不带 `【bot 交付完成】`，人侧仍走状态信号。
- 两者均送审；PR 后独立 Bug 由 platform-sync 直跑 finalize，不交接 Delivery Lead。

## 暂停 / 恢复 bot 处理（人侧入口）

人对任一 TFS 工作项说「暂停 TFS `<id>`」→ 助理执行 `rondo tfs hold --id <id>`（本人 PAT，不要求 AssignedTo 是自己，运行期项在 service account 名下也能刹车）；说「恢复 TFS `<id>`」→ `rondo tfs hold --id <id> --off`。hold 是最高优先刹车：在位时送批／审批裁决／自动放行／认领／恢复全部停手，hold 时长不计入审批超时与否决窗，期间不产生超时升级；解除后按既有决定继续，hold 期间写的「批准」仍有效。hold **不终止在飞 Run**——立即停止需另行 `multica issue cancel-task`。

## 升级评论要求

bot 升级（打 `multica:blocked`）必须在 TFS 侧留评论，包含 bot Issue 链接与诊断包，字段按 [Handoff Comment Templates](handoff-comment-templates.md) 填写。通知主通道 = 改派回本人 + 晨间自查待办；邮件／mention 通知不触达。

**升级三合一入口**：bot 工作区确定性失败升级时，调用 `rondo tfs escalate --id <tfs-id> --config "<sync-config 路径>" --comment-file <诊断包 md>`，确定性完成「打 `multica:blocked` → 显式摘 `multica:pr_review`（仅摘标的补扫不重写评论）→ 回派 metadata `tfs.assignee` 人类 owner → 诊断包评论」；幂等，全 NOOP 时不重复留评论；个人工作区自动 skipped NOOP。Issue 侧置 `blocked` 仍归执行链 skill 纪律，本命令只写 TFS 侧。exit 2/3 → 如实汇报残留，不带病续跑。

**PR 废弃自动升级**：`rondo pr reconcile-status` 的 `stopped_abandoned` 分支在 bot 工作区自动执行升级，诊断评论标记 `【bot 升级】PR 被废弃，交付已停止`；结果落 `actions[].tfs_escalate {action: escalated|repaired|noop|skipped}`。`already_stopped` 每轮复检 TFS 并补写标残留／未回派／评论中断（repaired），全收敛才 noop；`tfs.id`／`tfs.assignee` 缺失 → skipped 停手不猜。`multica:running` 不摘（升级语义）。

**PR 待审期**：数字 `tfs.id` + 业务 PR 缺 `--config` 同目录 sync-config 时，pr materialize 在 PR、`current_pr`、`in_review` 写入前 UNKNOWN；原生 Issue、纯 root@ 与个人工作区保持豁免。物化后 CLI 内置执行 `rondo tfs pr-request`（打 `multica:pr_review` + 回派本人 + 【bot 待审】评论，结果落 `steps.tfs_pr_request`）；agent 不再手动调用送审命令，也禁止预判语境跳过。项回本人名下后，人在 TFS PR 页 approve／complete 即放行，abandon 即走既有 PR 废弃路由；**人走准入／takeover = 人接手自审，bot 停手**（takeover 摘标含 pr_review）。物化后的实际送审 failed/unknown 不阻断交付但须如实列出残留；`bug deliver` 非 verbose 读取 `steps.materialize.data.steps.tfs_pr_request`，可手动补送：`rondo tfs pr-request --id <tfs-id> --config "<skills_root>/delivery/config/sync-config.json"`。
