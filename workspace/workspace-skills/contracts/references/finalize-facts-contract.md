# Finalize Facts 契约（metadata）

Delivery Issue 上与收口相关的 metadata key（均为 string 类型存储；JSON 值见各表）。**本文件为 finalize metadata 投影契约的唯一权威**。

## 消费的既有事实

| key | 来源 | finalize 用途 |
|---|---|---|
| `tfs.id` / `tfs.type` | platform-sync | TFS 来源身份：任一字段存在即按 TFS 来源核验，回写要求正整数 `tfs.id` 与 `需求` / `Bug` 类型，缺失或非法 → UNKNOWN。两者均缺为 Multica 原生 Issue，不因此 UNKNOWN，身份分类改由 `analysis.change_kind` 提供；`Bug` 走独立交付语义（无子任务面、状态保持活动） |
| `tfs.assignee` | platform-sync | 回派地址唯一依据：需求收口回派（Complete 内置 release）与独立 Bug 收口回派（TFS Writeback）都用它；独立 Bug 缺失/为空 → FAIL 停手不猜 |
| `analysis.change_kind` | analysis | Multica Issue 持久化分类：`corrective` / `intentional`；正常 Finalize 须与当前 Change Schema 一致；`done` 的幂等回放只核对服务器端有效值及必要交付事实，不重新依赖可能已卸载的根仓 |
| `analysis.change_ref` | analysis | 定位唯一 OpenSpec Change；读取其 `.openspec.yaml` 的 Schema（含归档恢复路径），当前只允许 `corrective-change` / `intentional-change` |
| `analysis.gate.result` | analysis | 须 = `PASS`；Intentional 还须具有 `analysis.ai_review.verdict=APPROVED` 与非空 `analysis.ai_review.findings_ref` |
| `analysis.verify_agent.recommendation` | analysis | Analyst 初始专业建议，仅供 Human 审核；Finalize 不按此字段决定是否必须独立验收 |
| `verify_agent.required` | `rondo dev materialize` | Human 已批准的最终执行事实（Metadata string `"true"` / `"false"`），必须与 `analysis.human_approval.verify_agent_required` 一致；缺失、冲突或非法 → UNKNOWN；true 且独立验收未实现/无当前有效 PASS → UNKNOWN，不放行 |
| `current_pr` | delivery / `rondo pr materialize` | required PR 集合；逐条回核终态与身份；`repo_key` 值须为 repo-context 的 `repo_id`。**免 PR 路由**：`current_pr` 缺失或为 `[]` 且 `pr_prep` 含 `root@<source_branch>` 根仓直付登记 → 纯根仓交付，走免 PR 收口（见下节）；两者皆非空（混合交付）或两者皆缺 → UNKNOWN 交 Lead |
| `dev.dispatch` | delivery（`rondo dev materialize`） | 当前 active Task Set 与 `tfs_task_ids` 映射来源；需求缺失或无 active 条目 → FAIL（前置，零创建），Bug 无任务面。子任务创建/复用/认领、工时、Commit Artifact Link 与字段回填算法见 `delivery/references/tfs-writeback-contract.md` |

## 本契约写入的事实

### `analysis.human_approval`（Delivery Lead 派发研发时写入）

```json
{"decision":"approved","by":"<人工>","at":"<ISO8601>","comment_ref":"<批准评论ID>","verify_agent_required":false,"source":{"repo_url":"<规范仓URL>","branch":"<推送分支>","commit":"<完整SHA>","change_ref":"<Change ID>"}}
```

**`mode` 字段**：可选 `"human"`（默认缺省形态）/ `"auto"`。`mode:"auto"` 由审批桥在否决窗到期无否决时写入：`by="policy:auto-approval"`、`comment_ref` 指向 bot issue 内「【bot 自动批准生效】」镜像评论（审计锚点 = TFS 侧「【bot 自动批准】」评论）、附加 `policy:{version,tier,scope_hash}`。merge-approved / materialize 的既有硬校验（合法 JSON + 真实存在的 comment_ref + source 一致）对两种形态同构成立，不区分 mode。批准来源一致性按 `contracts/references/analysis-source-contract.md`；放行后的 merge-approved → materialize 操作路由由 `delivery/SKILL.md`「派发」节持有。

**`mode` 扩值**：新增 `"human_local"` 与 `"answer_approval"`。`mode:"human_local"` 由 `rondo analysis approve-local` 在个人工作区手动项（无 `sync.service_account` ∧ 无 `tfs.bot_state` 胎记）上写入：`by` = 平台成员名（owner 经 `approval_mirror_map` 核验）、`comment_ref` 指向 **Issue 内** owner 的整行「批准」评论（零 TFS 写入）。`mode:"answer_approval"` = 答复即批准快道：bot 链形态 `comment_ref` 指向「【bot 答复批准】」镜像评论；本地形态由 approve-local 写入，`comment_ref` 指向 Issue 内【bot 待定】之后 owner 的答复评论。四值硬校验同构（JSON 合法 + comment_ref 真实存在于 Issue 评论 + source 一致），merge-approved / materialize 不区分 mode。**`analysis.human_rejection`**（approve-local 驳回幂等锚）：`{"comment_ref":"<驳回评论ID>","at":"<ISO8601>","by":"<平台成员名>"}`——同一评论重复执行 NOOP；仅个人工作区本地批准链路写入，bot 链不使用。

### `analysis.auto_approval_pending`（审批桥 review-request 自动批送出时写入）

```json
{"tier":"corrective","policy_version":"1.0.0","pending_until":"<ISO8601 否决窗截止>","force_verify_agent":false,"scope_hash":"<approval_scope 的 sha256>","marked_at":"<ISO8601>"}
```

- 语义 = 否决窗计时中，**批准尚未生效**；窗未关任何消费者不得把它当批准；
- approval-scan 放行（窗到期/提前批准）或升级（否决）时摘除；`analysis.human_approval` 只在放行时写入；
- 缺失 = 非自动批语境（人工门项无此键）。

Delivery Lead 基于真实 Human 评论，将同意 Analyst 推荐或明确 Override 后的最终 Independent Verification Decision 写为 `verify_agent_required`（JSON boolean）；`comment_ref`、`by`（批准人）、`at`（ISO8601 时间）均必填，须与派发命令的 `--approved-comment-ref` 一致。CLI 核对可确认的字段形状与评论存在性；评论的语义和作者授权由 Delivery Lead 在现有 Human Review 机制中确认，不从关键词或脚本推断。无明确最终决定时先澄清，不推断 false。派发前 `rondo dev materialize` 验证批准评论存在、Human 决定及引用一致，再投影 `verify_agent.required` 并回读，之后才写入 `dev.dispatch` / 创建 Sub-Issue。已投影结果冲突时安全停止；已经有 active `dev.dispatch` 且新 Human 评论仅调整独立执行者要求时，允许按新评论重新调用相同 `rondo dev materialize`，只修改最终 `verify_agent.required`，原派发评论、任务和 Sub-Issue 保持不变。原有批准评论不能自行被改写为相反 boolean，必须有新评论作为授权依据。
当前 `analysis.source`、批准的 `source` 或任一派发历史出现来源字段时，必须有有效的当前来源、匹配的批准来源和 active 派发来源（仓库、commit、change_ref）；失效派发可保留旧来源。仅三处均无来源字段的历史交付可继续既有收口，不从当前 HEAD 补猜版本，也不能将新记录缺失或损坏的来源按旧数据放行。新派发始终必须提供来源。

Finalize 只消费上述最终执行事实和对应批准来源；当前 Verify Agent / Independent Verification Gate 尚未实现，`true` 一律安全停止，不将 Analyst 原始 Recommendation 或任意测试结果冒充独立验收。

### `finalize.pending`（`rondo delivery finalize --phase prepare` 在收口副作用开始前写入）

```json
{"event_keys":["<issue>#<repo_key>#<pr_id>#completed","..."],"recorded_at":"<ISO8601>","prepared_change_ref":"<change_ref>"}
```

- 收口副作用事件键的平铺投影；`repo_key` 段使用 repo-context 的 `repo_id`；**存在即表示尚需对账**，即使 Issue 已离开 `in_review`；
- **独立 Bug 形态**：在同一事件键之外追加 `prepared_kind:"bug"` 与 `prepared_bug_digest`（`bug.delivery`/PR 身份的稳定摘要）。Bug 的 Complete 要求两者与当前事实一致，禁止直接 Complete；`prepared_kind` 与其它模式冲突 → FAIL；
- **免 PR 路由的 event_keys 形态**：`<issue>#root@<source_branch>#<candidate_commit>#delivered`（合成键，无 PR id）；
- 收口后置条件全部确认后由脚本删除；
- 已存在 → 恢复模式：按当前事实只补缺失步骤，不重放已完成副作用。Issue 已 `done` 时，必须先确认服务端的 `analysis.change_kind`、合法 `analysis.change_ref` 和 `analysis.gate.result=PASS`，再清理残留 pending；无效时不清理，拒绝返回假 PASS。

### `delivery.summary_comment_id`（`rondo delivery finalize` 写回）

Final Summary 评论 ID。重试时凭它跳过重复评论（不重复追加相同评论）。存在即跳过 Summary 步骤。

### `delivery.tfs_written`（独立 `rondo tfs writeback` 完成父项回写时置位）

外部 TFS 回写完成或原生 Issue 流程了结标记，值 `true`。父项段已整体完成（含评论）才置位；部分成功时不置位，重试补缺。独立 Bug 的完成判据、回读核验和过期标记拒绝由 `delivery/references/tfs-writeback-contract.md` 唯一定义。**Multica 原生 Issue** 无外部 TFS 回写对象，本标记仅表示该流程段已了结，不冒充 TFS 父项完成事实。

### `delivery.root_merges`（免 PR 路由 prepare 落账）

免 PR 路由的根仓直付收敛结果：`{deliveries:[{repo_key, source_branch, candidate_commit, merge:{strategy, master_commit}}]}`。prepare 收敛成功后写入；complete 凭它幂等跳过重复收敛（源分支可能已被清理，重 fetch 会 UNKNOWN）；缺失则 complete 补收敛。

## 免 PR 收口路由（纯根仓交付）

适用：纯 OpenSpec/文档类 Change（无业务仓交付）。Engineer 以 `rondo dev pr-prep --repo root --source-branch <agent 分支> --candidate-commit <sha>` 登记根仓交付；`rondo pr materialize` 跳过 `root@` 条目，`current_pr` 为 `[]`。

**证据工件落点**：登记候选只含交付物本身；`evidence*.json` 与勾选后的 `tasks.md` 由 Engineer 作为独立根仓提交**直推根仓收敛分支**（默认 master，以 registry `root_target_branch` 为准），不进入交付分支（否则证据须引用包含自己的候选，自引用不成立）、不留未提交（Gate 读 finalize 检出的工作树，别处的未提交/分支内文件不可见）。候选覆盖维持前缀精确匹配——证据引用候选本身即可。

finalize 路由判定：`current_pr` 缺失/为空 + `pr_prep` 含 `root@` 条目 → 免 PR 路由；两者皆非空（混合交付）→ UNKNOWN；两者皆缺 → UNKNOWN（无交付事实）。免 PR 路由的 prepare 顺序：

1. PR Transition Gate 与业务仓对账跳过（无 PR / 无业务仓）；
2. 纵深防御：Evidence 含任何根仓以外提交 → FAIL（该交付不是纯根仓交付）；
3. Delivery Completion Gate 原样执行（Evidence 覆盖 `root@` 候选按根仓检出路径匹配）；
4. 逐条陈旧头校验（远端交付分支 HEAD == 登记候选，不等 → UNKNOWN 交 Lead）后 mergeToBranch 收敛目标分支（默认 master），落账 `delivery.root_merges`；
5. 检出切到收敛分支并安全快进（分叉保留现场 UNKNOWN），归档提交直接落在收敛分支，复用既有归档/push/二次合并路径；
6. 落账 `delivery.master_merge`（归档收敛），清理 analyst 分支与根仓交付源分支（`agent/` 前缀守卫，best-effort 降级告警）。

complete 阶段：`delivery.root_merges` 在位 → 跳过收敛；缺失 → 补收敛；随后切收敛分支、回核归档、summary、done、清 pending，与 PR 路由相同。

## 收口顺序与中断恢复

1. 核对当前 Change Schema、Human 最终 Verify Decision、PR 终态与当前候选的 Evidence / contract_files 覆盖。
2. 持久化 pending；先保存当前 Change 的合法修改，再执行 OpenSpec archive、提交并推送归档结果。
3. 已移动到唯一归档目录但尚未 commit/push 时，只允许本次 Change 的源目录、精确归档目录与本次关联 Spec 路径；其他归档或无关 WIP 必须 UNKNOWN，不夹带提交。
4. 收口执行者：需求路径由 Delivery Lead 的项目 Issue Run 执行；独立 Bug Delivery 由 Platform Sync Agent 在其 Run 直接执行（不交接 Lead）。两者同一 Run 内：`delivery finalize --phase prepare` → 独立 `rondo tfs writeback` → `delivery finalize --phase complete`。TFS writeback 全部 PASS 且必要状态回读后才追加 Final Summary，再回读并置 done / 清理 pending；归档或回写失败时不得提前发布完成摘要。

Evidence 的字段与当前覆盖规则由 engineering Skill 的 references/development-evidence-contract.md 定义；历史 Evidence 不删除、不为通过 Gate 改写其哈希。
