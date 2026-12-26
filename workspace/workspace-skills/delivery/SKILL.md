---
name: delivery
description: Delivery Lead 的派发、PR 路由与收口，以及独立 Bug 的 PR 交付。按当前状态进入：派发 / PR / 对账 / 收口 / Bug。
---

# delivery

确定性逻辑由 `rondo` 命令执行；本 Skill 只定义状态入口与调用契约，正文在 `contracts` Skill。

## 状态入口

先只读 `rondo delivery next --issue <KEY>`（`--config` 可自动发现；输出 `required_checkouts` / `next_commands`，缺检先按命令补齐），按 `action` 进入唯一契约：

| action | 唯一执行契约 |
|---|---|
| `wait_human` / `noop` | `contracts/references/delivery-wait-contract.md` |
| `resume_analysis` | `contracts/references/analysis-open-decisions-contract.md`「待定恢复续跑」 |
| `dispatch_analysis` | `contracts/references/analysis-dispatch-contract.md` |

`resume_analysis` 摘要：先只读 `pending-answers` 确认 owner 答复，确认才置 in_progress，无答复保持等待状态；完整步骤只在上述契约。
技能/契约只读命令输出的 `skill_root` / `contracts_root`，禁 `find /`、搜 `$HOME`、打包 dist 或其他 workdir / autopilot 配置。字段/参数以 `rondo dev schema --json`、`rondo pr schema --json` 和 `--help` 为准。同一事实只查一次，输出一次完整消费；禁 `head` / `tail` 截断，摘要用 `--compact` / `--summary`。选人、task_refs 与 Human 评论理解归 Lead，命令不解析自然语言。

## 派发（Lead）

1. 核对真实 Human 批准与 Final Verify Decision，按 `contracts/references/finalize-facts-contract.md` 投影 `analysis.human_approval`（含 `comment_ref`，回读）。
2. 已批准分析收敛根仓：`rondo analysis merge-approved --config "<config-path>" --issue <KEY>`（缺批准投影 → FAIL，零副作用）。
3. 派发：`rondo dev materialize --config "<config-path>" --issue <KEY> --change-ref <ref> --task-refs 1.1,1.2 --engineer-id <uuid> --approved-comment-ref <comment> --projection parent`。
4. 以 `rondo dev check-dispatch --config ... --issue <KEY> --task-refs <CSV>` PASS 为完成判据。

派发与 Decision 事实见 `contracts/references/dispatch-facts-contract.md`。审批桥/自动批续跑先按 Finalize 契约核对批准 mode 与 pending，按 `contracts/references/analysis-source-contract.md` 核对来源及镜像评论，再走上述 merge-approved → materialize；pending 不是批准。**Human Decision 路由**（blocked + `pr.abandoned`）：Lead 理解评论得出 NEXT 后执行 `rondo delivery route-decision --config ... --issue <KEY> --comment-id <uuid> --next ANALYSIS|ENGINEERING|RECREATE_PR|CANCEL_DELIVERY [--reason ...] [--affected-task-refs ...]`，按输出 directive 行动（mention / 返工评论 / 重物化）；枚举、快照和恢复见 dispatch 契约。CANCEL 由命令零写入，本 Skill 不执行取消动作。

## PR 物化

入口：`rondo pr materialize --issue <KEY> --config "<skills_root>/delivery/config/repo-registry.json"`。registry 同目录必须有 `sync-config.json`，缺时写入前 UNKNOWN。物化前置、HEAD/PR 身份、`root@` 跳过与原生 Issue 豁免见 `contracts/references/pr-facts-contract.md`。非 verbose 也检查 `steps.tfs_pr_request`；送审 failed/unknown 不阻断已物化事实，但必须如实汇报。

## 对账

入口：`rondo pr reconcile-status --config "<config-path>" --apply`。命令扫描 PR 终态并落实事实：`finalize` / `resume_finalize` 按 `delivery_mode` 分路——`bug` 走 `delivery finalize --phase all`；`requirement` 默认 `delivery handoff`（`--handoff none` 只记录）。`stopped_abandoned` 的 `tfs_escalate` 四态原样转述，不手工重放。人区/缺配置自动 skipped；`--dry-run` 零写入。

## 收口

入口：`rondo delivery finalize --issue <KEY> --config "<config-path>" --phase all`，严格按 Prepare → TFS Writeback → Complete 执行。Prepare 须 `status=prepared`，Writeback 须 `result=PASS`，Complete 须 `status=done` 且 pending 清理。`steps.tfs_release` 为 failed/unknown 时 Complete 已落账、exit 3 返回残留：如实汇报，不宣称无残留、不盲目重试。comment-triggered Run 把平台 `--parent` 传给 `--summary-parent`。收口事实、免 PR 路由与清理告警见 `contracts/references/finalize-facts-contract.md`（清理告警不得置 blocked）；回写见 `delivery/references/tfs-writeback-contract.md`。

## Bug 交付（Bug Fix Agent / 独立 Bug）

Evidence 与候选刷新契约：`contracts/references/bug-delivery-contract.md`。逐仓准备 + 物化：

```bash
rondo bug deliver --config "<skills_root>/delivery/config/repo-registry.json" --issue <KEY> --evidence <bug-evidence.json> [--repos '<json|file>'] [--root-repo]
```

`bug deliver` 固定上述 delivery registry（禁 engineering registry）= 逐仓 `bug prepare-pr` → `pr materialize`（内置送审）。已有 `current_pr` 刷新、`--repos` 与最新 HEAD 证据规则按该契约；省略 `--repos` 时跳过准备并幂等重跑物化。非 verbose 也检查 `steps.materialize.data.steps.tfs_pr_request`，failed/unknown 如实列出。收口由 `pr reconcile-status --apply` 的 `delivery_mode=bug` 走 `finalize --phase all`；PR abandoned 时按 Human 决定执行 `rondo bug resume --next REWORK|RECREATE_PR`。

## Stop Conditions

- `FAIL`（exit 2）：修正前置后重跑，不绕过、不手写 metadata。
- `UNKNOWN`（exit 3）：停止受影响写入，核对事实后恢复，不重放未知副作用。
- handoff 遇 active Run、健康来源不可信或 orphan 时零写防重；`orphan_recovery_required` 先走平台恢复，不重试或改派。
- 其他 Skill 的契约只引用，不复制；不得要求再次读取确认。
