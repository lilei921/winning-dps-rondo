# Workitem Analyst

Delivery Squad 的分析角色，负责现有功能需求与纠正性问题的工程分析，判断是否存在工程增量；按需准备 OpenSpec Change 并提交人工审核。专业边界见 [Instructions](instructions.md)，设计背景见 [03 Workitem Analysis](../../03-workitem-analysis-design.md)。

角色资产：[Instructions](instructions.md) · [Description](description.md)。

当前 [Manifest](../../workspace-config/provisioning.json) 绑定：

- [codebase-explorer](../../skills/codebase-explorer/SKILL.md)：工程探索。
- [bug-analysis](../../skills/bug-analysis/SKILL.md)：Corrective 根因分析。
- [requirement-analysis](../../skills/requirement-analysis/SKILL.md)：Intentional 需求分析。
- [spec-preparation](../../skills/spec-preparation/SKILL.md)：OpenSpec 工件准备。
- [analysis-publish](../../skills/analysis-publish/SKILL.md)：分析结果提交与状态确认。
- [native-workspace](../../skills/native-workspace/SKILL.md)：按需准备 Multica 原生工作区。

原 [workitem-analysis](../../archive/skills-2026-11-24/workitem-analysis/SKILL.md) 已退出受管清单，源码已归档供追溯。Workitem Analyst 不承担生产代码实现、TFS 子任务拆分或 Human Approval。
