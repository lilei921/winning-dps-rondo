/**
 * 轮次优化重构 D26：Workspace 资产合并契约回归（2026-12-16）。
 *
 * 覆盖目标态的机械不变量，替代原 9 份按旧 Skill 命名的 contract 测试：
 * - manifest ↔ 目录/Agent/Squad/Autopilot 一致性；退役资产不得复活；
 * - 行数上限（Agent instructions ≤25、SKILL.md ≤60、contracts SKILL.md ≤30）；
 * - 复合命令入口存在（analysis run / dev start|finish / delivery finalize --phase all /
 *   bug deliver / pr reconcile-status --apply / platform cycle）；
 * - 契约单一 Owner：物理单份、消费方只留 `contracts/references/` 指针；
 * - 旧包镜像与旧 Agent 提示词不再存在；不出现"再次读取确认"类指令。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const skillsRootCandidates = ["projects/multica/workspace-skills", "workspace/workspace-skills"]
  .map((p) => join(repoRoot, p));
const SKILLS = skillsRootCandidates.find((p) => existsSync(join(p, "_shared", "provisioning.json")));
const AGENTS = SKILLS ? join(SKILLS, "..", "agents") : "";
const skip = SKILLS === undefined;

const read = (p: string): string => readFileSync(p, "utf8");
const readJson = (p: string): any => JSON.parse(read(p));
const lines = (p: string): number => read(p).split(/\r?\n/).length - (read(p).endsWith("\n") ? 1 : 0);
const skillDirs = (): string[] => readdirSync(SKILLS!, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name !== "_shared")
  .map((d) => d.name);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith(".md")) out.push(p);
  }
  return out;
}

test("manifest ↔ 目录：7 个受管 Skill、6 个 Agent、Squad 与 2 个 Autopilot 一致", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const m = readJson(join(SKILLS!, "_shared", "provisioning.json"));
  const managed: string[] = m.managed_skills;
  assert.deepEqual([...managed].sort(), [
    "analysis", "codebase-explorer", "contracts", "delivery", "diagnosing-bugs", "engineering", "platform-sync",
  ]);
  const extra = skillDirs().filter((d) => !managed.includes(d));
  assert.deepEqual(extra, [], `存在未登记的 Skill 目录: ${extra.join(", ")}`);
  for (const skill of managed) assert.ok(existsSync(join(SKILLS!, skill, "SKILL.md")), `${skill}/SKILL.md 缺失`);

  const agentNames: string[] = m.agents.map((a: any) => a.name);
  assert.deepEqual(agentNames.slice().sort(), [
    "Analysis Agent", "Backend Engineer", "Bug Fix Agent", "Delivery Lead", "Frontend Engineer", "Platform Sync Agent",
  ]);
  for (const agent of m.agents) {
    assert.ok(existsSync(join(AGENTS, agent.dir, "instructions.md")), `${agent.dir}/instructions.md 缺失`);
    assert.ok(agent.skills.includes("contracts"), `${agent.name} 未绑定 contracts`);
    for (const skill of agent.skills) assert.ok(managed.includes(skill), `${agent.name} 绑定了未受管 Skill: ${skill}`);
  }
  assert.equal(m.squad.leader, "Delivery Lead");
  assert.deepEqual(m.squad.members.map((x: any) => x.name), ["Analysis Agent", "Backend Engineer", "Frontend Engineer"]);
  for (const member of m.squad.members) assert.ok(agentNames.includes(member.name), `Squad 成员未登记: ${member.name}`);

  assert.deepEqual(m.autopilots.map((a: any) => a.title), ["Platform Sync", "TFS Tag Batch"]);
  const workspaceRoot = join(SKILLS!, "..");
  for (const ap of m.autopilots) {
    assert.ok(agentNames.includes(ap.agent), `Autopilot ${ap.title} 的 Agent 未登记`);
    assert.ok(existsSync(join(workspaceRoot, ap.prompt_file)), `Autopilot prompt 缺失: ${ap.prompt_file}`);
  }
});

test("退役资产不得复活：旧 Agent 目录 / 旧 Skill 目录 / 旧 Autopilot 提示词", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  for (const a of ["wayfinder-agent", "workitem-analyst", "tfs-sync-agent", "pr-status-sync-agent"]) {
    assert.ok(!existsSync(join(AGENTS, a)), `旧 Agent 目录仍在: ${a}`);
  }
  for (const s of ["analysis-completion", "backend-engineering", "bug-analysis", "bug-delivery", "delivery-flow",
    "delivery-gate", "development-execution", "finalize-delivery", "frontend-engineering", "pr-status-sync",
    "pull-request", "requirement-analysis", "spec-preparation", "tfs-sync", "workitem-triage", "workitem-analysis"]) {
    assert.ok(!existsSync(join(SKILLS!, s)), `旧 Skill 目录仍在: ${s}`);
  }
  assert.ok(!existsSync(join(AGENTS, "tfs-sync-agent", "autopilot-approval-bridge-prompt.md")));
  // 2026-12-16：engineering 死契约与重复方法清理（零入链 / 语义已并入 SKILL 或命令）
  for (const f of ["references/change-progress-script-contract.md", "methods/verification-before-completion.md",
    "methods/codebase-design.md"]) {
    assert.ok(!existsSync(join(SKILLS!, "engineering", f)), `engineering/${f} 已删除，不允许复活`);
  }
  for (const d of ["analysis/references/run-example.md", "analysis/references/contract-consistency-review.md"]) {
    assert.ok(!existsSync(join(SKILLS!, d)), `${d} 已删除，不允许复活`);
  }
});

test("engineering 无失效设计文档路径引用，SKILL 方法清单指向现存文件", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  for (const p of walk(join(SKILLS!, "engineering"))) {
    const text = read(p);
    assert.ok(!/projects\/multica\/0[45]-/.test(text), `${p} 仍引用不存在的设计文档`);
    assert.ok(!/04 §|05 §/.test(text), `${p} 仍引用已删除的设计文档章节号`);
    for (const match of text.matchAll(/`engineering\/(methods|references)\/([^`\s]+?\.md)`/g)) {
      assert.ok(existsSync(join(SKILLS!, "engineering", match[1], match[2])), `${p} 指针失效: ${match[0]}`);
    }
  }
});

test("受管 Skill 全部 md：无失效设计文档章节引用与已退役脚本名", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  for (const skill of readJson(join(SKILLS!, "_shared", "provisioning.json")).managed_skills) {
    for (const p of walk(join(SKILLS!, skill))) {
      const text = read(p);
      assert.ok(!/projects\/multica\/0[2-5]-/.test(text), `${p} 仍引用不存在的设计文档`);
      assert.ok(!/0[2-5] §/.test(text), `${p} 仍引用已删除的设计文档章节号`);
      assert.ok(!/workspace-bootstrap/.test(text), `${p} 仍引用已退役引导脚本`);
    }
  }
});

test("行数上限：Agent instructions ≤25、SKILL.md ≤60、contracts SKILL.md ≤30", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const m = readJson(join(SKILLS!, "_shared", "provisioning.json"));
  for (const agent of m.agents) {
    const p = join(AGENTS, agent.dir, "instructions.md");
    assert.ok(lines(p) <= 25, `${agent.dir}/instructions.md 超 25 行（${lines(p)}）`);
  }
  for (const skill of m.managed_skills) {
    const p = join(SKILLS!, skill, "SKILL.md");
    assert.ok(lines(p) <= 60, `${skill}/SKILL.md 超 60 行（${lines(p)}）`);
  }
  assert.ok(lines(join(SKILLS!, "contracts", "SKILL.md")) <= 30, "contracts/SKILL.md 超 30 行");
});

test("复合命令入口：每个角色包只写状态入口，不复制机器细节", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const entries: Array<[string, string[]]> = [
    ["analysis", ["rondo analysis run", "rondo runtime resolve-root-repo", "rondo change resolve-identity"]],
    ["engineering", ["rondo dev start", "rondo dev finish", "rondo dev brief", "rondo dev evidence-init"]],
    ["delivery", ["rondo delivery finalize", "--phase all", "rondo pr reconcile-status", "--apply", "rondo bug deliver"]],
    ["platform-sync", ["rondo platform cycle", "rondo tfs tag-batch"]],
  ];
  for (const [skill, markers] of entries) {
    const text = read(join(SKILLS!, skill, "SKILL.md"));
    for (const marker of markers) assert.ok(text.includes(marker), `${skill}/SKILL.md 缺少入口: ${marker}`);
  }
  const prompt = read(join(AGENTS, "platform-sync-agent", "autopilot-prompt.md"));
  assert.ok(prompt.includes("rondo platform cycle"), "Autopilot prompt 必须调用 platform cycle");
  assert.ok(prompt.includes("--registry-config"), "Autopilot prompt 必须为 pr-sync 提供 repo-registry 路径");
  const tagPrompt = read(join(AGENTS, "platform-sync-agent", "autopilot-tag-batch-prompt.md"));
  assert.ok(tagPrompt.includes("rondo tfs tag-batch"), "补标 prompt 必须调用 tag-batch");

  for (const agent of readdirSync(AGENTS, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "_shared")) {
    const p = join(AGENTS, agent.name, "instructions.md");
    if (!existsSync(p)) continue;
    assert.ok(!/(?<!不得要求)(再次读取确认|重复回读)/.test(read(p)), `${agent.name} 指令含重复读取要求`);
  }
  for (const agent of ["frontend-engineer", "backend-engineer"]) {
    const text = read(join(AGENTS, agent, "instructions.md"));
    for (const marker of ["rondo dev brief", "rondo dev evidence-init"]) {
      assert.ok(text.includes(marker), `${agent}/instructions.md 缺少入口: ${marker}`);
    }
  }
  for (const skill of readJson(join(SKILLS!, "_shared", "provisioning.json")).managed_skills) {
    assert.ok(!/(?<!不得要求)(再次读取确认|重复回读)/.test(read(join(SKILLS!, skill, "SKILL.md"))),
      `${skill}/SKILL.md 含重复读取要求`);
  }
});

test("契约单一 Owner：物理单份且消费方只留 contracts 指针", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const contracts = ["analysis-source-contract.md", "analysis-conclusion-contract.md",
    "analysis-open-decisions-contract.md", "analysis-approval-scope-contract.md",
    "analysis-intake-facts-contract.md", "dispatch-facts-contract.md",
    "finalize-facts-contract.md", "pr-facts-contract.md", "repo-write-isolation-contract.md",
    "bug-delivery-contract.md", "analysis-dispatch-contract.md", "delivery-wait-contract.md"];
  const mds = walk(SKILLS!).filter((p) => !p.includes(`${join("_shared", "workspaces")}`));
  for (const name of contracts) {
    const copies = mds.filter((p) => p.endsWith(name));
    assert.deepEqual(copies.map((p) => p.slice(SKILLS!.length + 1).split("\\").join("/")),
      [`contracts/references/${name}`], `${name} 必须只在 contracts/references 存一份`);
  }
  // 旧包指针一律不得出现（镜像删除后的回归闸）
  const oldRef = /`(?:analysis-completion|backend-engineering|bug-analysis|bug-delivery|delivery-flow|delivery-gate|development-execution|finalize-delivery|frontend-engineering|pr-status-sync|pull-request|requirement-analysis|spec-preparation|tfs-sync|workitem-triage|workitem-analysis)\/references\/[^`]+`/;
  const offenders = mds.filter((p) => oldRef.test(read(p)));
  assert.deepEqual(offenders.map((p) => p.slice(SKILLS!.length + 1)), []);
  // 受管包内出现契约指针时目标必须真实存在
  for (const skill of readJson(join(SKILLS!, "_shared", "provisioning.json")).managed_skills) {
    for (const p of walk(join(SKILLS!, skill))) {
      const text = read(p);
      for (const match of text.matchAll(/`(contracts\/references\/[^`\s]+?\.md)`/g)) {
        assert.ok(existsSync(join(SKILLS!, match[1])), `${skill} 的契约指针无效: ${match[1]}`);
      }
    }
  }
});

test("MULT-9 优化语义锚点：P0-1/P0-2/P1-1/P1-2/P2-1/P2-2", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const wait = read(join(SKILLS!, "contracts", "references", "delivery-wait-contract.md"));
  for (const marker of ["最小动作模板（P2-1）", "--content-stdin", "不要求每轮重读本契约正文"]) {
    assert.ok(wait.includes(marker), `delivery-wait-contract.md 缺少 P2-1 锚点: ${marker}`);
  }
  const open = read(join(SKILLS!, "contracts", "references", "analysis-open-decisions-contract.md"));
  for (const marker of [
    "先只读 `rondo analysis pending-answers --issue <KEY>` 确认 `preconditions.owner_answer_present.ok=true`",
    "有答复才置 Issue `in_progress`",
    "无答复（或 FAIL/UNKNOWN）保持等待状态",
    "不得置 `in_progress`、不得 @Analysis",
    "Issue 非 `in_progress` 也可读取",
    "确认答复前不得提前置 `in_progress`",
  ]) assert.ok(open.includes(marker), `analysis-open-decisions-contract.md 缺少 P0-1/P0-2 锚点: ${marker}`);

  const delivery = read(join(SKILLS!, "delivery", "SKILL.md"));
  for (const marker of ["先只读 `pending-answers` 确认 owner 答复", "确认才置 in_progress", "无答复保持等待状态"]) {
    assert.ok(delivery.includes(marker), `delivery/SKILL.md 缺少 P0-2 锚点: ${marker}`);
  }
  const lead = read(join(AGENTS, "delivery-lead", "instructions.md"));
  for (const marker of ["先只读 pending-answers 确认 owner 答复", "有答复才置 `in_progress`", "无答复保持等待"]) {
    assert.ok(lead.includes(marker), `delivery-lead/instructions.md 缺少 P0-2 锚点: ${marker}`);
  }
  const analysis = read(join(SKILLS!, "analysis", "SKILL.md"));
  for (const marker of ["只读，Issue 非 `in_progress` 亦可读取答复事实", "写/续跑命令在 `in_progress` 返回"]) {
    assert.ok(analysis.includes(marker), `analysis/SKILL.md 缺少 P0-1 锚点: ${marker}`);
  }
  const engSkill = read(join(SKILLS!, "engineering", "SKILL.md"));
  const evContract = read(join(SKILLS!, "engineering", "references", "development-evidence-contract.md"));
  for (const [name, text] of [["engineering/SKILL.md", engSkill], ["development-evidence-contract.md", evContract]] as const) {
    for (const marker of ["远端 source branch HEAD", "commits[]"]) {
      assert.ok(text.includes(marker), `${name} 缺少 P1-2 锚点: ${marker}`);
    }
  }
});

test("M6-2 准入最少轮次：Skill 持有执行纪律，Agent/intake 不复制", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const analysis = read(join(SKILLS!, "analysis", "SKILL.md"));
  for (const marker of [
    "独立可执行 CLI", "$MULTICA_CLI_PATH", "rondo analysis triage",
    "不读整份 repo-registry", "不调 `analysis repos`", "直接执行一次", "--dry-run", "rm -f",
  ]) assert.ok(analysis.includes(marker), `analysis/SKILL.md 缺少 M6-2 锚点: ${marker}`);

  const agent = read(join(AGENTS, "analysis-agent", "instructions.md"));
  for (const marker of [
    "`analysis` Skill 是阶段判定、命令、读取纪律和恢复流程的唯一入口",
    "确定性写入和状态迁移由 `rondo` 命令完成",
  ]) assert.ok(agent.includes(marker), `analysis-agent/instructions.md 缺少 Owner 锚点: ${marker}`);
  for (const duplicate of ["$MULTICA_CLI_PATH", "不读整份 repo-registry", "不调 `analysis repos`", "rm -f"]) {
    assert.ok(!agent.includes(duplicate), `analysis-agent/instructions.md 不得复制 Skill 机器细节: ${duplicate}`);
  }

  const factsContract = read(join(SKILLS!, "contracts", "references", "analysis-intake-facts-contract.md"));
  for (const marker of [
    "仅在无需深度探索、已有可核验事实时传入", "省略则不写 metadata",
    "不得为凑事实包扩展探索", "独立 intake 用于单独回读、恢复或运维",
  ]) assert.ok(factsContract.includes(marker), `analysis-intake-facts-contract.md 缺少 facts Owner 锚点: ${marker}`);
  for (const duplicate of ["$MULTICA_CLI_PATH", "不读整份 repo-registry", "rm -f"]) {
    assert.ok(!factsContract.includes(duplicate), `analysis-intake-facts-contract.md 不得复制执行纪律: ${duplicate}`);
  }
});

test("M6-3 正式分析直接消费 preflight/stdout，Agent/契约按 Owner 引用", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const analysis = read(join(SKILLS!, "analysis", "SKILL.md"));
  for (const marker of [
    "--change-kind", "--module", "--tfs-id", "--change-ref",
    "stdout JSON 在当前结果直接消费", "不重定向落盘后再 Read",
    "契约默认不预读", "字段、模板、路径与参数以 `rondo analysis preflight`",
  ]) assert.ok(analysis.includes(marker), `analysis/SKILL.md 缺少 M6-3 锚点: ${marker}`);
  assert.ok(!analysis.includes("> preflight.json"), "analysis/SKILL.md 不得出现落盘再读取示例");

  const agent = read(join(AGENTS, "analysis-agent", "instructions.md"));
  for (const marker of [
    "常规不预读契约", "不以二次读取替代命令回执",
  ]) assert.ok(agent.includes(marker), `analysis-agent/instructions.md 缺少职责边界锚点: ${marker}`);
  for (const duplicate of ["--change-kind", "stdout JSON 在当前结果直接消费", "字段 shape 以 preflight/schema 输出为准"]) {
    assert.ok(!agent.includes(duplicate), `analysis-agent/instructions.md 不得复制 preflight 细节: ${duplicate}`);
  }

  const factsContract = read(join(SKILLS!, "contracts", "references", "analysis-intake-facts-contract.md"));
  for (const marker of [
    "`analysis preflight` 与不带 `--facts` 的 `analysis intake` 共用只读核验语义（exit 0）",
    "默认正式分析直接消费 preflight 结果", "独立 intake 用于单独回读、恢复或运维",
  ]) assert.ok(factsContract.includes(marker), `analysis-intake-facts-contract.md 缺少 intake 核验锚点: ${marker}`);
  for (const duplicate of ["不重定向到临时文件后再用 Read 读回", "字段 shape/说明以 preflight/schema 输出为准"]) {
    assert.ok(!factsContract.includes(duplicate), `analysis-intake-facts-contract.md 不得复制 preflight 流程: ${duplicate}`);
  }
});

test("关键状态语义仍在：派发/收口/对账/Bug 与待定恢复的文本锚点", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const delivery = read(join(SKILLS!, "delivery", "SKILL.md"));
  for (const marker of [
    "rondo analysis merge-approved", "rondo dev materialize", "rondo dev check-dispatch",
    "steps.tfs_pr_request", "delivery_mode", "steps.tfs_release", "--summary-parent",
    "rondo bug resume --next REWORK|RECREATE_PR",
  ]) assert.ok(delivery.includes(marker), `delivery 缺少语义锚点: ${marker}`);

  const platform = read(join(SKILLS!, "platform-sync", "SKILL.md"));
  for (const marker of ["--steps", "--role", "failed", "unknown", "run-start-unconfirmed", "human 缺省三步", "与 bot 同一命令、同一参数"]) {
    assert.ok(platform.includes(marker), `platform-sync 缺少语义锚点: ${marker}`);
  }

  const analysis = read(join(SKILLS!, "analysis", "SKILL.md"));
  for (const marker of ["analysis run", "NOT_FOUND", "Gate", "open-decisions-contract.md",
    "analysis schema", "analysis intake", "analysis-intake-facts-contract.md", "fallback_required"]) {
    assert.ok(analysis.includes(marker), `analysis 缺少语义锚点: ${marker}`);
  }

  const botHandoff = read(join(SKILLS!, "analysis", "references", "bot-handoff-contract.md"));
  for (const marker of ["hold 是最高优先刹车", "rondo tfs writeback", "【bot 交付完成】", "bug.delivery"]) {
    assert.ok(botHandoff.includes(marker), `bot handoff 契约缺少语义锚点: ${marker}`);
  }

  const syncBase = readJson(join(SKILLS!, "_shared", "sync-config.base.json"));
  assert.equal(syncBase.multica.intake_agent, "Analysis Agent");
  assert.ok(String(syncBase.multica.cli_note).includes("Analysis Agent"));
});

test("PR 送审配置源、物化前 UNKNOWN 与非 verbose 残留投影契约", (t) => {
  if (skip) return t.skip("无 workspace-skills 目录（打包形态）");
  const deliveryRegistry = "<skills_root>/delivery/config/repo-registry.json";
  const nestedResult = "steps.materialize.data.steps.tfs_pr_request";
  const bugAgent = read(join(AGENTS, "bug-fix-agent", "instructions.md"));
  for (const marker of [deliveryRegistry, nestedResult, "禁止改用 engineering registry", "failed/unknown 不得宣称无残留"]) {
    assert.ok(bugAgent.includes(marker), `bug-fix-agent 缺少送审契约锚点: ${marker}`);
  }
  const delivery = read(join(SKILLS!, "delivery", "SKILL.md"));
  for (const marker of [deliveryRegistry, "同目录必须有 `sync-config.json`", "写入前 UNKNOWN", nestedResult]) {
    assert.ok(delivery.includes(marker), `delivery 缺少送审契约锚点: ${marker}`);
  }
  const engineering = read(join(SKILLS!, "engineering", "SKILL.md"));
  assert.ok(engineering.includes(deliveryRegistry), "独立 Bug 必须固定 delivery registry");
  assert.ok(engineering.includes("engineering registry 仅服务研发命令"), "必须禁止 engineering registry 用于 Bug 交付");

  const prFacts = read(join(SKILLS!, "contracts", "references", "pr-facts-contract.md"));
  for (const marker of ["在创建 PR、写 `current_pr`、转 `in_review` 前 UNKNOWN", "原生 Issue", "纯 `root@`", "个人工作区 skipped", nestedResult]) {
    assert.ok(prFacts.includes(marker), `pr-facts-contract 缺少送审契约锚点: ${marker}`);
  }
  const botHandoff = read(join(SKILLS!, "analysis", "references", "bot-handoff-contract.md"));
  for (const marker of ["<skills_root>/delivery/config/sync-config.json", "写入前 UNKNOWN", nestedResult]) {
    assert.ok(botHandoff.includes(marker), `bot-handoff-contract 缺少送审契约锚点: ${marker}`);
  }
});
