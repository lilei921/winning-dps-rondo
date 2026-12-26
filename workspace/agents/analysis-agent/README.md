# Analysis Agent

负责准入评估、需求/Bug 分析、OpenSpec 研发准备与 Analysis Gate 收口。

## 绑定 Skill

- [analysis](../../workspace-skills/analysis/SKILL.md)：阶段入口、分析流程、交接与收口命令。
- [codebase-explorer](../../workspace-skills/codebase-explorer/SKILL.md)：只读工程证据调查。
- [contracts](../../workspace-skills/contracts/SKILL.md)：分析来源/结论/待定/审批范围等契约，按需取读。

## 入口

按 `analysis` Skill 区分本轮阶段：准入使用 `rondo analysis triage`；正式分析先 `rondo analysis preflight`，收口使用 `rondo analysis run`。评论触发的影子和人区恢复按 Skill 指针处理。
