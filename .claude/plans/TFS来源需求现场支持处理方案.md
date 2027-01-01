# TFS 来源需求现场支持处理方案

> 待实施 · 2026-12-19 · 基线 [dev @ 24bf2fb](https://github.com/lilei921/winning-dps-rondo/commit/24bf2fb9569d51f664b0ed7009fa6eb1e79111c5)
>
> 本文记录设计建议。下文的现场支持收口参数、触发方式和校验条件尚未上线。

## 1. 目标和范围

TFS 已存在的需求中，业务分类为「支持单」的工作项优先通过现有系统能力、配置、数据核查、操作指导或运维手段解决。确认问题解决后，在原需求下登记现场支持任务和工时。确需修改代码时，沿用正常 Requirement 研发流程。

全程保留同一 TFS 需求和 Multica Issue。支持单描述业务分类，实际交付成果决定收口方式。即使父需求仍是支持单，研发交付也必须保留适用的 OpenSpec、Human Approval、PR 和 Commit 要求。

现场支持由 Delivery Lead 一次调用 `rondo workitem finalize --support-plan <plan.json>`。不新增 Agent、Skill、Skill 绑定、CLI 子命令、Multica 状态或顶层 Metadata Key。独立 Issue 补录、普通需求无增量分析和直接 Bug 修复保持原有行为。

## 2. 来源同步与准入

[TFS Query](../../rondo/src/tfs/api/query.ts) 已返回完整 fields。保留现有 WIQL 和 `workitem sync-issue`，由[同步逻辑](../../rondo/src/commands/tfs/reconcile-workitem.ts) 在 Issue 正文的来源区展示 `Microsoft.VSTS.CMMI.RequirementType`。保留 `source=tfs`、原 `tfs.id` 和 `tfs.type=需求`。

- 正文供 Agent 理解场景。分类变更或清空时更新展示。存量需求即使 `tfs.body_at` 未变化，也应在来源区缺少该行时补齐一次。空值显示为「未设置」，避免重复刷新。不改变原有状态、负责人或重新触发准入。
- 收口时从 TFS 父项读取当前分类，不解析正文决定能否免除 Commit，也不另存分类到 Metadata。
- [Wayfinder](../../agents/wayfinder-agent/instructions.md) 核实业务范围和处理能力。纯现场支持问题可依据系统或运行环境线索准入，需要源码时再定位仓库。沿用需求到 Delivery Squad 的路由。

## 3. 分析、验证与交接

```mermaid
flowchart TD
    A[TFS 支持单] --> B[TFS Sync → Wayfinder → Delivery Squad]
    B --> C[Workitem Analyst 排查问题并评估现有能力]
    C --> D{依据当前证据判断}
    D -->|缺少关键信息| E[说明缺口并等待补充]
    E -->|收到反馈| C
    D -->|有可行运维方案| F[授权执行者实施并验证]
    F -->|待验证| G[保留方案并等待现场反馈]
    G -->|收到反馈| H{问题是否解决}
    F -->|已有结果| H
    H -->|未解决| C
    H -->|已解决| I[Delivery Lead 发起现场支持收口]
    I --> J[一次调用 finalize 登记支持任务和工时]
    D -->|确需工程变更| K[OpenSpec → Human Review → Engineer → PR 合并]
    K --> L[PR Status Sync 发起研发收口]
    L --> M[研发任务、工时及真实 Commit]
    J --> N[TFS 父需求已解决、子任务已关闭]
    M --> N
    N --> O[确认回写、发布摘要、Issue done]
```

运维优先不要求先尝试已知无效或风险不可接受的操作。已有充分证据表明必须改代码时，直接转入工程分析。恢复既定行为使用 corrective-change，改变预期行为使用 intentional-change。沿用原需求身份，不转为独立 Bug。

[Workitem Analyst](../../agents/workitem-analyst/instructions.md) 结合现场预期、实际行为、运行日志、配置、数据和必要源码定位原因，给出可执行的处理措施、风险和验证方法。按需复用 `codebase-explorer`、`bug-analysis` 和 `requirement-analysis`。由现场人员或具备授权的执行者实施并反馈，只读调查权限不包含生产变更权限。

| 当前结果 | 下一步 |
| --- | --- |
| 缺少证据、仅给出方案或尚未验证 | Analyst 在当前 Issue 普通 Comment 中说明缺口、处理建议和验证方法。保持 `in_progress`，确有阻断时使用 `blocked`。不登记收口事实、不创建任务。 |
| 反馈未解决或问题复现 | 交回 Analyst 继续分析。需修改代码时转入正常研发。 |
| 现场人员已验证解决 | 在原 Issue 记录处理及验证结果，使用原生 @mention 通知 Delivery Lead。 |
| Analyst 已取得可信解决证据 | 引用实际验证结果，需 Lead 继续处理时通过 @mention 交接。普通无增量分析不要求额外交接。 |
| Lead 已收到有效反馈 | 直接判断能否收口，无须重复 @mention、额外 Human Approval 或轮询。 |

[Delivery Lead](../../agents/delivery-lead/instructions.md) 结合当前反馈判断问题是否已解决、是否仍需工程变更。若更新的反馈推翻原结论，暂停收口并协调后续处理。确认解决后，根据实际工作成果归纳任务及工时，直接调用 CLI 并读取回执。专业分析、授权实施与确定性写入分别由对应角色承担。

## 4. 现场支持单次收口

### 4.1 调用与输入

以下为拟议接口。默认从 Runtime Context 获取当前 Issue，允许显式传入 `--issue <KEY>`。现场支持首次调用无须指定阶段或根仓，也无须单独执行 Prepare、Inspect 和 Writeback。

```bash
rondo workitem finalize --support-plan <plan.json>
```

```json
{
  "comment_id": "<当前 Issue 中的解决结果评论 ID>",
  "tasks": [
    {
      "summary": "排查并恢复现场调度任务",
      "description": "核查运行日志，定位调度配置错误。现场调整配置后重新执行，确认任务成功且目标数据已更新。",
      "estimate_hours": 2,
      "completed_hours": 1.5
    }
  ]
}
```

`comment_id` 引用实际处理和验证结果。每项任务提供简明总结、真实工作及成果说明、正数估算工时。仅有实际投入依据时提供非负的 `completed_hours`。业务分类、任务专业和 Commit 策略由 CLI 确定，不接受调用方指定免检策略。

### 4.2 写入前校验

由 [Rondo CLI](../../rondo/src/commands/delivery/finalize.ts) 统一校验。任何必要事实不明时先核实，不触发 TFS 写入。

1. 核实当前原始 Issue 的 TFS 来源、父项身份和工作项类型。回读同一父需求，确认 `Microsoft.VSTS.CMMI.RequirementType = 支持单`。
2. 核实结果评论属于当前 Issue 且正文有效。是否已解决由 Lead 结合证据判断，CLI 不靠关键字或评论存在性推断。
3. 排除冲突的工程契约、批准、研发发布和 PR 准备或登记事实，覆盖 `analysis.source`、`analysis.human_approval`、`dev.publication` 和 `pr`。不得将 [isRequirementChangeDelivery](../../rondo/src/commands/delivery/requirement-mode.ts) 返回 false 当作支持收口资格。发现其他收口事实时，仅允许恢复已核实的同一支持计划。
4. 校验任务计划、父子关系和已有任务身份。首次外部写入前才固定计划和恢复标记并回读确认。恢复时重新核对当前来源和冲突事实，不能仅凭历史标记继续写入。

### 4.3 任务、工时和完成条件

- 复用 [TFS Record](../../rondo/src/commands/tfs/record.ts) 的支持分类、工时及未知创建恢复能力，不调用 `workitem record`、不新建父项、不改写来源。复用 [任务计划校验和稳定身份](../../rondo/src/commands/tfs/requirement-tasks.ts)，仅通过支持校验后使用 `commitPolicy = "none"`。任务至少一项，无 OpenSpec 任务编号，不接受业务 Commit。
- 在原父项下创建任务，写入 `Microsoft.VSTS.Common.Discipline = 环境搭建/现场支持`。保留父项、Issue 与任务序号构成的稳定身份。写入和恢复使用一致的现场支持描述，避免 `changeRef = null` 误生成或要求 `Multica Record` 补录标识。保留已有标签规则，标签不参与交付判断。
- 按工作内容及复杂度估算，建议 1–5 项、每项 0.5–4 小时，不人为拆分，不以 Run Duration 代替工作量。创建时 `OriginalEstimate = RemainingWork = estimate_hours`。关闭时保留原估算，`CompletedWork = completed_hours ?? estimate_hours`、`RemainingWork = 0`。按相同口径回读专业、工时、父子关系、任务「已关闭」状态及无计划外 Commit。
- 父需求推进到「已解决」。[交付评论](../../rondo/src/commands/tfs/delivery-comment.ts) 以 Issue ID、TFS ID 和已固定的结果评论 ID 识别本次支持交付，复用历史回读和去重。根据已确认的任务描述说明原因、处理措施及验证结果，不依赖 PR 或 OpenSpec。
- [回写](../../rondo/src/commands/tfs/writeback.ts) 确认子任务、父项状态及交付评论后登记写回结果。核实外部事实，发布或复用 [Issue 摘要](../../rondo/src/commands/delivery/summary.ts)，列明任务和实际或估算工时，最后设置 `done`，回读确认后清理临时恢复标记。

## 5. 跨 Run 恢复与转研发

### 5.1 事实归属

完整排查过程保留在原 Issue 的 Comment / Thread。下表只列复用的收口字段。

| 现有 Metadata Key | 现场支持用途 |
| --- | --- |
| `delivery.tfs_task_plan` | 将输入 `comment_id` 归一为 `support_comment_id`，与任务及工时共同固定，供跨 Run 恢复。 |
| `finalize.pending` | 仅保存 `prepared_kind = support`，创建结果待确认时附任务序号 `pending_create`。不重复存储结果引用和任务内容。 |
| `delivery.tfs_written` | 表示 TFS 回写已确认，不替代外部事实。 |
| `delivery.summary_comment_id` | 指向最终摘要，恢复时仍可按正文识别已有摘要。 |

### 5.2 恢复规则

同一计划重复提交时复用已确认结果。跨 Run 已固定支持计划时，Lead 可直接执行以下拟议恢复用法，无须旧工作区的 JSON 文件。

```bash
rondo workitem finalize --phase complete --issue <KEY>
```

仅对已确认的现场支持计划续做未完成的步骤。Bug 和研发交付的 Complete 仍遵守现有前置条件。

| 中断或冲突 | 处理 |
| --- | --- |
| 仅保存计划，尚未登记 pending | 核实与当前事实一致后补齐恢复标记。禁止以孤立的 pending 推断任务计划。 |
| 写入前发现计划错误或需转研发 | 仅在确认未产生外部写入且无未确认请求时，允许更正计划或清除本次支持准备事实，避免阻断研发批准和开工。 |
| 子任务创建响应未知 | 创建前记录待确认序号，成功回读或明确拒绝后解除。响应未知时按稳定身份核实，未确认前禁止重复 POST。 |
| 已有部分写入、出现工程事实或现场反馈反转 | 保留已确认事实和原计划，停止冲突操作，由 Lead 协调核对，不自动切换或重复记工。 |
| 父项评论、工时或 Issue 更新中断 | 按固定计划核实实际进度，仅补缺失步骤。已完成且仅残留 pending 时，核实本次支持交付后清理，不重放写入。 |

现场支持恢复不依赖 [PR 巡检](../../rondo/src/commands/pr/reconcile-status.ts)。巡检遇到可确认的纯支持恢复标记时不误报缺少 PR，不掩盖真实 PR 冲突。已完成支持单的恢复无需 `analysis.source`。

### 5.3 转研发后的工时

一旦确认必须修改代码，沿用原需求和 Issue，按实际变更性质准备 OpenSpec、提交 Human Review、获批后研发，PR 合并后由 PR Status Sync Agent 沿用研发收口。相关排查、分析、修复及验证投入合并纳入研发任务估算，不同时创建无 Commit 的支持任务。若现有研发任务的工时区间或可用 Commit 数无法表达真实投入，报告差异，不虚构 Commit、不压低工时。

## 6. 实施与验收

实施时调整 Wayfinder、Workitem Analyst 和 Delivery Lead 的 Instructions，以及同步正文、收口入口、任务与评论回写、恢复校验及对应测试。只提取已有共用函数。保持 `workitem-finalize` Skill、PR Status Sync Agent Instructions 和 `provisioning.json` 原有绑定与职责。按实际变更更新 CLI 帮助和相关设计文档。

| 验收场景 | 预期结果 |
| --- | --- |
| 首次同步、旧正文补齐、分类变更或清空 | 正文正确且重复同步不重写，不新增分类 Key。正文仍为支持单但 TFS 已变更时阻止支持收口。 |
| 纯环境问题且无明确工程仓库 | 业务范围及处理能力明确时可进入分析。 |
| 仅有建议、等待验证或反馈未解决 | 不创建任务、不写收口标记，可继续分析或转研发。 |
| 现场确认或 Analyst 已取得可信证据 | Lead 能收到必要交接，并一次调用完成支持收口，无须重复审批。 |
| 实际 1.5 小时、估算 2 小时，或仅有估算 | 分别回读 1.5 和 2 小时，摘要标明口径，专业、父子状态及评论正确。 |
| 已提交审核尚无 PR、已有批准、研发发布或 PR 准备事实 | 均不能经支持路径免除研发校验。普通需求、独立 Issue 和跨 Issue 评论也不能进入该路径。 |
| 计划固定中断、创建超时、父项评论回执丢失、Issue 更新失败 | 可跨 Run 恢复，不重复创建、记工或发表评论。无写入时能安全转研发，有冲突时保留事实。 |
| 支持单转研发及既有流程回归 | 研发任务关联真实 Commit，不重复记支持工时。独立 Issue 补录、普通 Requirement 和直接 Bug 收口不受影响。 |
