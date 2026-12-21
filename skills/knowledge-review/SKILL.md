---
name: knowledge-review
description: >
  审核医院现场 wiki/ 和 wiki/df/cases/ 知识，发现版本未知、待验证、
  截图/SQL 差异与风险，生成待确认清单，再通过 AskUserQuestion 或普通对话
  逐项由人工确认并持久化。支持 scan、review、resume、publish；
  发布必须经过知识负责人逐项确认。
---

# Knowledge Review

若当前会话未自动加载仓库根目录 [AGENTS.md](../../../AGENTS.md)，进入仓库后先读一次并遵循其准入与安全底线；字段定义见 [发布准入规范](../../../projects/knowledge-base/review-policy.md)。**Agent 找问题、举证、提建议；实际知情人员逐项确认与最终发布。** Git PR 仅作协作，不能代替本地审核确认。

## 一、scan：两层扫描建会话

- 必须加 `--content` 同时扫描结构层与内容层（仅结构层会话将被 `publish --scope guidance` 拒绝）；内容层候选是待人判定的差异（改写、合并小节、修复下划线均会命中），缺原文提取稿报 `no-source-text`（补提取稿或仅发 `reference`）。
- 会话落盘至 `projects/knowledge-base/reviews/sessions/review-<时间>.md`（唯一进度记录，**禁手改机器 JSON 块**）：

```bash
python3 tools/knowledge_gate.py inventory
python3 tools/knowledge_review.py scan --scope wiki/df --content
python3 tools/content_check.py [wiki/df/<文档>.md] [--code sql-identifier]
```

- 仍须人工通读原件、截图与已有 Review，语义发现新增问题用 `add` 追加；不因 `draft` 视来源为虚构，同来源共性版本问题先集中取证：

```bash
python3 tools/knowledge_review.py add --session <session>.md --document wiki/df/<文档>.md --question "<问题>" --evidence "<依据>"
```

## 二、review / resume：逐项确认并记录

用 `python3 tools/knowledge_review.py resume --session <session>.md` 恢复未完成项（已完成项不重复问）。

- **每次仅提出 1 个决策项**，附：① 文档、问题与原文/截图依据；② 已核实事实与缺失证据；③ 推荐决策及对正式现场影响；④ 需人工回答的具体内容。
- 人工决定五选一：`confirmed`（依据明确确认）、`corrected`（先改文档再记录）、`reference-only`（仅限 `reference`）、`deferred`（缺证暂缓）、`rejected`（驳回阻断）。
- **仅在实际人员明确确认后**落盘并保存至工作区，有疑问保持 `deferred`：

```bash
python3 tools/knowledge_review.py record --session <session>.md --id K0001 --decision confirmed --by "<确认人>" --note "<结论>" --evidence "<依据>"
```

## 三、publish：按文档最终确认

可按文档分批发布。发布前确认 5 项：

1. 文档相关事项全部为 `confirmed` / `corrected` / `reference-only`（`deferred` / `rejected` 阻断）。
2. `guidance` 不含 `reference-only`，已过内容层对照，明确版本（`universal` 须配 `version_note`）、适用条件与风险（`high` 须 `risk_review_evidence`）。
3. `reference` 允许未知版本但须配 `version_note`。
4. 结论绑定确认时文档 SHA；改文档须重审受影响事项。
5. **再次明确询问用户同意发布指定文档为指定范围**；无明确人工答复即停。

确认后执行（只改 front matter：`status: verified`、`release_scope`、`review_record`、`reviewed_by`、`reviewed_at`），并做发布前后完整性校验：

```bash
python3 tools/knowledge_review.py publish --session <session>.md --document wiki/df/<文档>.md --scope reference --by "<确认人>" --note "<说明>" --version-note "<版本限制>" --confirm "PUBLISH wiki/df/<文档>.md"
python3 tools/qa_index_check.py --affected wiki/df/<文档>.md
python3 tools/check_all.py
```

关联问题索引有缺漏或过期记入待处理交 [knowledge-qa](../knowledge-qa/SKILL.md)；静态检查通过不证明现场已验证。

## 四、结束输出

报告会话路径、已确认项、待处理/阻断项、已明确发布的文档及未执行的现场验证；无明确人工最终答复不得自称已批准或上线。
