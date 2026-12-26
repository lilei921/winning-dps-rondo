---
name: analysis
description: 准入评估、需求/缺陷分析与 OpenSpec 研发准备，以 Analysis Gate 收口。Analysis Agent 在接手分析类 Issue 时使用；准入、分析、工件准备与完成按状态进入。
---
# analysis
确定性写入由 `rondo` 承担；本 Skill 是阶段路由、执行纪律与异常出口的唯一流程 Owner。契约默认不预读，仅在下文指向的场景按名读取相关段落。
## Inputs
- 当前 Issue 与工作区 Skill 目录；路径以 triage/preflight 输出的 `skill_root`/`contracts_root` 为准，`config/repo-registry.json` 相对本 Skill 目录。registry 路径可省略以自动发现，显式路径先解析为绝对路径。禁 `find /`、搜 `$HOME` 或读其他 Agent 指令/缓存；禁止读取 Rondo 打包 `dist` 反推字段。
- 读取 Issue 正文/TFS 事实时忽略 `【bot 分析｜…】…【bot 分析结束】` 块。
- 字段、模板、路径与参数以 `rondo analysis preflight`、`rondo analysis template`、`rondo analysis schema --section <name>` 和命令 `--help` 为准；`rondo` 是独立可执行 CLI，不写 `$MULTICA_CLI_PATH rondo …` 或 `multica rondo …`。禁止遍历其他 Change 或 schema 模板作为范例，不整份 dump schema/Skill。
- `analysis.open_decisions_pending` 在位或 `conclusion.open_decisions` 非空时先读 `contracts/references/analysis-open-decisions-contract.md`；恢复续跑先只读 `rondo analysis pending-answers --issue <KEY>` 获取答复与路径事实；只读，Issue 非 `in_progress` 亦可读取答复事实，仅写/续跑命令在 `in_progress` 返回。
## 状态入口
**评论触发影子闸（最高优先级）**：先读 Issue metadata；含 `tfs.bot_state`（键存在且非 null，含空串）即为 bot 镜像影子，不调用 triage/preflight/run，不读写仓库，不发 Decision/摘要，不改 Status/Assignee，零写退出（exit 0）。触发评论不得解释为影子的正式派发；任何正式分析命令返回 `noop=true` 都立即结束本轮。静默/求助例外与人区规则见 `analysis/references/shadow-handoff-contract.md`。
**阶段判定**：只看本轮触发/交接事实，不用 `rondo delivery next` 推测。
| 本轮事实 | 阶段 |
|---|---|
| Delivery Lead 正式分析派发，或交接/触发评论明确为正式阶段 | 正式分析轮 |
| 首次接手（无 `analysis.intake_facts` 且无正式派发）、`needs_human` 补充恢复、`blocked` 重入 | 准入轮 |
### 准入轮
只读 Issue metadata/正文/评论，以及 `rondo analysis schema --section triage_schema` 和所用 `/note` 模板；不读整份 repo-registry、不调 `analysis repos`，禁止 checkout、源码检索、OpenSpec、其他 Agent Skill 和 `rondo delivery next`。按 `analysis/references/decision-contract.md` 形成 Decision，按 `analysis/references/handoff-comment-templates.md` 准备 `analysis-triage/v1` JSON，`tfs.id`/`tfs_changed_at` 必须匹配 metadata。
```bash
rondo analysis triage --issue <KEY> --workspace-id <id> \
  --decision-file <decision.json> [--facts <file>] [--registry-config <path>]
```
bot 与个人工作区的统一出口；个人区由 triage 执行 TFS 持有标/人类 owner 守卫，影子仍按最高优先级零写退出。标准路径直接执行一次，`--dry-run` 仅用于调试/失败恢复预演。`--facts` 仅在无需深度探索且已有可核验事实时传入，省略则不写 `analysis.intake_facts`，不得为凑事实包扩展探索。
triage 统一校验、幂等发布 `/note`、单次交接并回读唯一预期 Run：Bug → 唯一 `Bug Fix Agent`；需求 → `runtime.delivery_squad_id`；`needs_human` → 保持 Analysis Agent 并置 blocked；`unsupported` → 校验终态后写入。公共交接/恢复见 `analysis/references/multica-handoff-contract.md`，bot 特有规则见 `analysis/references/bot-handoff-contract.md`。exit 2/3 如实报告，不手工补写或绕过。
### 正式分析轮
需求按需探索、分析、评估方案与澄清；缺陷按需理解、调查和诊断，根因标注 `confirmed` / `probable` / `unknown`。证据充分即停；范围歧义与 `open_decisions` 按 `contracts/references/analysis-open-decisions-contract.md`，不得猜测或扩大到无缺口文件。
```bash
rondo analysis preflight --issue <KEY> --workspace-id <id> --openspec-root <root> \
  [--registry-config <path>] [--change-kind corrective|intentional] [--module <module>] \
  [--tfs-id <id>] [--change-ref <ref>]
```
默认只执行一次 preflight，stdout JSON 在当前结果直接消费：读取其中的 intake 核验、仓库清单、Change 建议/身份、facts/工件模板、schema 摘要、canonical 路径和命令；不重定向落盘后再 Read（仅跨轮保存证据时可落盘并按字段读取）。已知 `change_kind/module/tfs_id/change_ref` 时一次传入，无法判断才按 warning 用 `analysis template` 最多补一次。独立 `rondo analysis intake --issue <KEY> --workspace-id <id>` 仅用于单独回读、恢复或运维诊断。
intake 消费：`usable=true` 只做增量核验；`fallback_required=true` 完整探索；`first_intake=true` 是尚无事实包的正常首次状态，同样按 `fallback_required=true` 探索。字段与新鲜度见 `contracts/references/analysis-intake-facts-contract.md`。
按 preflight 模板/路径准备工件；经 `rondo runtime resolve-root-repo` 定位根仓，`rondo change resolve-identity --openspec-root <root> ...` 解析唯一 Change，只有 `NOT_FOUND` 且授权明确才允许 New。所有 `openspec` 命令在根仓 cwd 执行；Task 写法以 `analysis/references/tasks-md-authoring-contract.md` 为准。模板不替代 Gate/证据核验。
## 收口入口
```bash
rondo analysis run --issue <KEY> --facts openspec/changes/<change_ref>/analysis-handoff.json --workspace-id <id> \
  --openspec-root <root> --registry-config "<config-path>" --change-ref <change_ref> \
  [--summary-parent <触发评论ID>]
```
`analysis run` 依次完成 stage → Gate（`--out openspec/changes/<ref>/logs/analysis-gate-result.json`）→ 回读绑定 → complete（提交推送当前 Change）→ 摘要评论。`--dry-run` 只预览；`--summary <file>` 覆盖模板摘要；comment-triggered Run 必须传 `--summary-parent <触发评论ID>`（平台本轮 `--parent`，与 `--no-summary` 互斥），未传则为顶层评论。分步恢复按 `analysis stage` / `validate` / `complete` 原序执行。
按需契约：结论字段、投影与摘要读 `contracts/references/analysis-conclusion-contract.md`；自动批 `approval_scope` 读 `contracts/references/analysis-approval-scope-contract.md`；固定来源、提交推送与 `root_commit` 读 `contracts/references/analysis-source-contract.md`。
## 执行纪律
- 命令 JSON 一次完整消费，禁 `head`/`tail` 截断（摘要用 `--compact`）；同一 Run 不重复读取同一文件/事实，不以 `analysis read` 或 metadata 回读替代命令结果。
- 每轮并批 3–5 条独立只读，避免 `rg`→`sed`→`rg` 串行；用 `rg -n -m 20 --max-columns 200`、`wc -l`+`sed -n`、`head -n 40` 定向读取，单次输出 ≤80 行/≤4KB，禁整文件 cat/整目录 ls -R。
- 同线索连续 2 轮无新证据即停，候选收敛后不再扫描无关文件，缺口走 `open_decisions`/blocked。写前探索目标 ≤18–20 轮；准入 ≤15 轮（硬上限 25）、正式分析 ≤35 轮，同轮并行只读计 1 轮。到限整理事实并明确出口；预算是提示而非 Gate，不因此降低证据要求。
- 仓库身份清单仅正式分析按需用 `rondo analysis repos --config <path>` 紧凑读取；checkout 用 `multica repo checkout <url>`（无 `--output`，固定版本可加 `--ref`），每仓一次、多仓同轮并行；跨命令用绝对路径 `cd <workdir>/<repo> && ...`，不假设 cwd 持久。
- 临时 decision 文件优先 stdin/临时路径并在同一 Bash 链清理；必须落盘时把 `rm -f` 并入最后 write/triage 同一轮。
## Output
- 准入输出 triage 的 `{result, steps, handoff}`；正式分析输出 run 的 `{result, steps, summary}`。FAIL/UNKNOWN 原样转述 `reasons`/`reason`，不宣称已交接或提交审核。
## Stop Conditions
- Gate `FAIL` → 只返工缺失项后重跑；修改 Gate 绑定事实必须重跑 Gate。Gate/complete `UNKNOWN` → 停止并交 Delivery Lead，附最后 reasons。
- 身份冲突（`ARCHIVED_FOUND`/`CONFLICT`/`INVALID`）、Root=`implicit`、Workspace 不一致 → 停止，不写入。
- Analysis Gate PASS 不等于 Human Approval；禁止在 Issue 直接向 Human 索要批准。
