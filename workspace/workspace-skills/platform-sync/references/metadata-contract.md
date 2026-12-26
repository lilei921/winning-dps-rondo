# TFS Work Item → Multica Issue 数据契约

`platform-sync` 写入的 Issue metadata：

| Key | 来源 | 写入时机 | 已存在 Issue 是否更新 |
|---|---|---|---|
| `source` | 固定 `tfs` | 创建 | 否 |
| `tfs.id` | Work Item ID | 创建 | 否（幂等身份键，不可变） |
| `tfs.type` | Work Item Type（`Requirement` / `Bug`） | 创建 | 是 |
| `tfs.url` | Work Item URL | 创建 | 是 |
| `tfs.changed_at` | Work Item ChangedDate | 创建 | 是 |
| `tfs.body_at` | 正文投影对应的 ChangedDate | 创建 / 正文刷新 | 是（正文书签） |
| `tfs.intake_pending` | 未完成初始化的恢复标记 | 创建后、初始化完成前；回读成功后删除 | 仅用于未完成初始化的 Issue 恢复 |
| `tfs.assignee` | `System.AssignedTo` 整串（`显示名 <WINNING\账号>`） | 创建 | 条件更新，见规则 8（bot 回寄地址唯一依据） |
| `tfs.bot_state` | sync 状态栏镜像胎记（`review` / `question` / `blocked` / `hold` / `pr_review` / `running`） | 状态栏镜像拨状态时写入（仅人工作区）；`running` 为 bot 持有期停放哨兵 | 标消失或镜像失效时由 sync 摘除（摘自有键不算触碰执行事实）；`running` 哨兵在 TFS `multica:running` 标在位时替代摘除（状态拨回 `backlog` 但胎记保留，人侧「含 `tfs.bot_state` 即免动」护栏不断档），running 标消失或镜像标到达时自愈迁移；同时是批准/驳回反向镜像（`review`）与答复镜像（`question`）的扫描键；`pr_review`（PR 送审）= PR 待审，落 `pr_review` 自定义栏（工作区须预建该 status） |
| `tfs.answer_mirrored` | 答复镜像幂等水印（已镜像评论 id 的 CSV） | mirror-approval 镜像答复评论后写入（仅人工作区、`tfs.bot_state=question` 的影子） | 同一评论绝不二次镜像；question 态随 TFS 双标摘除回落后由 sync 摘胎记，本键由 issue 生命周期兜底 |
| `tfs.question_mirrored` | 待定镜像 rev 水印（已镜像的【bot 待定】块 rev） | reconcile 拨 question 态（或已在该态）时镜像最新【bot 待定】块为影子评论【TFS 待定镜像】后写入（仅人工作区） | 同 rev 幂等不重发；新轮待定（rev 更大）镜像新块并更新；旧镜像评论保留成历史链；水印丢失 → 重发一条重复镜像（纯信息评论，无害不修） |
| `tfs.comments_mirrored` | 通用评论镜像 rev 水印（增量扫描游标） | reconcile 对胎记项镜像【bot 】前缀全族里程碑评论（【bot 待定】由 question 特例通道独占）为影子评论【TFS 镜像】后推进到本轮最大 rev（仅人工作区） | 与 `tfs.question_mirrored` 双键并存、语义不同不合并（本键锚游标推进，含非里程碑更新跳过即推进）；去重闸 = 镜像评论标注行内嵌 `TFS rev {n}`（崩溃重入兜底，水印丢失重扫不重复发）；【TFS 镜像】前缀是 mirror-answer / mirror-approval 的 self-loop 排除锚（机写块作者=owner 本人，不镜像不摘标） |
| `tfs.delivery_mirrored` | 独立 Bug 交付完成信号 rev 水印（已消费的【bot 交付完成】块 rev） | reconcile 对 `tfs.type=Bug` 影子回收交付完成评论信号时写入（仅人工作区） | 与 `tfs.comments_mirrored` 分离（语义不同不合并）；同 rev 幂等不重复收口/镜像；影子拨 `done` 后不再扫描，本键仅作审计与崩溃重入兜底 |
| `analysis.open_decisions_pending` | 待定问题收口守卫幂等锚点（sha256(open_decisions) 全哈希） | 审批桥 review-request 前置守卫触发时写入（仅 bot 工作区） | **分析续跑消费答复时删除**——intake-activate 恢复唤醒以该键为 question 路由依据（定向 @Analysis Agent），残留会把后续普通恢复误路由；部分答复则重写为剩余项哈希 |

## 数据一致性规则

1. `tfs.id` 是同步幂等的身份键。同一 `tfs.id` 命中多个 Issue 时身份不唯一，返回 UNKNOWN。
2. 已存在 Issue 只更新允许刷新的来源字段、正文及书签，不覆盖 `status`、`assignee` 或其他运行事实。——例外（bot 状态栏镜像）：人工作区（sync 配置无 `service_account` 键）允许 sync 将 TFS 标记镜像到状态栏，仅限两种 Issue：处女影子（Owner=Analysis Agent ∧ `status=backlog`）与镜像自立的态（胎记 `tfs.bot_state` 在位 ∧ status 与胎记栏一致）；映射为 `multica:review`→`in_review`、`multica:question`→`in_review`（待定问题收口守卫：与待批同栏待人表态）、`multica:blocked`→`blocked`、`multica:hold`→`on_hold`（自定义栏，工作区须预建该 status）、`multica:pr_review`→`pr_review`（PR 待审，自定义栏同须预建），多标同在优先级 hold > question > blocked > pr_review > review（question 与 blocked 双标同在时 question 更具体；blocked 必须压过 pr_review——PR abandoned 升级信号不被待审遮蔽），标消失：TFS 终态（已解决/已关闭等白名单，`resolveClearTarget`）→ 拨 `done` 收口 + 摘胎记 + 末轮评论镜像/终态说明评论（与孤儿清扫共用同一白名单），非终态 → 拨回 `backlog` + 摘胎记；若 TFS 仍带 `multica:running` 标（bot 持有期）→ 拨回 `backlog` 但胎记改写为 `running` 哨兵（不摘除）——否则清空胎记后人工把影子拖回进行中会触发 Run/接管且影子永久停镜像，哨兵项每轮判 none 零写入，running 标消失或镜像标到达时自愈迁移；写入一律 `--no-start`，永不映射 `todo`。人一旦准入/接管/手动拨态，sync 永久停手，仅摘除自有胎记键；needs_human 原生 blocked（blocked + Analysis Agent + 无胎记）绝不拨。question 态附带内容镜像：拨 `question` 态（或已在该态）时把 TFS 最新【bot 待定】评论块原文镜像为影子评论【TFS 待定镜像】（附「本块为机器镜像仅供参考，答复请另发新评论」指引行），rev 水印 `tfs.question_mirrored` 幂等；镜像块以【TFS 待定镜像】前缀被 mirror-answer 排除出答复判定（防 self-loop：机写块作者=owner 本人，不镜像不摘标）。通用评论镜像：胎记项（本轮拨入或胎记在位）每轮把 TFS updates 增量里【bot 】前缀全族里程碑评论（【bot 认领】/【bot 待批】/【bot 自动批准】/【bot 自动批准生效】/【bot 升级】/【bot 熔断】/【bot 待审】等；【bot 待定】由 question 特例通道独占，不重复镜像）逐条镜像为影子评论【TFS 镜像】（标注行 `TFS rev {n} · 作者 · 时刻` + 原文照搬），双闸幂等（`tfs.comments_mirrored` 游标水印 + rev 去重锚）；镜像块以【TFS 镜像】前缀被 mirror-answer 与批准镜像双双排除（self-loop 防线）。胎记孤儿清扫：reconcile 主循环后 sweep 带 `tfs.bot_state` 胎记但本轮 TFS 查询未覆盖的影子 Issue（bot 持有期项离开 `AssignedTo=@me` 视野后的僵尸态），按 `tfs.id` 直读 TFS 收敛——镜像标仍在位 → 继续跟随（同一 planStatusMirror 拨态 + 评论镜像增量）；标消失 ∧ AssignedTo=本人 → 不动（下轮回主查询视野）；标消失 ∧ 非本人 ∧ TFS 终态（已解决/已关闭等白名单）→ 拨 `done` + 摘胎记 + 【TFS 镜像】终态说明评论；标消失 ∧ 非本人 ∧ 非终态 → 拨回 `backlog` + 摘胎记（TFS 仍带 `multica:running` 标时胎记改写 `running` 哨兵，同主循环）；TFS 项读不到 → fail-closed 不动留痕。护栏与主循环同款三条零放宽（人动过即永久停手只摘胎记；脏胎记摘键修复；永不映射 todo）。**独立 Bug 收口**：仅 `tfs.type=Bug` 的 Issue——① 交付完成评论信号：TFS updates 出现归一化首行 `【bot 交付完成】` 的未消费块（rev > `tfs.delivery_mirrored`）→ 拨 `done` + 摘胎记 + 把该块镜像为【TFS 镜像】评论 + 推进 `tfs.delivery_mirrored`；② 处女影子终态兜底：无胎记 ∧ `status=backlog` ∧ Owner=Analysis Agent ∧ TFS 终态白名单 → 拨 `done` + 终态说明评论（人工验收关单；存量无前缀旧评论亦靠此收敛）。两条均要求 `multica:running` / `multica:blocked` 不在位，且沿用"人动过状态/接管改派即停手"护栏；**需求（Requirement/需求）链路不适用**，其收口仍只走状态信号。
3. Issue 正文投影 TFS 原始上下文：按工作项类型选择主内容字段（`Bug` → `Microsoft.VSTS.TCM.ReproSteps`（重现步骤）；其他类型 → `System.Description`、`Winning.Demand.Analysis`），主字段无论是否为空都渲染小节；主字段之外的已知内容字段非空时追加投影，保证任何源内容不丢。`Microsoft.VSTS.CMMI.Symptom`（症状）字段整体过滤，不参与正文投影、乱码统计与内嵌图片物化（该字段常残留复制模板/旧 Bug 内容）。创建时写入；`tfs.body_at` 与当前 `changedDate` 不一致（包括书签缺失）或有附件待物化时，通过 `issue update --description-file --no-start` 刷新正文并更新书签。HTML 字段确定性转为文本；存在 U+FFFD 时在正文末尾标明数量（统计覆盖全部投影字段），不猜测修正。
4. 附件映射保存在正文中，固定格式为 `- <name> — [TFS 原始](<tfs附件url>) / [Multica 副本](<multica下载url>)`。通过已有映射识别已同步附件，不重复上传；新附件由 `rondo workitem download-attachment` 下载（gzip 存储自动解压），再通过 `issue update --attachment` 上传（平台在正文尾部追加附件引用，实测为 `![name](url)` 图片语法，旧契约为 `!file[name](url)`，两种形态均识别）。平台不对附件去重或回查；崩溃遗留的裸附件引用按文件名认领，同名歧义返回 UNKNOWN。TFS 已删除的附件从正文移除，已上传副本保留（平台无删除 API）。内容字段 HTML 中内嵌的 TFS attachment 图片（`<img src=".../_apis/wit/attachments...">`，GUID 在路径段或 `FileNameGUID` 查询参数两种形态；src 中 `&amp;` 实体先解码）视同 AttachedFile 附件，按 URL 去重后并入同一映射与物化流程（备注标记"（正文内嵌）"），正文图片原位置保留 `[图片: 见附件段]` 占位；非 TFS 的外链图片不物化，正文保留 `[图片: <url>]` 占位。
5. `tfs.type` 保留 TFS Work Item 类型，不将其解释为 Technical Change Kind。
6. 新建 Issue 的初始字段为 `status=backlog`、`assignee=Analysis Agent`。来源、附件及初始化字段回读成功后，才视为初始化完成；同步本身不将状态改为 `todo`。——例外：人工作区的处女影子可随状态栏镜像拨离 `backlog`（到 `in_review` / `blocked` / `on_hold` / `pr_review`），见规则 2 例外条款。
7. `tfs.intake_pending=true` 用于定位初始化未完成的 Issue。仅当该 Issue 仍指派给 `Analysis Agent` 且状态为 `backlog` 或 `todo` 时允许恢复；若已为 `todo`，只完成初始化收口与标记清理，不覆盖当前状态或指派。其他已存在 Issue 按规则 2 更新，不重新初始化。
8. `tfs.assignee` 是 bot 认领记账与回派（收口/升级/被接管三时刻回寄本人）的唯一依据。刷新规则（reconcile 实现）：值为空 → 随 `System.AssignedTo` 写入；当前值是 service account（`sync.service_account` 配置，bot 持有期痕迹）→ 随 AssignedTo 更新；已是人类 owner → **不被覆盖**（bot 持有期间 TFS AssignedTo 挂在 service account 名下，该回灌不得冲掉人类 owner 记账）。同人判定支持 unique name / 显示名 / 整串三形态（大小写不敏感）。查询结果未带 `fields.System.AssignedTo` 时本键不更新。

## TFS 查询结果字段

配置中 `query_command` 的 stdout 为 JSON 数组，其元素使用以下字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | number/string | Work Item ID |
| `type` | string | `Requirement` / `Bug` |
| `title` | string | 标题 |
| `url` | string | Web 地址 |
| `state` | string | TFS 当前状态（仅记录，不做流程判断） |
| `changedDate` | string | 最后变更时间 |
| `fields` | object | TFS 全量字段原样透传，包含 `System.Description`、`Winning.Demand.Analysis`、`Microsoft.VSTS.TCM.ReproSteps`、`Microsoft.VSTS.CMMI.Symptom` 等 HTML 字段；其中 `Microsoft.VSTS.CMMI.Symptom` 仅透传，不参与 Issue 正文投影 |
| `attachments` | array | AttachedFile 关系映射为 `{ url, name, comment }`；`name` 为真实文件名，无附件时为空数组 |
