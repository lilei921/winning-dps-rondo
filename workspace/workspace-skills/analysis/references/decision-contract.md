# Issue Admission Decision Contract

定义 Issue 准入判断语义、有效 Decision 读取规则及 `/note` Comment 数据契约。不规定特定 Agent、Issue 来源或交付阶段的 Status / Assignment / Run 操作。

## 准入依据

依据当前 Issue、适用准入规则、授权信息和可信 Evidence 按需判断；适用规则不明时不得自行推定符合准入条件：

| 维度 | 需要判断的事实 |
| --- | --- |
| Business Scope | Issue 是否属于适用的业务或处理范围 |
| Repository Discovery | 是否存在可信的候选 Repository / Capability 及必要工程边界 |
| Repository Accessibility | 所需工程资源是否可访问或能够获得授权 |
| Processing Capability | 当前可用的专业能力、工具及工程条件是否能够承接该事项 |
| Admission Boundary | 是否存在明确的准入限制或需要 Human 决定的事项 |

以上仅为判断维度，不要求填写五套独立 Metadata；证据足以形成结论即停止。

## 准入事实边界

准入评估只读当前 Issue、TFS 描述、metadata、评论与已有可核验事实（可选事实包见 `contracts/references/analysis-intake-facts-contract.md`）；不得为形成 Decision 启动 checkout、源码检索或 OpenSpec 准备。证据不足以得出结论时落 `needs_human` 或保留为 `unknowns`，不得猜测补齐。`/note` 评论文本模板见 [Handoff Comment Templates](handoff-comment-templates.md)；阶段入口和交接操作由 `analysis/SKILL.md` 与对应 Handoff 契约维护。

## Decision 语义

按以下顺序形成唯一结论：

1. `unsupported`：已有可引用的业务范围、授权、能力或准入限制等硬性排除证据，且一般信息澄清不能解除。
2. `eligible`：充分可信证据证明符合当前适用准入条件，且不存在已证实的硬性阻断。
3. `needs_human`：关键准入条件存在可澄清或需 Human 决定的缺口；说明具体问题及重新评估条件。

未定位最终修改文件、未查清根因、暂未找到 Repository、工具故障、权限待开通、仓库数量或任务复杂度，均不能单独证明 `unsupported`。不影响准入的深层专业问题可保留为未知项，无须在准入阶段解决。

## Decision Comment 契约

在当前 Issue 以 `/note` 记录：

- `decision`、简要 `rationale`、关键事实、必要的 `evidence_refs` 和 `unknowns`；
- 相关的 `candidate_repositories`（如涉及 Repository，`repo_id` 为身份、`repo_path` 为定位）；
- Issue 关联的来源身份和版本（如存在，保留可核实的原始字段与值，不要求固定来源类型；TFS 来源必须保留 `tfs.id`、`tfs.changed_at`，供当前交付链读取）；
- `needs_human` 的待确认事项与恢复条件，或 `unsupported` 的硬性排除依据；
- 重新评估替代已有 Decision 时的 `supersedes`（原 Decision Comment 引用），以及存在明确 Human 补充 Comment 时的 `resume_ref`。

Evidence 应能定位到 Issue、Repository / Ref / Commit / File / Symbol、Router / Spec 或其他可信来源；区分已证实事实、假设与未知项，不复制长源码或原始日志。

**有效 Decision**：同时检查顶层 Comment 和回复线程，结合已有 Decision 引用、适用来源版本、`supersedes` / `resume_ref` 及实际 Comment 关系判定；不得以最新顶层 Comment 直接替代有效性判断。
