# TFS 收口统一回写契约（tfs-writeback）

>> Owner：delivery。原独立 `tfs-writeback` Skill 已裁并入交付链路，主流程由收口链路调用 `rondo tfs writeback` CLI。本文件是其全部裁定的唯一成体系载体。

## 定位与红线

- 定位：**PR 审核通过前对 TFS 工作项写动作为零**（唯一例外是 pr materialize 建 PR 时的工作项关联，那是交付物本身）；本步是全部 TFS 写操作的唯一收口。——bot 自动跑例外白名单（"写动作"指字段/状态写；标记与里程碑评论是 bot 链路的合法载体，不算违反本红线）：`multica:*` 标记打摘（认领/running/review/question/blocked/hold/pr_review 各时刻）、里程碑评论（【bot 认领】/【bot 待批】/【bot 自动批准】族/【bot 待定】/【bot 升级】/【bot 激活】/【bot 现场交接】/【bot 待审】/【bot 交付完成】）、认领/回派的 AssignedTo 写（法定时刻）。
- 旧的 `rondo tfs materialize-tasks` / `rondo tfs resolve-tasks` 在 CLI 保留标 deprecated，仅作在途交付恢复入口，正常流程不得调用。

## Preconditions

- 配置 `config/repo-registry.json`（由调用方 delivery Skill 经 `--config` 传入）。
- 来源身份双轨：`tfs.id` / `tfs.type` 任一存在即按 TFS 来源核验，要求正整数 `tfs.id` 与 `需求` / `Bug` 类型；两者均缺为 Multica 原生 Issue，跳过外部 TFS 写链。OpenSpec Delivery 需要 `analysis.change_ref`；独立 Bug Delivery 需要完整 `bug.required_repos`、已验证的 `bug.delivery` / PR 身份和 `finalize.pending.prepared_kind=bug / prepared_bug_digest`，不依赖 Change。Bug Prepare 必须已核实合并 PR 的实际 Source Commit == 已验证的 Candidate Commit。Requirement 仍需 `dev.dispatch` 至少一条 `active:true` 条目且 `task_refs` 非空。
- PR 已全部 completed，必须经对应模式的 `delivery finalize --phase prepare` 写入并回读当前准备标记；standalone 调用（恢复入口）也不得绕过。
- 仅 Requirement 需读取 OpenSpec `tasks.md`；独立 Bug 不创建 TFS Task，也不使用 `tasks.md`。

## Procedure

```bash
rondo tfs writeback --config "<config-path>" --issue <KEY>
```

Multica 原生 Issue 完成相同的 Prepare / Archive 前置后，跳过下述外部 TFS 写链，仅置 `delivery.tfs_written=true` 作为外部回写已了结标记；Complete 不再回读不存在的 TFS 父项。

TFS 来源由单命令执行四步（每步幂等、断点续走；顺序硬约束：子任务全部解决后才走父项链）：

1. **任务物化（仅 需求）**：按 active dev.dispatch 的 task_refs 并集 + tasks.md 预估尾注创建/复用/认领 TFS 子任务（标题前缀 `[<issueKEY> <ref>]`，孤儿认领防重复），映射回填 `dev.dispatch[].tfs_task_ids`；存量映射（legacy 在途交付）直接复用。Bug → 本步 skipped。
2. **commit 关联（仅 需求，best-effort）**：扫描 Change 目录（含归档后位置）顶层 `evidence*.json` 的 `commits[]`，按**全部** dispatch 条目（含失效）的 task_refs 归并 sha，经 `rondo workitem link-commits` 把 commit 以 Artifact Link 挂到对应任务（按仓库 GUID + SHA 寻址，与分支无关——PR 完成后源分支删除不影响）。根仓 commit 显式跳过；链接失败记 `commit_link_failed`，**不阻断**。
3. **任务解决（仅 需求）**：OriginalEstimate（OE）缺失任务先幂等回填（OpenSpec 尾注优先、缺省默认占位 1h——TFS 置「已解决」时 OE 必须非空，否则 HTTP 400 TF401320；审计见输出 `estimate_backfilled`），再逐任务 `set-state 已解决 --complete-with-estimate`（rondo 按任务链 已建议→活动→已解决 逐跳中转；落库 RemainingWork=0、CompletedWork=OriginalEstimate）+ 回读核对。
4. **父项回写**（子任务全部解决后才到这一步，两类来源语义不同）：
   - **需求**：状态链 已建议→活动→已分析→已解决（rondo 逐跳 walk）+ **打 `AI-PR-CHECK` 信号标**（见下）+ 收口评论；`delivery.tfs_written` 为评论防重键（状态已写评论未写时不置位，重试补评论）。
   - **独立 Bug**：**状态保持「活动」**（当前非「活动」才置位；绝不置已解决——由验收人确认后手工关闭）+ 摘 `multica:running` / `multica:pr_review` 双标（`AI-AUTO-DEV` 准入标**保留**）+ 回派 metadata `tfs.assignee` 人类 owner（缺失/为空 → FAIL 停手不猜）+ **打 `AI-PR-CHECK` 信号标** + 交付完成评论（首行固定 `【bot 交付完成】` 里程碑标记——人侧 reconcile 认它为独立 Bug 的确定性收口信号，把影子拨 `done` 并镜像该块；需求收口评论不带本标记）+ 回读确认；`delivery.tfs_written` 为幂等标记（已置位时先回读核验一致才复用，否则 UNKNOWN 拒绝过期标记）。
   - **`AI-PR-CHECK` 信号标**：仅「PR 已合并」的对外信号，**非收敛条件**——best-effort 打标（幂等 NOOP 内置），失败记 `pr_check_tag=failed`（附 `pr_check_tag_error`）**不阻断主链**；不纳入回读核验（`verifyTfsWriteback` 与 Validation 均不含此标）；状态语义（需求已解决 / Bug 活动）一律不变；`delivery.tfs_written` 已置位的 skipped 路径幂等补打。

## writeback 消费的 tasks.md 约定（现行口径）

- **预估尾注 `[预估: Nh]` 是可选历史兼容输入**（工时独立于工程拆分，不决定 OpenSpec Task 粒度；Analysis Gate **不校验**尾注）。不写合法；写了则须为行末格式 `/\[预估:\s*(\d+(?:\.\d+)?)\s*h\]\s*$/i` 且 N>0——存在但无法解析 → 拒绝（exit 2 零写入），不得把非法尾注伪装成有效工时。**无 6h 上限**。
- 尾注用途：物化时经 `workitem create --estimate N` 写 OriginalEstimate 与 RemainingWork（CompletedWork 创建时不写，置「已解决」时由 `--complete-with-estimate` 确定性落库 CW=OE）；尾注缺失的任务在解决前按默认占位 1h 幂等回填（审计以 `estimate_backfilled` 为准）。reused/adopted 路径不补写工时（既有任务预估值以创建时为准，不重写历史事实）。
- **标题**：源头约定 task 声明首分句为"动作+对象"短标题（不机器校验，分句边界是语义判定）；脚本兜底确定性截断——`TITLE_TEXT_MAX = 80` 字符，超出截断 + `…`；prefix `[<issueKEY> <ref>]` 不参与截断（身份前缀完整保留）；完整行文本追加进 TFS 描述（一行 `Task: <原生行文本>`，标注来源 tasks.md）。孤儿认领按 `title.startsWith(prefix)` 匹配，截断只发生在 prefix 之后，认领路径不受影响；存量已创建任务不改标题。

## Validation

- 退出码 `0`（PASS）；回读确认：
  - Multica 原生 Issue：无 TFS 外部事实可回读，确认 `delivery.tfs_written=true` 仅作流程了结标记；
  - 需求：各子任务 state=已解决 且 RemainingWork=0 且 CompletedWork=OriginalEstimate（OE 缺失任务置态前已幂等回填，事实见 `estimate_backfilled`；`estimate_missing` 为回填前旧行为遗留字段，正常应为空）；任务「开发」栏挂有本次交付 commit 的 Artifact Link（`commit_links.linked`；`commit_link_failed` 非空属放行项，交人工补）；父项 state=已解决，且存在收口评论；`delivery.tfs_written=true`；
  - 独立 Bug：父项 state=**活动**、AssignedTo=metadata `tfs.assignee`、`multica:running`/`multica:pr_review` 已摘净（`AI-AUTO-DEV` 保留）、存在首行为 `【bot 交付完成】` 的交付完成评论；`delivery.tfs_written=true`。子任务/commit 关联整段 skipped（不建 TFS 任务）。
- 幂等：同一 Issue 连跑两次，第二次各步全 skipped/复用（无重复建任务、无重复评论、无重复链接）。

## Output

- 需求输出 `{ result, issue, parent, tfs_type, tasks_materialized?: {created, reused, adopted}, commit_links?: {linked, skipped, commit_link_failed, evidence_missed, ...}, tasks_resolved?: {resolved, estimate_missing, estimate_backfilled}, parent_writeback: {status, ...} }`；
- Bug 输出 `tasks="skipped_bug"`、`commit_links="skipped_bug"` 与 `parent_writeback`，不输出 `tasks_materialized` / `tasks_resolved`；成功准备身份通过 `prepared_bug_digest` 核对，不需要 OpenSpec Archive。
- Multica 原生 Issue 输出 `tfs_writeback="skipped_no_tfs_source"`，并保留 `delivery.tfs_written=true` 流程了结标记。
- FAIL/UNKNOWN 原样附 reason；UNKNOWN 输出已落账部分的事实（created/reused/adopted/resolved），不得盲目重建。

## Error Handling / Stop Conditions

- `result=FAIL`（exit 2）：前置不满足（TFS 来源的 tfs.id 非法 / 无 active dispatch / task_refs 不可定位 / 预估尾注存在但非法 / 父项不存在 / **独立 Bug 的 `tfs.assignee` 缺失**）——**零创建/零写入**，修正输入后重跑；
- `result=UNKNOWN`（exit 3）：部分写入失败（任务创建后 metadata 回写失败 / 置态失败 / 回读不符 / 父项链中途失败）——如实列明已落账事实；修复后**重跑本命令幂等自愈**（孤儿认领 + 逐跳断点续走），不得手工补写 metadata 绕过；
- `commit_link_failed` 非空但其余通过 → 仍 PASS（exit 0）：commit 关联是追溯性增强、非硬契约，交人工补链接；
- `estimate_backfilled` 非空 → 仍 PASS：OE 缺失任务已在置态前幂等回填（OpenSpec 尾注优先、缺省默认占位 1h），如实回流供审计；回填失败的进 `failed` → UNKNOWN，重跑幂等续走。
