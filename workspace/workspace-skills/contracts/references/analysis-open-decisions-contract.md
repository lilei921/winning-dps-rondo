# Analysis Open Decisions 契约

本文件由 contracts 维护，是 `conclusion.open_decisions` 待定收口守卫的唯一权威。进入待定或从待定恢复续跑时必须先读取本契约，不能等到 complete 才读取。

## 范围歧义判定顺序（AN-3）

1. 先按 Issue 标题/正文定位候选模块与仓库（可参考准入事实包的 `candidates`）。
2. 以**实际存在的代码缺口**为首要依据选择目标；有且仅有一个候选存在缺口时直接选定，不进入待定。
3. 仅当**所有候选都不存在缺口**，或**多个候选均存在缺口且需求文本无法区分**时，才声明 `open_decisions` 进入待定。
4. 不得为「看起来更完整」扩大到无缺口文件，也不得静默猜测目标；规则仍无法唯一确定即保留 `open_decisions`。

Change 命名规则与准入事实包见 `contracts/references/analysis-intake-facts-contract.md`。

## 数据结构

`conclusion.open_decisions`（可选，待定问题收口守卫）：结论非唯一可执行、存在需人类 owner 定夺的取舍时，声明 `[{question, options[], default?}]`（options 为候选答案的非空字符串数组，default 为建议项）。**声明了 open_decisions 的结论不进入审批门**：review-request 前置守卫将其转为待定态（TFS【bot 待定】评论 + `multica:question`/`multica:blocked` 双标），等人答复。

## bot 链：TFS 载体

答复消费纪律（防环）：恢复续跑时必须读取 TFS 上【bot 待定】评论之后人类 owner 的评论作为各未决项答复，把决定并入结论并**清空 `open_decisions`（同时删除 metadata `analysis.open_decisions_pending`——intake-activate 以该键路由恢复唤醒，残留会误路由）**后再 stage/complete；只答复了部分问题则保留未答复项（pending 键重写为剩余项哈希；守卫会再次待定但不重复评论）。形状非法（非数组/缺 question/options 为空）= fail-closed 落人工门，绝不自动批。收敛完成（open_decisions 清空 + pending 键删除）后 review-request 走**答复批准快道（答复即批准）**：机器核验【bot 待定】后存在 owner 答复评论，直接落 `analysis.human_approval`（mode=answer_approval）续跑派发，不再进审批门；pending 键残留或无答复则回落正常审批门。

## 待定恢复续跑（Bot/TFS 链）

- 路由：`rondo delivery next` 对 `todo + analysis.open_decisions_pending` 返回 `resume_analysis`（只读；其他状态仍按 `delivery-wait-contract.md`）。
- Lead（授权路由）：`resume_analysis` → 先只读 `rondo analysis pending-answers --issue <KEY>` 确认 `preconditions.owner_answer_present.ok=true` 且 `tfs.answers` 非空 → 有答复才置 Issue `in_progress` → 在触发评论线程 @Analysis Agent（说明「按本契约读取 TFS 答复并重收口」）→ 记 `squad activity action`。无答复（或 FAIL/UNKNOWN）保持等待状态：不得置 `in_progress`、不得 @Analysis，等 owner 在 TFS 答复触发原唤醒/blocked 链路。不得自行清 pending、在 Issue 请求批准、派发 Engineer 或制造答案。
- Analysis（恢复续跑）：先只读 `rondo analysis pending-answers --issue <KEY>`（配置缺省自动发现；`--summary-parent` 用平台本轮 `--parent`，缺省为占位不猜评论 id；Issue 非 `in_progress` 也可读取，`preconditions.issue_status` 仅回显、写/续跑命令只在 `in_progress` 返回）；仅据其返回的 mark/answers 与文件事实，将 owner 答复并入 `conclusion`、清空 `open_decisions`（仍有未决项保留并走新问题链，不伪造答复）；删除 metadata `analysis.open_decisions_pending`；再运行既有 `rondo analysis run`（stage/Gate/complete）回既有送审链。`pending-answers` FAIL（无 mark/无 owner 答复/pending 缺失/根仓或 Change 不可解析）→ 停手上报，不置状态、不写 metadata。
- 状态前置不可放宽：`analysis stage`/`run` 仍要求 Issue `in_progress`；确认答复前不得提前置 `in_progress`，也不得切 `todo` 绕过守卫。

## 个人工作区 local 分支

**个人工作区手动项的待定分支**（判定=本工作区 sync-config 无 `sync.service_account` 且 Issue 无 `tfs.bot_state` 胎记——bot 工作区 Issue 同样无胎记，必须工作区身份优先）：声明了 `open_decisions` 时不送批，改为本区待定——在 Issue 发确定性【bot 待定】评论（逐条列问题/options/default）+ 写 metadata `analysis.open_decisions_pending`=sha256(open_decisions)（与 bot 链同键同算法）+ Issue 置 `blocked`（--no-start），然后结束本阶段。owner 答复评论唤醒队长路由回来；消费纪律与 bot 链同款（未答复项保留、清空与删键成对），载体是 **Issue 内**评论（读【bot 待定】之后 owner 的答复，不读 TFS）。收敛完成重新 complete 后由 `rondo analysis approve-local` 走本地答复批准快道（answer_approval）。
