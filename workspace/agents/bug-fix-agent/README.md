# Bug Fix Agent 配置资产

Bug Fix Agent 独立于 Delivery Squad，面向来源 `tfs.type=Bug` 的缺陷修复，不经过 Analysis Agent → OpenSpec → Engineer 的常规需求研发路径。

## 资产与绑定

- [description.md](description.md)：Agent 展示文案。
- [instructions.md](instructions.md)：职责、授权边界、验证与交付要求。
- [engineering](../../workspace-skills/engineering/SKILL.md)：研发闭环方法与领域 references（Bug 无 OpenSpec，只取方法部分）。
- [diagnosing-bugs](../../workspace-skills/diagnosing-bugs/SKILL.md)：根因不明、证据冲突或复杂故障时按需使用。
- [delivery](../../workspace-skills/delivery/SKILL.md)：Bug 交付节（`rondo bug deliver`）与收口路径。
- [contracts](../../workspace-skills/contracts/SKILL.md)：Bug 交付契约与仓库写隔离（按需取读）。

Agent 与 Skill 绑定只由 [provisioning.json](../../workspace-skills/_shared/provisioning.json) 维护；**不注册为 Delivery Squad Member**。

## 部署边界

合并源文件不代表已启用线上流程。只有完整 Rondo 版本部署、Workspace Agent/Skill 发布回读、Repository 就绪且真实 E2E PASS 后才允许生产 Bug Issue 自动进入该 Agent。发布入口：`rondo workspace provision` / `rondo workspace sync`，发布后回读对象。
