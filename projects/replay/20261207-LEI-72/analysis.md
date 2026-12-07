---
title: LEI-72 TFS 补录偏差分析
contract: SessionReplay
version: 1.0.0
status: active
created_at: 2026-12-07
updated_at: 2026-12-07
owner: winning\li_lei
---

# LEI-72 TFS 补录偏差分析

针对 Human 反馈的两点：**指派人不对**、**创建任务数多于提交数**。

## 结论摘要

1. **指派人错误不是 TFS 写入失败，而是计划里的 `assigned_to` 已经是错的。**
   TFS Record Agent 把 Multica 发起人 `lilei` 直接拼成 `WINNING\lilei` 写入计划；TFS 里确实存在这个账号，显示名同为「李磊」，所以写入成功、回读也通过。正确账号是 `WINNING\li_lei`。

2. **4 个任务对 1 个提交，是当前补录模式的允许结果，不是数据写错。**
   任务按 Issue 的 4 项交付物拆分，且创建时间早于唯一一次提交；补录模式不要求每个任务都有 Commit，而 rondo 又规定一个 Commit 只能归属一个 Task。两条规则叠加，必然出现「1 个任务有提交、3 个任务没有」。

3. **两个问题都暴露了同一类缺口：输入事实的来源没有被约束。**
   人员身份来自猜测，任务粒度来自交付物描述；CLI 只验证「写进去的等于计划里的」，不验证「计划里的等于事实」。

## 时间线（北京时间）

| 时间 | 事实 | 证据 |
| --- | --- | --- |
| 15:28:57 | Yaki（codex）运行失败：命令执行环境未就绪 | `yaki/.../replay.md`；平台完成消息 |
| 15:30:31 | Mika 首次运行，15:31:42 取消，无产出 | 平台 Run `01a24f69` |
| 15:31:54 | Mika 运行完成采集与文档产出，15:44:43 结束 | 平台 Run `01a24f6a` |
| 15:46:07 | Human：提交并推送，然后 @TFS Record Agent 创建需求和子任务并关联提交 | 评论 `01a24f77` |
| 15:46:08 | TFS Record Agent 启动（远端 Linux runtime） | 平台 Run `01a24f77` |
| 15:52:20–36 | TFS 创建需求 272225 与 4 个任务 272226–272229 | TFS `System.CreatedDate` |
| 15:54:06 | TFS Record Agent 回复「已完成」，同时说明**尚无提交可关联** | 评论 `01a24f7e` 线程 |
| 15:54:45 | Mika 推送单个提交 `dc14919`（4 个文件，+88/-3） | commit 时间；Mika 回复 |
| 15:55:14 | Mika 回复 commit SHA 与 TFS URL | 评论 |
| 15:56:06 | TFS Record Agent 把 `dc14919` 关联到 **272226** | 评论；TFS ArtifactLink |
| 15:56:48 | Human：「指派人全部改为 li_lei，其次，每个任务都没有关联提交」 | 评论 `01a24f81` |
| 15:57:25–28 | Mika 会话连续 5 次 `tfs_assign`，将 272225–272229 改为 `WINNING\li_lei` | 会话时间线 #167–171；TFS 修订 rev6 |
| 15:57:38 | 直接调 `tfs_update_workitem` 给 272227 加 Commit 关联，工具报错 | 会话时间线 #173 |
| 15:58:00 | `rondo workitem link-commits --id 272227` 失败：`Commit 已归属其他 TFS Task: 272226` | 会话时间线 #177 |
| 15:58:06 | Mika 运行被取消 | 平台 Run `01a24f81` |
| 16:00:24 | 本回放快照采集 | `issue-replay.json` |
| 16:02–16:03 | 其余 TFS 状态/原因被人工改为「已关闭 / 已拒绝」等 | TFS `ChangedDate` |

## 一、指派人员为什么不对

### 直接链路

1. Issue 元数据里登记的补录计划 `tfs.record_plan.assigned_to = "WINNING\\lilei"`。
2. rondo 对该字段只做「非空、无换行」校验，然后**原样**写入父需求和每个任务：
   `rondo/src/commands/tfs/record.ts:54`、`record.ts:206`、`record.ts:228`。
3. TFS 接受该身份并解析为真实账号 `lilei(李磊) <WINNING\lilei>`（与正确的 `li_lei` 是两个账号，显示名相同）。
4. 写入后的回读校验只比较计划值与 TFS 返回值的字符串/唯一名是否一致：
   `record.ts:86` `assignedMatches`。它是「自证」——写进去什么就校验什么，无法判断这个账号是不是业务想要的人。
5. Human 在 15:56:48 纠正后，Mika 于 15:57:25–28 用 5 次 `tfs_assign` 改为 `WINNING\li_lei`；TFS 修订记录 rev6 证实了这次转派。

**TFS 修订证据**（272226）：

- rev1–rev5：`lilei(李磊) <WINNING\lilei>`
- rev6（15:57:31）：`li_lei(李磊) <WINNING\li_lei>`

### 根因

| 层级 | 原因 | 证据 |
| --- | --- | --- |
| 直接原因 | TFS Record Agent 用 Multica 发起人用户名 `lilei` 推测 TFS 账号，写成 `WINNING\lilei` | 计划值；Agent 自述「研发人员默认填了 lilei(李磊)」 |
| 规则违反 | Agent 指令明确要求「研发人员优先依据 Human 指定或已核实的研发记录……不猜测 PAT 身份，无法确认时请 Human 提供」 | `agents/tfs-record-agent/instructions.md:9` |
| 机制缺失 | `record --inspect` 不返回任何已核验的人员身份；CLI 不解析/校验 `assigned_to` 是否为预期账号 | `record.ts:54-56` |
| 校验盲区 | 写入后只做字符串回读，无法发现「合法但错误」的账号；两个账号显示名都是「李磊」 | `record.ts:86-91` |
| 环境陷阱 | PAT 实际身份是 `li_lei`（CreatedBy/AuthorizedAs 均为 li_lei），但 Agent 没有读取，反而按用户名猜成了 `lilei` | TFS 字段 |

### 为什么难发现

- TFS 界面和评论里显示的都是「李磊」，只有唯一名不同（`lilei` vs `li_lei`）。
- 写入是用 `li_lei` 的 PAT 完成的，所以 `CreatedBy` 一直是正确的，只有 `AssignedTo` 错。
- rondo 的回读校验通过，Agent 的自动报告也显示成功。

## 二、为什么创建任务数多于提交数

### 事实

- 4 个任务在 15:52:20–36 创建，**早于** 15:54:45 的唯一一次提交；创建时可用 Commit 数为 0。
- 登记计划里 4 个任务的 `commits` 全是空数组，`commit_urls` 也是空。
- 最终只有 1 个提交 `dc14919`，它把 4 个文件的改动合并成一次提交。
- 该提交只关联到 272226；对 272227 的关联被 rondo 拒绝：`Commit 已归属其他 TFS Task: 272226`。

### 代码事实

| 行为 | 代码位置 | 说明 |
| --- | --- | --- |
| 补录模式不限制任务数 ≤ Commit 数 | `rondo/src/commands/tfs/requirement-tasks.ts:44-47` | `tasks.length > available.length` 只在 OpenSpec/已批准任务路径生效；补录路径（`approvedTasks === null`）只要求至少 1 项 |
| 补录模式允许任务没有 Commit | `requirement-tasks.ts:69-72` | 「缺少独占业务 Commit」门禁同样只在已批准路径生效 |
| 同一个 Commit 不能分配给多个任务 | `requirement-tasks.ts:80` | `used` 集合直接拒绝重复分配 |
| 关联前再次校验 Commit 归属 | `rondo/src/commands/tfs/record.ts:211-213` | 已归属其他 Task 即失败 |
| 设计明确允许「Commit 可缺省，已有则全局独占」 | `02-multica-delivery-lifecycle-design.md:243` | 「1–5 项、0.5–4 小时/项为建议而非门禁」 |

### 根因

1. **粒度来源不同。** 任务是 Agent 按交付物/工作包拆的（护理文书统计、病案统计、文档、工具手册）；提交是研发侧的一次推送。4 个文件的改动被合成 1 个 commit，天然形成 4:1。
2. **任务先于提交创建。** Human 的指令是「先提交推送，再创建任务」，但 TFS Record Agent 15:46 就启动、15:52 建完任务，Mika 15:54 才推送。建任务时没有 Commit 可关联，补录模式又允许空关联。
3. **独占规则收口。** 即便后来有了 1 个 Commit，rondo 只允许它归属 1 个 Task，所以另外 3 个任务注定没有关联。
4. **预期未对齐。** Human 的预期是「每个任务都有关联提交」；系统当前的设计是「任务可以没有提交，提交只能属于一个任务」。两者不是同一个模型。

> 补充：TFS 本身允许一个 Commit 关联多个工作项。这里的「全局独占」是 rondo 的归属校验策略（`rondo/src/tfs/api/commit-facts.ts:98`），不是 TFS 限制；Agent 在评论里把它表述为 TFS 限制并不准确。

## 三、修复建议

| 优先级 | 动作 | 落点 | 预期 |
| --- | --- | --- | --- |
| P0 | `record --inspect` 返回 TFS 已认证身份（`System.AuthorizedAs`/`CreatedBy`）与解析后的 `uniqueName + displayName`，供 Agent 作为「已核验候选」而非猜测 | `record.ts` inspect 返回体 | 人员身份有可核验来源 |
| P0 | Agent 硬性规则：无 Human 指定身份时，**先问 Human**；禁止由 Multica 用户名/邮箱拼 TFS 账号（`WINNING\lilei` 就是反例） | `agents/tfs-record-agent/instructions.md` | 消除同类猜测 |
| P0 | 写入前对 `assigned_to` 做只读身份解析，回显 `uniqueName/displayName`；显示名重复或与 Human 指定不符时拒绝 | `record.ts:54-56` 前后 | 提前暴露同显示名账号 |
| P1 | 补录模式增加显式开关：存在 Commit 且 `tasks > commits` 时，要求 `allow_unlinked_tasks` 或逐任务说明；否则拒绝 | `requirement-tasks.ts:44-47` | 强制对齐任务/提交粒度 |
| P1 | 明确「一个 Commit 关联多个补录任务」是否允许；若允许，在补录路径放开独占，交付/回写路径保持不变 | `commit-facts.ts`、`record.ts:211-213` | 满足「每个任务都有关联提交」 |
| P2 | 修复 `tfs_update_workitem` 加关系时的 `Cannot use 'in' operator to search for 'System.Tags' in undefined` | `tfs-mcp` 工具 | 避免绕道 rondo 时再遇到工具缺陷 |

## 四、局限

- TFS Record Agent 的关键会话 `b4216852-b652-4808-b588-e2432217e230` 运行在远端 Linux runtime，本地没有 transcript，无法逐字还原它的推理；本文对该决定的归因基于 **登记计划、公开评论、TFS 修订记录** 三方证据。
- 本地可回放的 Mika 会话（`96adcd01`）覆盖了纠正过程，但没有覆盖最初的补录决策。
- 本文只做分析，未修改 rondo 代码、未改动 TFS 工作项。
