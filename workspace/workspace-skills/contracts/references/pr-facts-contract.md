# PR Facts 契约（metadata）

Delivery Issue 上与 PR 物化相关的两个 metadata key（均为 string 类型存储的 JSON）：

## `pr_prep`（Engineer 写入，最小输入契约的投影）

JSON 数组，每个 required Repository Change 一项：

```json
[
  {
    "repo_key": "dataintegration",
    "source_branch": "feat/256462",
    "target_branch": "main",
    "candidate_commit": "e018cfb75...",
    "title": "PR 标题（语义内容只有 Engineer 可改）",
    "description_ref": "file:D:/.../pr-description.md"
  }
]
```

| 字段 | 必需 | 说明 |
|---|---|---|
| `repo_key` | 是 | 须在 `config/repo-registry.json` 的 registry 中；值等于 repo-context 的 `repo_id`，本地路径另取该条目的 `repo_path`。**例外（免 PR 收口路由）**：规格根仓直付登记为 `root@<source_branch>`（`rondo dev pr-prep --repo root` 写入），根仓不在 registry；多 Engineer 根仓交付各占一键互不覆盖 |
| `source_branch` | 是 | 特性分支（`feat/<tfs-id>`；根仓直付为 `agent/<slug>/<taskId>`，须等于 `root@` 键后缀） |
| `target_branch` | 否 | 缺省取 registry 的 `default_target_branch`；根仓直付取 registry 顶层 `root_target_branch`（缺省 `master`，mergeToBranch 收敛目标） |
| `candidate_commit` | 是 | 物化校验锚点：TFS 侧分支 HEAD 必须等于它，不等 → UNKNOWN；根仓直付由 finalize 收敛时做同一陈旧头校验（登记后又有新推送 → UNKNOWN 交 Lead） |
| `supersedes` | 否 | `dev pr-prep` 同仓直系替换旧候选时保留的上一候选 40 位 SHA（仅算历史标记；幂等重跑保留）。同仓替换须同 `source_branch` 且旧候选是新候选祖先，否则 FAIL 不写；旧候选与旧 Evidence 原样保留，不解除新候选阻断 |
| `title` | 是 | 脚本原样透传，不改写 |
| `description_ref` | 否 | `file:<绝对路径>`；缺省用 title 作描述；其他形式 FAIL |

**根仓直付（`root@` 条目）的处理**：`rondo pr materialize` 跳过 `root@` 条目不建 TFS PR；全部由 `root@` 条目构成时 `current_pr` 写 `[]` 并照常转 `in_review`。登记候选只含交付物；Evidence 与 tasks.md 勾选由 Engineer 直推根仓收敛分支，不随交付分支、不留未提交。陈旧头校验、Evidence 落点、根仓收敛、归档、`delivery.root_merges` / `delivery.master_merge`、混合交付 UNKNOWN 和源分支清理的完整收口规则见 `contracts/references/finalize-facts-contract.md`「免 PR 收口路由」。

## `current_pr`（`rondo pr materialize` 写回）

JSON 数组，逐仓登记：

```json
[
  { "repo_key": "dataintegration", "pr_id": 3334, "pr_url": "http://...", "source_branch": "feat/256462", "target_branch": "main" }
]
```

规则：

1. `current_pr` 是 Platform Sync 与 finalize 的输入事实，也是 PR 送审输入。materialize 对数字 `tfs.id` + 业务 PR 先检查 `--config` 同目录 `sync-config.json`，缺失时在创建 PR、写 `current_pr`、转 `in_review` 前 UNKNOWN；空 `tfs.id` 原生 Issue 与纯 `root@` 免 PR 路由豁免。物化后内置 `rondo tfs pr-request`（bot：打 `multica:pr_review` + 回派 `tfs.assignee` + TFS【bot 待审】评论；个人工作区 skipped），实际送审 failed/unknown 不阻断已物化事实的 PASS，但显性记录在 `steps.tfs_pr_request`；`bug deliver` 非 verbose 也投影为 `steps.materialize.data.steps.tfs_pr_request`，不得宣称无残留；
2. 外部已建 PR 而 `current_pr` 缺失时，materialize 复用登记恢复（不重建）；
3. `current_pr` 指向的 PR 在外部查无 active → UNKNOWN，交 Delivery Lead 判断（可能已合并/废弃）；
4. PR 重新物化（abandoned 后 rematerialize 新 PR）→ 送审查重闸按 PR 编号集合判定，编号变化即重新送审（新【bot 待审】评论，旧评论留史）。
