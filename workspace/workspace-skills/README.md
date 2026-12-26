# Multica Workspace Skill 源文件

本目录维护 Multica Workspace 使用的 Skill 方法、支持文件与共享配置。角色配置见 [Agent 索引](../agents/README.md)，协作指令见 [Squad 索引](../squads/README.md)。

2026-12-16 轮次优化重构后，Skill 由 17 个合并为 7 个（均为 [provisioning.json](_shared/provisioning.json) 的 `managed_skills` 成员），跨角色契约收编进独立 `contracts` 包。以下清单描述仓内配置，不代表远端发布或验收状态。

## 纳入管理清单的 Skill

| Skill | 用途 |
| --- | --- |
| [analysis](analysis/SKILL.md) | Issue 准入评估、需求 / Bug 分析与 OpenSpec 研发准备；按阶段使用 `rondo analysis triage` / `preflight` / `run`。 |
| [engineering](engineering/SKILL.md) | Engineer 共用研发闭环：`rondo dev start` / `rondo dev finish`，方法在 `methods/`，后端 / 前端领域细则在 `references/`。 |
| [delivery](delivery/SKILL.md) | 交付派发、PR 物化与对账、收口（`rondo delivery finalize --phase all`）及独立 Bug 交付（`rondo bug deliver`）。 |
| [platform-sync](platform-sync/SKILL.md) | 平台同步单周期 `rondo platform cycle`（TFS→Issue、准入、送批、放行、PR 对账/收口、人区镜像）与晚间 `tfs tag-batch` 补标。 |
| [contracts](contracts/SKILL.md) | 本包登记的跨角色冻结契约 Owner：分析来源 / 结论 / 待定 / 审批范围、派发事实、收口事实、PR 事实、仓库写隔离、Bug 交付。其他位置只保留按名指针。 |
| [codebase-explorer](codebase-explorer/SKILL.md) | 按权威 Repository Mapping 与 CodeGraph 等工程方法定位功能、跨仓依赖及可追溯 Evidence。 |
| [diagnosing-bugs](diagnosing-bugs/SKILL.md) | 根因不明、证据冲突或复杂故障的有界诊断方法（Bug Fix Agent 按需使用）。 |

## 配置与绑定来源

| 文件 / 目录 | 职责 |
| --- | --- |
| [_shared/provisioning.json](_shared/provisioning.json) | 受管理 Skill、Agent 属性及绑定、Squad 成员、Project 与 Autopilot 定义的来源。 |
| [_shared/repo-registry.base.json](_shared/repo-registry.base.json) | 仓库交付配置的渲染底稿，渲染进 analysis / engineering / delivery / platform-sync。仓库元数据仍来自根仓 [repo-context.yaml](../../docs/config/repo-context.yaml)。 |
| [_shared/sync-config.base.json](_shared/sync-config.base.json) | TFS 同步配置的渲染底稿，渲染进 delivery / platform-sync（兄弟文件解析依赖它）。 |
| [_shared/workspaces/](_shared/workspaces) | Workspace overlay，保存工作区及平台对象 ID 映射，由 provision 生成维护。 |

`contracts` 不进 sync 渲染清单：纯静态文本、无模板变量，按普通 Skill 上传；消费方以 `contracts/references/<file>` 按名指针取读（lazy，不预加载）。

Agent 级环境变量（`agents[].env` 段，可选）：键在仓内（值只写 `"shared"` / `secret:<名>` 引用，**永不含明文值**），值在供给机仓外 `~/.multica/secrets/agent-env.json`（`shared` 段放非密共享值、`secrets` 段放 PAT 等密值）。**同一引用按工作区分键**：解析时先查 `名@<工作区slug>` 再回落裸名（如 `tfs_pat@multica-pro-bot` 喂 AI003、`tfs_pat@multica-pro-auto` 喂个人 PAT），manifest 保持全局唯一。provision 收敛时未声明键以 `****` 保留、声明过又删掉的键收敛删除；报告只出键名。**env 收敛还需目标工作区 overlay 加 `"agent_env": true` 才生效**——只给"store 里已登记该工作区专属 PAT"的工作区开。供给机体检：`rondo doctor --require agent_env`。详见 [docs/plans/agent级环境变量供给方案.md](../../docs/plans/agent级环境变量供给方案.md)。

Agent ↔ Skill 绑定以 manifest 的 `agents[].skills` 为准，不在 README 中重复定义。渲染后的运行配置由 `rondo workspace sync` 按目标 Workspace 生成。

**仓内配置变更的发布边界：** 变更先在隔离测试 Workspace 执行 `provision --dry-run`，再分步 Provision / Sync、回读新 Skill 文件与绑定并验证 E2E；**不要在生产 Workspace 自动全量 Provision 或未经验证切换**。`workspace sync` 发布前强制校验：references 引用完整性（缺页阻断）+ `contracts` 指针可解析与 Agent 绑定完整性。

## Skill 目录约定

- `SKILL.md`：状态入口、调用命令、异常出口（≤60 行）；`contracts/SKILL.md` 是薄索引（≤30 行）。
- `references/`：按需读取的事实字段、领域标准与契约指针。
- `methods/`：Skill 内部复用的工程方法；当前由 `engineering` 提供。
- `scripts/`：随 Skill 提供的可执行辅助工具；当前由 `engineering/scripts/ui-verify/` 提供 UI 验证入口，确定性平台流程仍以 `rondo` 命令为入口。
- `config/`：运行配置，按渲染与同步机制生成；不因源目录中没有生成文件而另建一份配置。

`contracts/SKILL.md` 登记的契约以 `contracts/references/` 为唯一正文；Analysis 场景契约由 `analysis/references/` 各文件持有。其他位置不得复制契约全文，只保留可解析指针。根级编号设计文档仅作语义背景；历史资料不作为执行依赖。

## 维护与同步入口

| 变更 / 目的 | 操作入口 |
| --- | --- |
| 新增受管理 Skill 或调整 Agent 绑定 | 更新 manifest，执行 `rondo workspace provision --workspace <name>`，再同步 Skill 内容。 |
| 发布 Skill 内容与支持文件 | `rondo workspace sync --workspace <name> [--skill <skill-name>]` |
| 只渲染本地配置 | `rondo workspace sync --workspace <name> --local-only` |
| 检查 Skill 内容漂移 | `rondo workspace sync --workspace <name> --check` |

命令行为以 `rondo` 实现为准。新增或修改资产时，按 [评审清单](../agents/_shared/review-checklist.md) 核对职责、引用和跨资产一致性。
