---
name: engineering
description: Engineer 在已批准 change_ref + task_refs 内实现、验证与交付；Backend / Frontend Engineer 共用，按领域选择 references。开工、实现与收尾按状态进入。
---

# engineering

研发从 `dev start` 到 `dev finish` 的确定性动作由命令完成；本 Skill 只写入口、闭环规则与异常出口。写隔离与事实契约在 `contracts` Skill，按名取读。

## 开工入口

```bash
# 一次取齐开工事实（零写入、配置自动发现；复用输出，不再手探 --config）
rondo dev brief --issue <父 KEY> [--task-refs <CSV>] [--engineer-id <uuid>] [--change-ref <ref>]
rondo dev start --config "<config-path>" --issue <父 KEY> \
  --task-refs <assigned CSV> --engineer-id <agent-uuid> [--change-ref <ref>]
```

`dev brief` 输出 issue_facts/root/change/dispatch/repos/pr_prep_drafts/next_commands；`dev start` 执行派工检查与 bot 持有确认（人区 / 无 `tfs.id` 自动 skipped），仅 `PASS` 放行，`FAIL` / `UNKNOWN` 停止并回流 Delivery Lead。分支准备与每任务独占工作树按 `contracts/references/repo-write-isolation-contract.md`，不嵌套业务仓、不串行。

## 验证入口

业务仓开工/构建前统一只读预检：

```bash
rondo dev preflight --config "<config-path>" [--issue <KEY>] [--repo <repo_key>] [--kind backend|frontend]
```

显式 `kind` 优先，缺省按 registry `repo_type`，旧配置保持 backend。后端 `offline_ready` 优先离线命令，`needs_online` 只做有界在线恢复；前端 `ready` 复用安装，`install_required` 才安装。其余状态按输出与对应 Local Validation 处置，不在 Run 内修共享机器。

仓库在 registry `validation` 登记后，可执行 `rondo dev validate --issue <KEY> --repo <repo_key> --check <lint|build|compile|test>` 单次检查并产出脱敏诊断记录；机器 argv/预算由 registry 持有，未登记沿用领域手工验证。若另登记 `online_warmup`，仅在 `needs_online` 或离线确认缺依赖后显式执行一次 `rondo dev warmup --issue <KEY> --repo <repo_key> --check <check>`；不自动重试或切换离线/在线、Wrapper、`-llr`/Profile，PASS 后按 `next_step` 显式恢复 `dev validate`，FAIL/UNKNOWN 停止。预热记录不是检查 PASS，UNKNOWN 不得记为 PASS，Runner 不替代完成门禁。

## 工程闭环

- 在授权范围内循环探索、实现、验证、Review；采用最小可靠反馈信号，实质改变已批准契约必须升级。
- 验证必须实际执行并记录命令、退出码或可复核引用；PASS / 完成声明逐条对应可复核证据，未执行不得以历史 Run 或推测代替。
- Code Review 按 `engineering/methods/code-review.md`；TDD / bounded-diagnosis 按需加载。
- 领域细则按绑定领域二选一取读：
  - 反馈信号 `engineering/references/backend-feedback-signals.md` 或 `frontend-feedback-signals.md`；
  - 执行 build / lint / test 前读对应 `backend-local-validation.md` 或 `frontend-local-validation.md`；前端需要浏览器行为证据时再读 `frontend-ui-verification-playbook.md`，不建逐页 pack；
  - 工程标准 `backend-review-standards.md` 或 `frontend-review-standards.md`。
- 不直接编辑 tasks.md checkbox；进度只由 `rondo change update-progress` 更新，失败原样转述，不绕行。

## 收尾入口

```bash
# 生成 Evidence 骨架（contract_files 现算、commits 预填、语义留空；默认不覆盖）
rondo dev evidence-init --issue <KEY> --change-ref <ref> --task-refs <CSV> [--repos <key,...>]
rondo dev finish --issue <父 KEY> \
  --openspec-root <root> --change-ref <ref> --task-refs <CSV> --evidence <evidence.json> \
  [--repos-from-evidence | --repos-file <file> | --repos '<json|file>'] [--root-repo] [--no-verify-commits] [--no-pr-prep]
```

`dev finish` 依次完成契约哈希 → 证据合并 → Completion Check → Task Progress → 逐仓 PR Preparation。任一步 FAIL/UNKNOWN 时如实转述 `steps` / `repos`，不以中间成功宣称 READY；单步恢复按 `dev contract-hash`、`check-completion`、`change update-progress`、`dev pr-prep` 原序执行。单业务仓仓登记优先 `--repos-from-evidence`，多仓或长 JSON/Windows 路径用 `--repos-file`，不把长 JSON 内联到 `--repos`。

技能/契约只在当前工作区技能目录（路径以 `dev brief`/`delivery next` 输出 `skill_root`/`contracts_root` 为准；禁 `find /` 与搜 `$HOME`）；命令输出一次完整消费，禁 `head`/`tail` 截断（摘要用 `--compact`）。`--config` 可省略自动发现；输入路径入口统一绝对化，缺失/非法输入按命令汇总结果处理，不逐项试错。字段/参数以 `rondo dev schema --json` 与 `--help` 为准，禁读打包 dist；同一事实只查一次。

- Evidence 字段与落位：`engineering/references/development-evidence-contract.md`；语义字段按事实填写。
- PR Preparation：`contracts/references/pr-facts-contract.md`；PR 物化由 Delivery Lead 协调，Engineer 不建 PR。

## 独立 Bug

Bug Fix Agent 不使用 OpenSpec；诊断按 `diagnosing-bugs` Skill，交付按 `delivery` Skill 的「Bug 交付」节及 `contracts/references/bug-delivery-contract.md`，不进入上述 `dev start` / `dev finish` 需求研发路径。

## Stop Conditions

- 批准缺失/冲突、需超范围变更 → 停止并交 Delivery Lead，附事实与回审建议。
- 工具链/主机环境不合格、命令超时或 daemon 离线 → 保留脱敏事实并交运维；UNKNOWN 不改写为 PASS/FAIL，不修共享机器、不重启 daemon 或重跑整个 Run。
- Completion Check `FAIL` / `UNKNOWN`、候选 SHA 或 PR 身份冲突 → 按恢复投影重验受影响范围并生成新 HEAD 的 Evidence 后重跑 PR Prep/门禁；旧候选/旧 Evidence 保留历史，禁止只改其 SHA。
- Commit / Push 权限或网络失败 → 保留本地 Commit，不无限重试、不无限重读同一事实。
