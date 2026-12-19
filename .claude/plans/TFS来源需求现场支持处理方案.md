# TFS 来源需求现场支持处理方案

> 待实施 · 2026-12-19 · 基线 [dev @ 24bf2fb](https://github.com/lilei921/winning-dps-rondo/commit/24bf2fb9569d51f664b0ed7009fa6eb1e79111c5)
>
> 本文记录设计建议。下文的现场支持收口参数、触发方式和校验条件尚未上线。

## 1. 目标和范围

TFS 已存在的需求中，业务分类为「支持单」的工作项优先通过现有系统能力、配置、数据核查、操作指导或运维手段解决。确认问题解决后，在原需求下登记现场支持任务和工时。确需修改代码时，沿用正常 Requirement 研发流程。

全程保留同一 TFS 需求和 Multica Issue。支持单描述业务分类，实际交付成果决定收口方式。即使父需求仍是支持单，研发交付也必须保留适用的 OpenSpec、Human Approval、PR 和 Commit 要求。

保持现有 Agent、Skill、CLI 子命令和 Multica 状态集合。独立 Issue 的 TFS 补录、普通需求的无增量分析和直接 Bug 修复保持原有行为。

## 2. 当前缺口

- [TFS Query](../../rondo/src/tfs/api/query.ts) 已返回完整 fields。[同步逻辑](../../rondo/src/commands/tfs/reconcile-workitem.ts) 尚未投影需求业务分类。现有 WIQL 已覆盖支持单。
- [Wayfinder](../../agents/wayfinder-agent/instructions.md) 准入要求定位工程仓库，纯环境问题可能仅需系统和运行环境信息。
- [Workitem Analyst](../../agents/workitem-analyst/instructions.md) 已支持无工程增量的分析和建议。普通 Comment 无法单独证明现场已恢复，也不会触发任务和工时回写。
- [Finalize](../../rondo/src/commands/delivery/finalize.ts) 和 [Writeback](../../rondo/src/commands/tfs/writeback.ts) 仅支持 Direct Bug 和 Change-level Requirement。现有 PR 完成事件无法触发无代码交付。
- [TFS Record](../../rondo/src/commands/tfs/record.ts) 已支持独立 Issue 的现场支持补录。复用其任务校验、创建恢复、专业及工时回读能力。TFS 来源已有父项，不调用 `workitem record`，不创建父需求，不改写来源。

## 3. 从现场问题到交付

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
    I --> J[现场支持任务和工时]
    D -->|确需工程变更| K[OpenSpec → Human Review → Engineer → PR 合并]
    K --> L[PR Status Sync 发起研发收口]
    L --> M[研发任务、工时及真实 Commit]
    J --> N[TFS 父需求已解决、子任务已关闭]
    M --> N
    N --> O[确认回写、发布摘要、Issue done]
```

运维优先不要求先尝试已知无效或风险不可接受的操作。已有充分证据表明必须改代码时，直接转入工程分析。恢复既定行为使用 corrective-change，改变预期行为使用 intentional-change。沿用原需求身份，不转为独立 Bug。

只有处理建议、尚未实施或验证时，在当前 Issue 说明待办和验证方法，保留已知结果，由现场人员或授权工具反馈。正常沟通沿用 `in_progress`，确有阻断时沿用 `blocked`。通过原生 Comment、Thread 和 @mention 继续工作，无须驻留轮询。

## 4. 职责划分

| 角色 | 本场景职责 |
| --- | --- |
| TFS Sync Agent | 沿用现有 WIQL 和 `workitem sync-issue`。由 CLI 同步业务分类。 |
| Wayfinder | 核实业务范围、处理能力及所需线索。纯现场问题可依据相关系统或运行环境准入。需要源码时按需定位仓库。保留需求到 Delivery Squad 的路由。 |
| Delivery Lead | 将现有功能问题交给 Workitem Analyst，协调授权实施和结果反馈。依据实际验证结果判断能否收口，确认解决后使用 `workitem-finalize`。 |
| Workitem Analyst | 结合预期与实际行为、运行日志、数据、配置及必要源码定位原因，说明证据、处理方案、风险和验证方法。依据反馈继续分析，存在工程增量时完成研发准备。 |
| 现场人员或授权执行者 | 在授权范围内实施方案，反馈实际处理内容和验证结果。只读调查能力不包含生产变更权限。 |
| PR Status Sync Agent | 继续处理 PR 驱动的收口。现场支持交付无需等待 PR 扫描。 |
| Rondo CLI | 校验来源、结果引用和交付事实，执行任务及工时写入、回读、收口与恢复。 |

复用 `codebase-explorer`、`bug-analysis`、`requirement-analysis` 等既有方法。扩展 [workitem-finalize](../../skills/workitem-finalize/SKILL.md) 并在 [provisioning](../../workspace-config/provisioning.json) 为 Delivery Lead 绑定该 Skill。Skill 说明任务规划、命令用法和异常恢复，技术判断归专业成员。

## 5. 来源与交付事实

| 字段 | 含义与维护方式 |
| --- | --- |
| `source`、`tfs.id`、`tfs.type` | 继续使用 `tfs`、原父需求 ID 和 `需求`。 |
| `tfs.requirement_type` | 唯一拟新增的 Metadata Key。由同步命令读取 `Microsoft.VSTS.CMMI.RequirementType`，在 Issue 正文同步展示。来源分类变更或清空后不得沿用旧分类。 |
| `finalize.pending` | 复用收口恢复入口，保存本次现场支持准备事实和结果 Comment 引用。无需构造 PR 事件。 |
| `delivery.tfs_task_plan` | 固定支持任务、工时及必要结果引用，支持跨 Run 恢复。 |
| `delivery.tfs_written` | 子任务、工时、父项状态和交付评论确认后置位。 |
| `delivery.summary_comment_id` | 引用最终交付摘要。 |

分析、方案、执行过程与验证依据保留在原 Issue 的 Comment / Thread，Metadata 只存恢复所需的最小事实。避免重复存储长文本，不增加独立的支持状态、方案对象或全局交付模式字段。

## 6. 现场支持收口契约

以下是拟议调用示例。首个命令的 `--support-comment-id` 为新增参数建议，指向当前 Issue 中记录实际处理与验证结果的 Comment。

```bash
rondo workitem finalize --issue <KEY> --phase prepare --support-comment-id <comment-id>
rondo workitem writeback --issue <KEY> --inspect
rondo workitem writeback --issue <KEY> --task-plan <plan.json>
rondo workitem finalize --issue <KEY> --phase complete
```

### Prepare

Delivery Lead 根据实际反馈判断问题是否解决。CLI 核实结果引用属于当前 Issue，回读 TFS 父项确认其身份、工作项类型和支持单分类。引用存在本身不能证明问题解决，不使用关键词自动判定。

仅在现场问题已解决且无需工程变更时登记支持收口。已有生效的工程契约、研发成果、PR 或冲突的收口事实时停止，保留已确认事实。缺少 PR 或 Commit 不能作为进入支持路径的依据。现场支持不需要根仓、OpenSpec 归档或工程审批。

### Writeback

Inspect 返回任务规划所需事实。已保存计划时直接执行 `rondo workitem writeback --issue <KEY>` 恢复，不重新规划。首次回写前固定任务计划。示例按一次实际处理成果归并为一项任务。

```json
{
  "tasks": [
    {
      "summary": "排查并恢复现场调度任务",
      "description": "核查运行日志，定位调度配置错误。现场调整配置后重新执行，确认任务成功且目标数据已更新。",
      "estimate_hours": 2
    }
  ]
}
```

- 复用 [requirement-tasks.ts](../../rondo/src/commands/tfs/requirement-tasks.ts) 的任务校验与稳定身份。CLI 仅在确认现场支持收口后使用 `commitPolicy = "none"`。任务至少一项，说明真实工作成果，无须 OpenSpec 任务编号，不接受业务 Commit。
- 在原父项下创建任务，统一写入 `Microsoft.VSTS.Common.Discipline = 环境搭建/现场支持`。新建和恢复时均核实父子关联、任务专业、工时及无计划外 Commit。沿用既有交付标签处理，标签不参与交付分类。
- 按真实工作和复杂度估算，建议 1–5 项、每项 0.5–4 小时，不强制拆分。实际投入有明确依据时提供 `completed_hours`，否则按估算回填，并在摘要区分两种口径。不得用 Run Duration 代替工作量。
- 创建时 `OriginalEstimate = RemainingWork = estimate_hours`。关闭时保留原估算，`CompletedWork = completed_hours ?? estimate_hours`，`RemainingWork = 0`，子任务状态为「已关闭」。
- 父需求推进到「已解决」。交付评论说明实际原因、处理措施及验证结果，保留可追溯引用，不生成 PR 已合并或 OpenSpec 已归档的描述。

### Complete 与恢复

回读并确认 TFS 外部事实，发布或复用当前 Issue 的交付摘要，最后设置 `done` 并清理 `finalize.pending`。仅凭 Metadata 标记不得完成 Issue。

创建响应未知时，先按原父项和稳定任务身份核实，未确认前禁止重复创建。部分任务成功、父项写回失败或 Issue 更新失败时，复用原计划和已确认结果续跑。已完成仅残留 pending 时，按对应交付事实核实并清理，不重放外部写入。PR 扫描不得把无 PR 的现场支持恢复记录误判为研发交付。

## 7. 实施范围与验收

实施时同步更新 Wayfinder、Workitem Analyst、Delivery Lead 的 Instructions、收口 Skill 和绑定。CLI 主要涉及 `reconcile-workitem.ts`、`requirement-mode.ts`、`finalize.ts`、`writeback.ts` 和 `requirement-tasks.ts`。按需提取补录中已有的共用逻辑，核实 PR 扫描对残留 pending 的兼容性。生效规则归入现有 01、02、03、06、07 文档和 CLI 帮助。

| 验收场景 | 预期结果 |
| --- | --- |
| 首次同步及分类变更 | 保留需求身份，准确反映支持单分类，旧值不误导收口。 |
| 纯环境问题，无明确源码仓库 | 其他准入条件满足时可进入分析。 |
| 已给出方案但未验证，或验证未通过 | 不创建完成任务，不关闭父项或 Issue。反馈后可继续分析。 |
| 运维处理后确认解决 | 无根仓、OpenSpec、PR 和 Commit 也可收口。任务专业、工时、父子状态和摘要均正确。 |
| 支持单需要改代码 | 原 Issue 进入正常研发流程，研发任务关联真实 Commit。 |
| 普通需求、错误结果引用或已有冲突工程事实 | 拒绝现场支持收口，禁止借此免除研发校验。 |
| 任务创建超时、父项回写失败、Complete 中断 | 恢复后无重复任务、工时或评论，不回滚已确认成果。 |
| 回归测试 | 独立 Issue 补录、普通 Requirement 和直接 Bug 的已有行为保持不变。 |
