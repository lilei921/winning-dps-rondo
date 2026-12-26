# Multica 自动化开发平台设计方案

> 版本：v1.2 ｜ 日期：2026-11-16 ｜ 状态：已评审（v1.2：资源模型硬切换落地修订——§0 决议② 标记已落地、§3.1 按 0.9.0 实测改写、§3.2 枢纽豁免删除、§10 双态预案关闭）

## 0. 评审决议（2026-11-13）

与 `tools/rondo` 当前实现逐项对照后，四项架构分歧裁决如下：

1. **规格评审载体**：采用代码现状——根仓直推 + Issue 状态机（`analysis_review`）+ `analysis.source` 固定 commit 指针 + `rondo analysis read` 只读回源；不开根仓 PR（§4.1 已按此改写）；
2. **资源模型**：**已落地（2026-11-16，迁移 Phase 0–3 收官）**——`github_repo` + 每任务平台 worktree 成为唯一模型，`local_directory` 枢纽仓模式退役：为共享目录而生的并发保护（patch-lock、RootLock、同仓串行派发、hub 对账）全部删除，为评审完整性而生的机制（gate digest、analysis.source 固定 commit 指针、白名单提交降级为提交卫生 lint）保留；冲突暴露点统一在 PR 合并（写隔离契约 2026-11-16 冻结版）；§3.2 的枢纽豁免随之删除；
3. **分支命名**：采用代码现状——开发分支 `feat/<tfs工作项号>`、change 目录 `<slug>-<tfsId>`（§3.1/§4.1/§5.1/§8 已按此改写；服务端分支推送权限白名单按 `feat/*` 配置）；
4. **状态回写**：采用代码现状——轮询 reconcile（PR Status Sync Autopilot）替代 webhook；issue↔PR 关联用 ArtifactLink + `Refs: #<tfs-id>` 尾注；TFS 工作项状态由 `rondo tfs writeback` 主动回写（§5.3 已按此改写）；
5. **白晚班调度与 issue wakeup 暂缓**：§6 整节推迟，当前仅保留轮询型 Autopilot + Squad 按需编排（§1.2/§2/§6/§9 已按此改写）。

## 1. 背景与目标

### 1.1 现状流程

需求从 TFS 拉取后进入 Backlog 看板，随后进入待办队列，由分析 Agent 判断需求是否适合自动化；可行则由 Leader 指定 work item 进入需求分析；分析结果回馈 Leader，由 Leader 指定前端或后端工程师开发；最终 PR 自动合并。

### 1.2 目标

- **自动化闭环**：TFS 需求 → 自动化分析 → Leader 确认 → 前后端并行开发 → PR 自动合并，全流程状态可回溯；
- **人机分工**：语义判断（选仓、可行性、影响面）由 Agent 完成并回馈人工，确定性执行（编码、测试、提 PR）由 Agent 全自动完成，Leader 只做关键决策点的人工路由；
- **资源可控**：代码、凭证不出内网；算力按 Agent + Runtime 绑定分配（白晚班分工暂缓，见 §6）；
- **规范兼容**：PR 链接、评审、合并动作符合 TFS 现有规范，TFS 保持需求与评审的唯一事实源。

## 2. 总体架构

```
TFS（需求/工作项/PR 评审 唯一事实源）
  │  拉取需求
  ▼
Backlog 看板（编排层：状态机、Leader 审批、自动化触发）
  │  创建 issue / 触发 autopilot
  ▼
Multica（开发执行引擎）
  ├── 分析阶段 ── 本地 Runtime（白天在线）
  │     └── 分析 Agent → 读业务仓 → 写 OpenSpec 到规格根仓 → PR（根仓）
  └── 开发阶段 ── 服务器 Runtime（7×24）
        ├── 开发 Agent（前端）→ 前端仓 → PR（业务仓）
        └── 开发 Agent（后端）→ 后端仓 → PR（业务仓）
  │
  └─ 小队编排：Squad（队长）负责成员间派活与协调
```

设计原则：

1. **TFS 保持唯一事实源**：需求、工作项状态、PR 评审合并都在 TFS 完成；Multica 只承担"开发执行"一段；
2. **两级路由**：issue 归项目（精确，人/API 决定）→ 项目内选仓库（语义，Agent 读注入清单自行判断）；
3. **三层权限边界**：资源清单（能力门禁）→ Agent 指令（行为约定）→ 分支保护 + PR 评审（服务端强制）。

## 3. 项目与资源设计

### 3.1 Multica 侧的机制前提

- 任务派发时，daemon 把项目资源清单注入 Agent 运行时文件（`CLAUDE.md`/`AGENTS.md` 的 Repositories 段），并落盘到 `.multica/project/resources.json`；项目描述原样进入任务简报的 `## Project Context` 段落；
- 项目挂了至少一条 `github_repo` 资源后，Agent 只能看到本项目挂载的仓库（工作区级仓库隐藏），避免全仓猜测；
- 只有资源白名单内的仓库 URL 才能 `multica repo checkout`，即"清单外仓库不可见、不可达"；
- 一次任务执行 = 一个独立 Run 工作目录 + 每检出一个平台 worktree（0.9.0 实测）：平台分支为 `agent/<slug>/<taskId-short>`（重跑幂等由 taskId 保证）；需语义锚定 TFS 号时由 Agent 在检出上自建 `feat/<tfs-id>`；登记资源只注入清单（`CLAUDE.md`/`AGENTS.md` Repositories 段 + `.multica/project/resources.json`），**不自动检出**，任务内经 `multica repo checkout <url> --ref <ref>` 显式检出（白名单校验）；检出平铺落 `<runDir>/workdir/<repo-basename>/`（规格根仓与业务仓同层，不嵌套）；同一任务检出多个仓库则生成多个 worktree，底层共享对象库。

### 3.2 项目划分

| 项目 | 挂载资源 | 用途 |
|---|---|---|
| **需求分析项目** | 各业务仓（order-api、order-web 等，只读约定）+ 规格根仓 `openspec-root`（唯一写入地） | SDD 分析，产出 OpenSpec change |
| **前端开发项目** | 前端仓（单仓）± 规格根仓（只读） | 前端编码 |
| **后端开发项目** | 后端仓（单仓）± 规格根仓（只读） | 后端编码 |

要点：

- **分析项目的仓库覆盖面宁大勿小**：漏挂的仓 Agent 完全看不见，会得出"只影响前端"之类的错误结论且无人察觉；收敛靠描述里的职责说明，不靠少挂资源；
- **开发单仓项目让选仓零成本**：开发 Agent 的 checkout 目标天然唯一；
- **禁止用 `local_directory` 挂任何参与并发的仓**：同一目录同时只允许一个任务，第二个任务进入 `waiting_local_directory` 排队，会卡死并发；`github_repo`（worktree 模式）才支持同仓并行。

### 3.3 仓库命名与路由规则

- 仓库命名自解释：`order-api`、`order-web` 这种语义命名，Agent 看 URL 即可与需求关键词匹配；
- 项目描述写明路由规则，示例（分析项目）：

> 本项目包含 order-api（后端，Java）、order-web（前端，React）。需求提到接口/数据库/服务时分析 order-api；提到页面/组件/样式时分析 order-web；前后端联调类需求两个仓都要分析。业务仓仅供阅读，严禁修改提交；OpenSpec change 一律写入 openspec-root。

## 4. 需求分析阶段（SDD / OpenSpec）

### 4.1 产出物载体：规格根仓

OpenSpec change 不落业务仓，统一落在规格根仓 `openspec-root`：

- change 目录约定：`openspec/changes/<短横线slug>-<tfs工作项号>/`，如 `fix-msg-flow-name-unique-263397/`；change_ref 与 TFS 工作项号双键锚定，保证全链路可追溯；
- 目录内容按 SDD 规范：proposal.md、design.md、tasks.md、specs/ 下的 delta；
- 分析 Agent 检出业务仓仅作阅读，规格统一写根仓；根仓提交走白名单路径（仅 `openspec/changes/<change_ref>/`），防止夹带其他在飞交付的未提交内容；
- 完成后运行 `openspec validate --strict`，并经 Analysis Gate 确定性检查通过才允许提交。

评审载体（评审决议 ①）：**不开根仓 PR**。分析完成直推根仓集成分支，随即将 `{repo_url, branch, commit, change_ref}` 固定指针写入 Issue `analysis.source` 并置 `analysis_review` 状态；评审者用 `rondo analysis read` 按固定 commit 经 TFS REST 只读回源工件，批准/驳回体现为 Issue 状态流转。commit 指针 + 双重 sha256 摘要保证"审的就是批的"，工件漂移可被确定性检出。

### 4.2 分析产出格式（issue 评论回馈 Leader）

```
[分析结论]
可行性：可自动化 / 需人工 / 不可行（原因）
涉及仓库：order-api（接口变更）、order-web（页面适配）
影响面：xxx 模块、xxx 表、xxx 接口
工作量预估：S / M / L
建议拆分：api 子任务 + web 子任务
openspec：MUL-128-add-order-cancel（根仓 PR 链接）
```

### 4.3 运行时要求

Agent 运行环境预装 OpenSpec CLI（或 `npx` 方式），校验步骤写进指令。

## 5. 开发阶段

### 5.1 分支模型

- 一条任务的每次执行 = 一个 worktree = 一条 `feat/<tfs工作项号>` 分支，基于资源 `ref`（默认 main 或仓库登记的目标分支）；
- 跨仓需求（如前后端联调）：每个仓各一条分支、各一个 PR，最终多个 PR 关联同一个 issue；没有统一的跨仓 PR，review/合并需注意依赖顺序（先 api 后 web），靠指令约定与 PR 互相引用；
- 分支保护：服务端将 main 设为保护分支，禁止直接 push，强制 PR + CI；Agent 只持有 `feat/*` 分支推送权限。

### 5.2 开发 Agent 执行流程（指令层规范）

1. 读取任务简报中的仓库清单与路由规则，检出业务仓；
2. 编码、本地构建与测试（DoD：测试/lint/构建全过才允许 push）；
3. `git add` / `commit` / push 分支；
4. 创建 PR：标题带 work item 编号（如 `MUL-128 实现下单接口幂等`），正文含变更摘要与验证证据（测试输出）；
5. 异常处理约定：构建/测试失败时把错误写回 issue 评论并置"待人工"，禁止反复自行重试绕过门禁。

### 5.3 PR 与 TFS 的集成

**前提：TFS 侧必须是 Git 仓库（Azure DevOps Server Git repo）。** TFVC 不在支持范围，需先迁移（可用 git-tfs）。

| 环节 | 实现方式 |
|---|---|
| 代码读写 | Multica 原生支持：任何 daemon 可达的 Git URL 均可作为仓库资源（SSH key/凭据配在 daemon 机器上） |
| PR 创建 | 由 rondo 确定性命令链完成：`rondo dev pr-prep`（HEAD 核验 + 描述脚手架 + 落账）→ `rondo pr materialize`（逐仓幂等核对、断连回读认领防重复），底层走 **Azure DevOps Server REST API（PAT）**；链接为 `https://<tfs>/tfs/<collection>/<project>/_git/<repo>/pullrequest/<id>` 的规范格式 |
| 状态回写 | **轮询替代 webhook**（评审决议 ④）：PR Status Sync Autopilot 定期执行 `rondo pr reconcile-status`，逐 Issue 回核 TFS PR 实际状态——全部 completed 触发交付收口，abandoned 置 blocked 并改派 Squad；TFS 侧 work item 状态由 `rondo tfs writeback` 在收口时主动按状态链写至「已解决」，只读回核通过后才允许 Issue done |
| issue↔PR 关联 | 建 PR 时经 ArtifactLink 把 PR 挂上 TFS 工作项；commit 尾注强制 `Refs: #<tfs-id>`（禁用 fix/close/resolve 关键字）；收口时 `workitem link-commits` 把 commit 挂上 TFS 子任务 |

## 6. 算力调度（白晚班模式暂缓）

> 评审后决议：白晚班分工（分析绑本地 Runtime、开发绑服务器 Runtime）与基于 cron / issue wakeup 的时间门控**暂缓实施**。当前调度形态为：

- **TFS Sync / PR Status Sync 两个轮询型 Autopilot**（`run_only`，每 15 分钟）承担需求同步与 PR 状态回写；
- 分析/开发任务由 Delivery Squad 按需编排（Leader 派发），不做时间门控；
- provision 供给不自动添加 trigger（MG-5 安全纪律），调度节奏由人工控制。

待业务量上来后再恢复原设计（白晚班 Runtime 绑定 + 分析/开发 cron Autopilot + issue wakeup 精确触发），届时需配套：provision 支持 per-agent Runtime 绑定、受控 trigger 供给、rondo 封装 wakeup 命令。

## 7. 小队编排（Squad）

### 7.1 机制

Squad = 队长 + 成员花名册，只是派活编排层，不合并运行时、不提高并发：issue 分给 Squad → 唤醒队长（队长 Runtime 领走运行）→ 队长读简报、@ 成员 → 被 @ 成员入队新运行，由其自己的 Runtime 认领；成员进度更新自动唤醒队长，队长记录 evaluation 并决定下一步。

### 7.2 使用策略

- **范围明确的任务直接指派给单 Agent**（绕过 Squad，省一层协调）；
- Squad 留给"创建任务时无法确定负责人"的临时需求与跨阶段协调；
- 轮询型 Autopilot（TFS Sync / PR Status Sync）不经 Squad，由各自 Agent 独立执行。

### 7.3 风险与兜底

- 旧版本存在"成员完成后队长未被自动唤醒"的问题（v0.3.35 之前修复了一批唤醒缺陷），务必升级至较新版本；
- 队长指令中写兜底："被唤醒时发现成员已交付且无需再派活，则把父任务推到 in_review 并停止"，即使唤醒机制偶发失效，状态也停在可人工接续的位置。

## 8. Agent 指令清单（通用要求）

各 Agent 的 instructions 至少包含：

1. **完成定义（DoD）**：测试、lint、构建全过才允许 push；
2. **PR 规范**：标题带 work item 编号；正文含变更说明 + 验证证据；
3. **分支纪律**：只在 `feat/<tfs工作项号>` 分支工作，不直接动 main；
4. **仓库路由规则**：什么类型的任务选哪个仓（分析项目必写）；
5. **读写边界**：分析项目"业务仓只读、规格写根仓"；开发项目按单仓写入；
6. **跨仓依赖**：前后端都改时先 api 后 web，PR 互相引用；
7. **异常处理**：失败回写 issue 评论并置"待人工"，不静默重试；
8. **凭据使用**：TFS PAT 只走环境变量，禁止命令行参数；PR 创建/查询一律经 `rondo pr` 命令链，不手工拼 REST 调用。

## 9. 落地步骤

1. **环境准备**：服务器部署 daemon 并注册 Runtime；本地机器部署 daemon；确认 OpenSpec CLI、git 凭据、TFS PAT 到位；
2. **TFS 侧**：确认代码仓为 Git 类型；main 分支保护；准备只读/可推分支两类 service account（分析项目用只读凭据，把"只读"从指令约定升级为服务端强制）；
3. **Multica 配置**：建 3 个项目（分析、前端开发、后端开发）并挂资源；建 3+ 个 Agent（分析、开发×2、队长）并绑定对应 Runtime；按第 3–5 节写项目描述与指令；
4. **编排层对接**：TFS 需求 → Backlog → Multica issue 的同步；分析结论回传 Leader 的展示；批准动作 → issue 状态变更；TFS PR 合并后由轮询 reconcile 回写 Multica 状态；
5. **调度上线**：供给 TFS Sync / PR Status Sync 两个轮询型 Autopilot（分析/开发 cron Autopilot 随 §6 一并暂缓）；
6. **灰度验证**：选 2–3 条真实需求端到端跑通（分析 → 规格 PR → 开发 → TFS PR → 合并回写），校准指令与触发频率；
7. **运营监控**：每日查看 Autopilot run history 与 issue 评论中的异常标记；每周校准 `max_concurrent_tasks` 与 daemon 并发槽位。

## 10. 关键风险与对策

| 风险 | 对策 |
|---|---|
| 分析项目漏挂业务仓 → 错误影响面结论 | 覆盖面宁大勿小；change 评审时人工核对涉及仓 |
| Agent 违规写业务仓（指令靠自觉） | 只读凭据做服务端强制 + main 分支保护 + PR 评审兜底 |
| TFVC 仓库无法接入 | 先用 git-tfs 迁移到 Git |
| 开发失败无人发现 | 失败必回写评论并标记；每日 Autopilot run history 巡检 |
| 队长唤醒机制缺陷导致流程停摆 | 升级版本 + 指令兜底（推到 in_review 停住） |
| 跨仓 PR 依赖顺序错乱 | 指令强制先 api 后 web + PR 互相引用 |
| ~~资源模型迁移期双态并存~~（2026-11-16 关闭：硬切换落地，无双态） | 已关闭；残余平台风险转单列：daemon 缓存路径 MAX_PATH 阈值（官方修复 #10702 未发版，短 workspaces 根绕行实测覆盖全部用例）；Run workdir 无即时回收转 Phase 5 磁盘观察 |
