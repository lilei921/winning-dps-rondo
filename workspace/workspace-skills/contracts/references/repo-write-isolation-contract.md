# 写隔离契约：每任务独占工作树

> **本文件为本规范的唯一权威**。由 `contracts` Skill 承载，其余 Skill 只保留按名指针。

**模型**：项目资源全部为 `github_repo`；平台为每个 Run 建独立工作目录（`<runDir>/workdir/`），任务内经 `multica repo checkout` 按资源检出，每检出独占分支 `agent/<slug>/<taskId-short>`。同一 Run 内单写者、跨 Run 物理隔离——并发写隔离由平台工作目录模型天然解决，应用层不设任何锁或串行化。

**要点**：

0. **目录结构约定（平铺布局）**：仓库身份与路径以 `<root_repo>/docs/config/repo-context.yaml` 为准，Facts 的 `repo_key` 值等于 `repo_id`。`repo_path` 语义 = 仓库 basename，相对 Run workdir。规格根仓与业务仓检出**平铺同层**，不嵌套：
   ```text
   <runDir>/workdir/
   ├─ <根仓 basename>/                  ← 规格根仓（openspec，直推收敛分支，默认 master）
   ├─ <repo_path>/                      ← 业务仓检出（与根仓同层）
   └─ .multica/project/resources.json   ← Run 资源清单（根仓定位锚点）
   ```
   平台登记资源**不自动检出**：任务内经 `multica repo checkout <url> --ref <ref>` 检出到上表位置；禁止在根仓目录内嵌套业务仓检出，rondo 全部按平铺路径解析业务仓；
1. **分支生命周期分工**：平台为每任务自动建分支 `agent/<slug>/<taskId-short>`；需语义锚定 TFS 号时在该检出上执行开工三步——`fetch origin` → `status --porcelain` 为空（非空 → UNKNOWN 停止，不自行清理）→ `switch -c feat/<tfs-id> origin/<目标分支>`（分支已存在则 `switch` 挂接即可），**不自动 rebase 目标分支**（目标分支已前进需同步时回流 Delivery Lead 语义决策）。收口（远端删源分支、归档安全快进、digest 复核）是 finalize 确定性脚本职责，不靠 Agent 自觉；
2. **无应用层并发互斥**：同仓并发由平台 Run 工作目录隔离解决，不设"同仓串行派发"预检或任何应用层锁；唯一保留的共享写场景是根仓直推收敛分支（默认 master；Archive Commit 等）——冲突由 push 失败 `pull --rebase` 有界重试兜底（秒级，非应用层锁）；
3. **净树纪律（提交卫生，非并发机制）**：开工前 `status --porcelain` 为空、收尾提交并推送干净后才报 READY——防本 Run 弄脏工作树导致 finalize UNKNOWN；不再承担并发互斥职责；
4. **分析侧只读远端引用**：读目标分支状态一律以 `origin/<目标分支>` 引用为准（`git show origin/<branch>:<path>`、`git log origin/<branch>`），不把任何检出工作树的当前内容当作已交付基线；
5. **冲突暴露点统一在 PR 合并**：改同一文件同一段的语义冲突谁也无解，只在 PR 合并点暴露，由 Delivery Lead 协调返工（标准 git 协作模型）。
