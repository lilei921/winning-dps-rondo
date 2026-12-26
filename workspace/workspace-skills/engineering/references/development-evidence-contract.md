# Development Evidence 契约（engineering）

> Owner：本文件是 `evidence.json` 字段契约的唯一权威定义（One Rule, One Owner）。
> `rondo dev check-completion` 消费本契约的机器可判定子集；Engineer 在 Run 内产出符合本契约的 Evidence。

## evidence.json 结构

```json
{
  "change_ref": "tfs-999002-fill-project-context",
  "task_refs": ["1.1", "1.2", "1.3"],
  "local_validation": {
    "result": "PASS",
    "summary": "yaml.safe_load 解析通过；openspec validate --all exit 0",
    "evidence_refs": ["openspec/changes/<change>/validation/…"]
  },
  "code_review": {
    "result": "PASS",
    "findings": [
      { "id": "F-1", "axis": "engineering-standards", "severity": "minor",
        "area": "src/foo.ts:42", "evidence_ref": "…", "suggestion": "…",
        "summary": "…", "resolved": true, "resolution": "…" }
    ]
  },
  "commits": [
    { "repo_path": "<root_repo 绝对路径，运行时解析值>", "branch": "<根仓收敛分支，默认 master>", "sha": "4aaf0e9…" }
  ],
  "contract_files": {
    "algorithm": "sha256",
    "files": {
      "proposal.md": "e3b0c442…",
      "tasks.md": "2c26b46b…",
      "specs/<capability>/spec.md": "fcde2b2e…"
    }
  },
  "pr_preparation": {
    "required": false,
    "reason_if_not_required": "OpenSpec 根仓产物不建独立 PR"
  },
  "blockers": []
}
```

骨架生成入口为 `rondo dev evidence-init`（参数见 `engineering/SKILL.md` 与 `--help`）：现算 `contract_files` 并预填已检出仓的 `commits[]`；`local_validation` / `code_review` / `pr_preparation` / `blockers` 由 Engineer 按事实填写，不预填 PASS。默认不覆盖，`--force` 才覆盖，`--dry-run` 仅预览。`dev finish` 的仓登记与调用顺序见 `engineering/SKILL.md`。`rondo dev validate` 的诊断记录/日志可加入 `local_validation.evidence_refs`，Engineer 仍按事实填写 result/summary；`dev warmup` 记录不得替代检查记录或作为 `local_validation.result=PASS` 依据。

## 字段规则

| 字段 | 规则 |
|---|---|
| `change_ref` | 必须与派发的 change_ref 一致（脚本核对） |
| `task_refs` | 必须覆盖本次 assigned task_refs 全集（脚本核对覆盖） |
| `local_validation.result` | `PASS` / `FAIL`；FAIL 时整体 Completion 不得报 PASS |
| `local_validation.summary` | 必填；具体命令与退出码写进 summary 或 evidence_refs 指向的文件 |
| 逐 Task 验证 | 复用 `local_validation.summary` / `evidence_refs` 与已有测试记录、Candidate 引用，提供每个 assigned Task 的实际验证依据；本轮不强制增加 `verification[]` Schema |
| `code_review.result` | `PASS` / `FAIL`；Review `NEEDS_FIX` 落 `FAIL`，Review `UNKNOWN` 停止 finish，不转成 Evidence 结果；仅 `PASS` 可通过 Completion Check |
| `code_review.findings[]` | `resolved: true` 表示已解决，`resolution` 记录解决说明，`resolution_evidence_ref` 指向复核证据。未解决的 Blocking Finding（`blocking` 缺省按阻断性处理）必须 FAIL；显式 `blocking: false` 的未解决 Finding 仅在提供非空 `risk_note` 或 `risk_ref` 时可保留。原有 Finding 定位/证据/建议信息供人工复核；CLI 不判语义正确性 |
| `commits[]` | 至少一条；`sha` 须为 7–40 位十六进制；`branch` 必填 |
| `commits[].repo_path` | 当前根仓或业务仓**实际检出的绝对路径**。目录布局以 `contracts/references/repo-write-isolation-contract.md` 为准：根仓与业务仓在 Run workdir 下平铺，业务仓不得写成根仓下的嵌套路径。`--verify-commits` 与 `commit_task_links` 启用时必填；跨 Run 消费按仓 basename（= repo-context `repo_path`）判身份，不要求绝对路径相等 |
| `commits[]` 与任务关联 | Commit ↔ TFS 工作项的关联事实**不复制**进 evidence（Reference-not-Replication）：规范位置是 Commit Message 的 `Refs:` 尾注行，核验脚本现场从 git 提取。业务仓 commit 必须有 `Refs:` 行；仅根仓本身的 commit 豁免，根仓下其他目录不豁免。需求/Bug 统一引用 `#<tfs.id>`，不核验 task_ref 覆盖；legacy 在途交付沿用 `#<任务ID>` 口径，由 check-completion 判定。下游如何归并 commits、创建子任务和建立 Artifact Link 见 `delivery/references/tfs-writeback-contract.md`，本节不复制其算法 |
| `pr_preparation.required` | 显式 `true` / `false`，不允许省略 |
| `contract_files` | 契约文件哈希绑定：`algorithm` 固定 `sha256`；`files` 键为 Change 目录内相对路径（posix 分隔），覆盖 `proposal.md`、`tasks.md`、`design.md`（有则）、`specs/**/*.md`（递归）。取值命令：`rondo dev contract-hash --openspec-root <根仓> --change-ref <change_ref>`（输出即本字段内容，归档目录同样可解析）。归一化：哈希前 CRLF/CR→LF，`tasks.md` 的 `- [x]/[X]` 归一为 `- [ ]`——**勾选进度变化不改哈希**，不需重算；契约正文变化后必须针对当前契约重新验证并生成新 Evidence，不能仅给历史 Evidence 重算哈希。Engineer Completion Check 先核对 `contract_files`（缺失 → UNKNOWN，哈希不匹配 → FAIL）；Delivery Completion Gate 再按当前候选仓库/Commit 与 active Task Set 选择有效 Evidence 并复核契约；被当前有效 Evidence 完整替代的历史记录保留但不再阻断（不自动补勾） |
| `pr_preparation`（required=true） | `title` / `description_ref` 两者必填（不声明 `work_item_ref`：PR 关联走 Issue metadata `tfs.id` 链路，evidence 重复声明无消费方） |
| `pr_preparation`（required=false） | `reason_if_not_required` 必填（如根仓产物无独立 PR） |
| `blockers[]` | 非空即 FAIL；有 blocker 时应停止并回流，而不是提交带 blocker 的完成声明 |
| 契约外字段 | 检查器（`check-completion` 等）只读取本表声明的字段，**契约外字段原样忽略、不拒绝**（前向兼容；历史 evidence 含之不影响判定与下游消费）；新增字段须先修订本契约再配套实现，不得由 Run 自由发挥——逐 Task 验证等注记性细节写 `evidence_refs` 指向的验证文档 |

## 与 Issue 的关系

- evidence.json 是**工程侧结构化事实**；Issue 评论中回流其摘要与指针（路径），不全文双写（Reference-not-Replication）；
- 证据文件的存放位置跟随当前 Change（`openspec/changes/<change>/` 下）或代码仓验证目录，Issue 上只放引用。

## 落位与交付侧约束

- 参与下游 tfs-writeback commit 关联的 Evidence 须以 `evidence*.json` 落在 Change 目录顶层（含归档位置）；多 Run 可分别落多个文件。具体扫描、归并与 `evidence_missed` 语义见 `delivery/references/tfs-writeback-contract.md`。
- 纯根仓免 PR 交付中，Evidence 不进入交付分支候选，避免“候选包含自引用 Evidence”；实际落点、勾选后 tasks.md 和完整操作序列见 `contracts/references/finalize-facts-contract.md`「免 PR 收口路由」，本节不镜像。

## Finalize 的当前证据覆盖

- 必须有当前 Change 的 active dispatch 和覆盖其全部 task_refs 的有效 Evidence；空集合不能得到 PASS。
- 有 `pr_prep` 时逐仓核对 `repo_key` 对应路径与 `candidate_commit`，相同 SHA 出现在其他仓不算匹配；每个候选都必须有当前有效证据。
- 所选 Evidence 的 `contract_files` 必须对应当前 Change 契约；有效当前记录覆盖后，旧哈希、旧候选的历史记录原样保留。只有历史记录而没有当前覆盖时仍阻断。
- 新 commit 使旧候选失效时，旧 Evidence 仅作历史，**禁止把其 `commits[].sha` 改成新 HEAD 冒充已验**；按恢复投影重验受影响范围并生成新 HEAD 的 Evidence 后重跑 PR Prep / Completion Gate。
- 没有 `pr_prep` 的 legacy 交付仍须满足 active Task Set 和当前契约哈希，不通过空候选绕过检查。

## Evidence 五问与记录纪律

每项 Required Verification 必须可回答：

1. 依据哪个 `task_ref`、Requirement / Scenario 或 Corrective Expected / Regression Scope？
2. 对哪个 Repository Candidate / Contract / Environment 执行？
3. 实际采用什么命令、测试、运行记录或其他可复核方法？
4. 结果 PASS / FAIL / UNKNOWN 的证据位置和失败限制是什么？
5. 如果复用既有 Evidence，为什么它对当前 Candidate 与 Contract 仍有效？

- 存在无法执行的 required check 时，**不得隐式视为 PASS**：按已批准 Contract 判 BLOCKED / UNKNOWN 并升级；
- 记录检查名称、实际命令、退出码、关键输出位置、Candidate Commit、适用范围与失败说明；
- 命令随仓演进失效时，更新对应领域 local-validation 表。
