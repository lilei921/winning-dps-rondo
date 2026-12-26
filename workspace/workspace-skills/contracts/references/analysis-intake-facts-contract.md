# Analysis Intake Facts 契约

本文件由 contracts 维护，是准入事实包 `analysis.intake_facts`、其新鲜度与 Change 命名的唯一权威。事实包只用于跨 Run 复用已核验事实，不替代 Analysis Gate、Evidence 校验或人工审批；阶段入口与工具纪律由 `analysis/SKILL.md` 维护。

## 落账与读取

- bot 共享工作区准入通过 `rondo analysis triage --facts <file>` 可选落账为 `analysis-intake/v1` 规范化 JSON：仅在无需深度探索、已有可核验事实时传入；省略则不写 metadata，不得为凑事实包扩展探索。triage 负责字段/预算/来源校验与幂等写入。
- 独立补写或运维使用 `rondo analysis intake --issue <id> --workspace-id <id> --facts <file> [--dry-run]`；`tfs.id` 与 Issue metadata 不一致，或 Issue 已处终态/审核态时拒绝写入。
- `analysis preflight` 与不带 `--facts` 的 `analysis intake` 共用只读核验语义（exit 0），输出 `usable` / `fallback_required` / `first_intake` / `reasons`。默认正式分析直接消费 preflight 结果；独立 intake 用于单独回读、恢复或运维。
- `analysis.intake_facts` 不参与 Analysis Gate 的 `metadata_digest`；写入仍受 metadata 总预算约束（默认安全线 7168B）。

## 字段（`analysis-intake/v1`）

必填：`schema`、`tfs_id`、`source_revision`、`suggested_goal`、`candidates`（非空）。可选：`tfs_changed_at`、`body_excerpt`、`body_blank_template`、`open_questions`（非空字符串数组）。未知字段一律拒绝。

每个候选：
- `repo_id`：匹配根仓 `docs/config/repo-context.yaml` 的仓库身份；`repo_path` 必须是其 basename。
- `commit`：40 位小写 hex Git commit，即事实采样时已查 commit。
- `scope`：`in_gap`（存在实际代码缺口）/ `no_gap`（无缺口）/ `unknown`。
- `evidence`（非空）：`{path, note, lines?}`；`path` 为仓库相对 POSIX 路径，禁止绝对路径与 `..`；`note` 为非空事实说明；`lines` 为可选 `[start, end]` 正整数行区间。

`source_revision` 取来源当前版本标识（TFS 主线取 `tfs.changed_at`；可另带 `tfs_changed_at`）。

## 读取结果与新鲜度（fail-closed）

- `first_intake=true`：metadata 无 facts，属于首次准入/未落账的正常状态；同时 `usable=false`、`fallback_required=true`，正式分析正常探索，不视为异常。
- `first_intake=false`：facts 已存在；合法且通过全部新鲜度核验时 `usable=true`，否则 `usable=false`、`fallback_required=true` 并列出 reasons。
- `usable=true` 要求：`tfs.id` 与来源版本未漂移；候选 `repo_id`/`repo_path` 与 repo-context 一致；本地检出存在该 commit 且是当前 HEAD 祖先；每条 evidence 路径在该 commit 存在且 `commit..HEAD` 未改动。
- 任一条件不满足即回退完整探索，不得静默采用陈旧事实。`usable=true` 时复用候选 scope/evidence，只增量核验 commit、文件变化和关键新证据，不重复全仓扫描；任何回退都不放宽 Analysis Gate 证据要求。
- `fallback_required` 仅由正式分析轮消费；准入轮不做完整探索，事实缺口走 `needs_human` 或 `unknowns`，不得猜测。

## Change 命名（AN-3）

规则为 `<module>-<change-kind>-<tfs-id>`，module 归一为小写字母/数字/连字符 slug；用 `rondo analysis template --module <module> --tfs-id <id> [--change-kind corrective|intentional]` 获取确定性建议名。

命名只负责确定性记录，不替代目标判定。范围目标选择顺序见 `contracts/references/analysis-open-decisions-contract.md`；无法唯一确定目标时保留 `open_decisions`，不得猜测或扩大到无缺口文件。
