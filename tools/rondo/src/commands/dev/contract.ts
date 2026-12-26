/**
 * commands/dev/contract.ts — dev / pr / analysis-merge 机器契约单一事实源（CM-1）。
 *
 * 目的：字段、参数、前置条件、退出码与最小示例以 `rondo dev schema --json` /
 * `rondo pr schema --json` 与各命令 `--help` 为准，避免 Agent 读取 rondo 打包 dist 反推。
 * 实现校验仍在各命令模块；本模块只稳定输出契约事实，不含秘密与机器凭据。
 */

export const DEV_SCHEMA_VERSION = "dev-workflow/v1";
export const PR_SCHEMA_VERSION = "pr-delivery/v1";

export const READ_DISCIPLINE = [
  "字段/参数/前置条件/退出码以 rondo dev schema、rondo pr schema 与命令 --help 为准；禁止读取 rondo 打包 dist 实现反推。",
  "同一事实只查一次；命令 JSON 已返回的状态/原因直接复用，异常才展开明细。",
  "命令 JSON 一次完整消费，禁止经 head/tail 截断后重跑；确需摘要用命令自带 --compact/--summary（若有）。",
] as const;

export const DELIVERY_SOFT_BUDGET = {
  wait_state_tools: 3,
  wait_state_ms: 45_000,
  wait_state_tokens: 500_000,
  enforcement: "soft_hint_not_gate",
} as const;

export const DEV_HELP: Record<string, string> = {
  "dev schema":
    "用法: rondo dev schema [--json] [--help]\n" +
    "输出 dev/pr/analysis-merge 命令的稳定机器契约（输入字段、输出字段、退出码、最小示例）；\n" +
    "stdout 仅 JSON；--help 输出本用法后 exit 0。\n",
  "dev start":
    "用法: rondo dev start [--config <repo-registry.json>] --issue <key> --task-refs <a,b> --engineer-id <id>\n" +
    "  [--change-ref <ref>] [--dry-run] [--verbose] [--help]\n" +
    "只读执行 check-dispatch →（bot 工作区）claim-check；--config 可省略走固定候选自动发现（显式优先）；\n" +
    "输出 steps[].duration_ms/retries、总 duration_ms、config_path/config_source、\n" +
    "root_repo/openspec_root 绝对路径、缺失根仓时 code=missing_root_repo + next_command。\n" +
    "退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n",
  "dev preflight":
    "用法: rondo dev preflight --config <repo-registry.json> [--issue <KEY>] [--repo <repo_key>]\n" +
    "  [--root-repo <path>] [--kind backend|frontend] [--online-timeout-ms <N>] [--help]\n" +
    "显式 --kind 优先；缺省仅 registry.repo_type=frontend 进入前端，其余沿用 backend。\n" +
    "backend 保持 dev-preflight/v1：检查 Java/Maven/settings.xml/本地仓库与 POM parent/直接依赖，在线命令有界。\n" +
    "frontend 输出 dev-preflight-frontend/v1：只读检查 Node/Corepack/pnpm、lockfile、isolated 与 Store；不安装、不联网、不写配置。\n" +
    "退出码 0 预检完成 / 2 输入配置缺失或非法 / 3 UNKNOWN / 64 用法错误。\n",
  "dev finish":
    "用法: rondo dev finish [--config <repo-registry.json>] --issue <KEY> --openspec-root <path> --change-ref <ref>\n" +
    "  --task-refs <1.1,1.2> --evidence <evidence.json>\n" +
    "  [--repos <json|file>] [--repos-file <path>] [--repos-from-evidence]\n" +
    "  [--root-repo <path>] [--no-verify-commits] [--no-progress] [--no-pr-prep] [--dry-run] [--verbose] [--help]\n" +
    "复合收尾：contract-hash →（合并 contract_files 到临时 evidence）check-completion → update-progress → 逐仓 pr-prep。\n" +
    "配置可省略自动发现；仓登记三选一（互斥）：--repos 兼容旧形态、--repos-file 文件模式（长 JSON/Windows 路径优先）、\n" +
    "--repos-from-evidence 仅唯一业务仓+已填 title/可解析 description_ref，且候选 commit=远端 source branch HEAD 须在 evidence.commits[]（不按顺序/时间戳猜）；歧义 FAIL 2、远端查询失败 UNKNOWN 3；\n" +
    "输入路径（config/evidence/openspec-root/root-repo/description）入口统一绝对化；缺失/非法输入一次返回 failed/input_errors（含 hint）。\n" +
    "输出 {result, steps, repos, failed, unknown, duration_ms, input_errors, config_path, config_source}；\n" +
    "退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n",
  "dev check-completion":
    "用法: rondo dev check-completion --openspec-root <path> --change-ref <ref> --task-refs <a,b> --evidence <evidence.json>\n" +
    "  [--issue <KEY> --registry-config <repo-registry.json>] [--root-repo <path>] [--verify-commits] [--help]\n" +
    "只读 Development Completion Check；输出 {result, tool_version, checks[], reasons[]}；\n" +
    "退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n",
  "dev check-dispatch":
    "用法: rondo dev check-dispatch --config <repo-registry.json> --issue <KEY> --task-refs <a,b>\n" +
    "  [--change-ref <ref> --engineer-id <uuid>] [--help]\n" +
    "只读派发事实预检：dev.dispatch 需覆盖全部 task_refs 且有唯一 active 条目；\n" +
    "未见覆盖 → FAIL(code=no_covering) / 不可确认 → UNKNOWN；退出码 0 PASS / 2 FAIL / 3 UNKNOWN。\n",
  "dev pr-prep":
    "用法: rondo dev pr-prep --config <repo-registry.json> --issue <KEY> --repo <repo_key> --change-ref <ref>\n" +
    "  --candidate-commit <40位SHA> --title <PR 标题> [--target-branch <b>] [--source-branch <b>]\n" +
    "  [--description <path>] [--help]\n" +
    "写 metadata pr_prep 条目：ls-remote 校验候选提交=远端分支 HEAD、搭架描述文件（已存在不改）、预算校验后单条写入并回读。\n" +
    "同仓旧候选替换须同 source_branch 且旧候选为新候选祖先（否则 source_branch_changed/candidate_not_descendant FAIL）；\n" +
    "写入有界 supersedes 历史标记，旧 Evidence 保留不改（禁止只改旧 Evidence SHA）。\n" +
    "退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n",
  "dev brief":
    "用法: rondo dev brief --issue <KEY> [--config <repo-registry.json>] [--task-refs <a,b>]\n" +
    "  [--engineer-id <id>] [--change-ref <ref>] [--repos <key,...>] [--compact|--summary] [--help]\n" +
    "开发阶段一次性只读事实汇总：配置自动发现（缺省探测 <agent-root>/skills/{engineering,delivery,analysis}/config/repo-registry.json）\n" +
    "→ Issue 事实 → 派发预检（覆盖/冲突/唯一归属）→ 根仓/openspec → change 与 tasks 清单 → registry 仓库检出事实\n" +
    "→ pr-prep 草稿 → Candidate stale 一致性/历史标记/Evidence/Run Health 恢复投影 → 模板/引用路径 → next_commands（仓登记优选 --repos-from-evidence/--repos-file，不内联长 JSON）。零写入，不预填 PASS。\n" +
    "输出 {result, issue, config_path, config_source, issue_facts, root, change, dispatch, repos, pr_prep_drafts, recovery, run_health, templates, references, next_commands, failed, unknown, duration_ms}；--compact/--summary 去除 templates/references（保留 next_commands）。\n" +
    "run_health.sources=available|unavailable|unsupported；当前 heartbeat/recent_terminal/messages=unsupported，recent_terminal_runs=null，active health=UNKNOWN、usage_complete=null。\n" +
    "退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n",
  "dev evidence-init":
    "用法: rondo dev evidence-init --issue <KEY> --change-ref <ref> --task-refs <a,b>\n" +
    "  [--config <repo-registry.json>] [--repos <key,...>] [--out <evidence.json>] [--force] [--dry-run] [--help]\n" +
    "生成 Evidence 骨架 JSON：contract_files 现算（sha256）、commits 按已检出仓预填 repo_path/branch/sha；\n" +
    "local_validation/code_review/pr_preparation/blockers 留空由 Engineer 按事实填写；默认不覆盖既有文件（--force 覆盖），\n" +
    "--dry-run 零写入仅输出路径与内容。输出 {result, issue, change_ref, path, written, dry_run, repos, commits_count, contract_files_count, duration_ms}。\n" +
    "退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n",
  "dev validate":
    "用法: rondo dev validate --issue <KEY> --repo <repo_key> --check <lint|build|compile|test>\n" +
    "  [--config <repo-registry.json>] [--root-repo <path>] [--help]\n" +
    "只执行 repo-registry.validation 已登记静态 argv（无 --command/追加参数/shell/秘密 env）：单次有界执行、\n" +
    "脱敏日志与 validation-record/v1；同一 Run/worktree/完整指纹下严格复用有效 PASS，FAIL/UNKNOWN/超时/漂移/损坏记录不复用；\n" +
    "无 Run scope 的显式本地调用写临时诊断目录且不参与复用。只输出诊断记录，不写 Evidence/Issue/TFS/远端 Git，不替代完成门禁。\n" +
    "输出 dev-validate/v1：execution=executed|reused、result、code、record_path、log_path、evidence_refs、persistence 等。\n" +
    "退出码 0 PASS（含合法复用）/ 2 FAIL（未登记/配置非法/缺 checkout/检查非零退出）/ 3 UNKNOWN / 64 用法错误。\n",
  "dev warmup":
    "用法: rondo dev warmup --issue <KEY> --repo <repo_key> --check <lint|build|compile|test>\n" +
    "  [--config <repo-registry.json>] [--root-repo <path>] [--help]\n" +
    "EV-05：只执行 repo-registry.validation.<repo>.<check>.online_warmup 显式登记静态 argv；\n" +
    "单次有界执行（timeout_ms 缺省 120000，范围 1000..600000）、脱敏日志与 validation-warmup-record/v1；\n" +
    "不自动重试、不切换 -o/-llr/Profile、不扫描或复用 PASS。PASS 后由调用方显式恢复离线优先 dev validate（next_step 不自动执行）；\n" +
    "FAIL（含 dependency_unavailable）/ UNKNOWN 停止并交人工/运维；不写 Evidence/Issue/TFS/远端 Git，不替代完成门禁。\n" +
    "输出 dev-warmup/v1：result、code、reasons、record_path、log_path、evidence_refs、next_step、reuse=不可复用 等。\n" +
    "退出码 0 PASS（预热命令 exit 0）/ 2 FAIL（未登记/配置非法/缺 checkout/预热非零退出）/ 3 UNKNOWN / 64 用法错误。\n",
  "dev materialize":
    "用法: rondo dev materialize --config <repo-registry.json> --issue <KEY> --change-ref <ref> --task-refs <a,b>\n" +
    "  --engineer-id <uuid> --approved-comment-ref <comment-id> [--projection parent|sub-issue]\n" +
    "  [--depends-on <issue-id>] [--activate] [--help]\n" +
    "读取 analysis Gate PASS + human_approval，写 dev.dispatch 派发 metadata（sub-issue 形态建子 Issue 并回读）；\n" +
    "幂等：相同 key 的 active 派发已存在 → NOOP。退出码 0 PASS/NOOP / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n",
  "analysis merge-approved":
    "用法: rondo analysis merge-approved --config <repo-registry.json> --issue <KEY> [--help]\n" +
    "已批准分析固定 commit 收敛到根仓收敛分支（ff 优先 / 非 ff merge commit；禁 rebase），写 analysis.master_merge；\n" +
    "幂等：已落账且仍在 origin/<收敛分支> 祖先链 → NOOP。根仓未检出输出 code=missing_root_repo；\n" +
    "检出 URL 与分析分支 ref 均可得时附 next_command（multica repo checkout <url> --ref <ref>），否则不猜只给原因。\n" +
    "退出码 0 PASS/NOOP / 2 FAIL / 3 UNKNOWN。\n",
};

export const PR_HELP: Record<string, string> = {
  "pr schema":
    "用法: rondo pr schema [--json] [--help]\n" +
    "输出 PR 交付命令（pr materialize）的稳定机器契约；stdout 仅 JSON；--help 输出本用法后 exit 0。\n",
  "pr materialize":
    "用法: rondo pr materialize --issue <KEY> --config <repo-registry.json> [--help]\n" +
    "按 metadata pr_prep 逐仓建/复用 PR、关联工作项，全部通过后写 current_pr 并置 in_review；\n" +
    "内置 tfs_pr_request 送审步骤。输出 {result, issue, status, prs, steps, duration_ms}。\n" +
    "退出码 0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。\n",
};

export function wantsHelp(argv: readonly string[]): boolean {
  return argv.includes("--help") || argv.includes("-h");
}

export function devHelp(command: string): string {
  return DEV_HELP[command] ?? `用法: rondo ${command} --help\n`;
}

export function prHelp(command: string): string {
  return PR_HELP[command] ?? `用法: rondo ${command} --help\n`;
}

const PATH_RULES = [
  "--config / --registry-config / --evidence / --openspec-root / --root-repo 接受相对或绝对路径，入口按当前 cwd 绝对化后统一使用。",
  "根仓未检出 → code=missing_root_repo 且给出 next_command（multica repo checkout <url> --ref <ref>）；路径类输入错误返回 FAIL 而不是 UNKNOWN。",
];

function schemaMeta(version: string) {
  return {
    result: "PASS",
    schema_version: version,
    read_discipline: [...READ_DISCIPLINE],
    delivery_soft_budget: { ...DELIVERY_SOFT_BUDGET },
    path_rules: [...PATH_RULES],
    exit_codes: {
      "0": "PASS（或幂等 NOOP）",
      "2": "FAIL（前置不满足，已给出修复建议）",
      "3": "UNKNOWN（环境/平台事实不可确认，停止交人工）",
      "64": "用法错误（参数缺失/非法）",
    },
  };
}

export function devSchemaDocument() {
  return {
    ...schemaMeta(DEV_SCHEMA_VERSION),
    commands: {
      "dev start": {
        inputs: {
          required: ["--issue", "--task-refs", "--engineer-id"],
          optional: ["--config", "--change-ref", "--dry-run", "--verbose"],
        },
        outputs: ["result", "issue", "role", "dry_run", "changed", "steps", "failed", "unknown", "duration_ms", "side_effects", "config_path", "config_source", "root_repo", "openspec_root", "next_command"],
        read_only: true,
        example: "rondo dev start --issue <KEY> --task-refs 1.1,1.2 --engineer-id <uuid>",
      },
      "dev preflight": {
        inputs: {
          required: ["--config"],
          optional: ["--issue", "--repo", "--root-repo", "--kind backend|frontend", "--online-timeout-ms"],
        },
        outputs: ["result", "schema_version", "status", "checkout", "toolchain", "errors", "recommended_command"],
        read_only: true,
        routing: "--kind 优先；缺省仅 repo_type=frontend 进入 frontend，旧配置与其他类型保持 backend",
        example: "rondo dev preflight --config <repo-registry.json> --issue <KEY> --repo web --kind frontend",
      },
      "dev finish": {
        inputs: {
          required: ["--issue", "--openspec-root", "--change-ref", "--task-refs", "--evidence"],
          optional: ["--config", "--repos", "--repos-file", "--repos-from-evidence", "--root-repo", "--no-verify-commits", "--no-progress", "--no-pr-prep", "--dry-run", "--verbose"],
          evidence_required: ["local_validation", "code_review", "contract_files", "pr_preparation"],
          repos_entry: { repo: "repo_key", candidate_commit: "40位SHA", title: "PR 标题", source_branch: "可选", target_branch: "可选", description: "可选：描述文件路径（同 dev pr-prep --description 语义，非内联文本）" },
          repos_modes: "--repos / --repos-file / --repos-from-evidence 三选一互斥；--repos-from-evidence 需唯一业务仓+已填 pr_preparation.title 可解析 description_ref（排除根仓），候选 commit=远端 source branch HEAD 且在 evidence.commits[]（不按数组顺序/时间戳猜）；否则 FAIL 2（远端查询失败 UNKNOWN 3）并提示文件模式。",
        },
        outputs: ["result", "issue", "change_ref", "dry_run", "changed", "steps", "repos", "failed", "unknown", "duration_ms", "input_errors", "config_path", "config_source"],
        example: "rondo dev finish --issue <KEY> --openspec-root <root-or-openspec> --change-ref <ref> --task-refs 1.1 --evidence <evidence.json> --repos-from-evidence",
      },
      "dev check-completion": {
        inputs: {
          required: ["--openspec-root", "--change-ref", "--task-refs", "--evidence"],
          optional: ["--issue", "--registry-config", "--root-repo", "--verify-commits"],
        },
        outputs: ["result", "tool_version", "checks", "reasons"],
        read_only: true,
        example: "rondo dev check-completion --openspec-root <root> --change-ref <ref> --task-refs 1.1 --evidence <evidence.json> --issue <KEY> --registry-config <repo-registry.json>",
      },
      "dev check-dispatch": {
        inputs: {
          required: ["--config", "--issue", "--task-refs"],
          optional: ["--change-ref", "--engineer-id"],
        },
        outputs: ["result", "issue", "code", "reasons", "dispatches", "tfs_type", "tfs_task_ids"],
        read_only: true,
        example: "rondo dev check-dispatch --config <repo-registry.json> --issue <KEY> --task-refs 1.1",
      },
      "dev pr-prep": {
        inputs: {
          required: ["--config", "--issue", "--repo", "--change-ref", "--candidate-commit", "--title"],
          optional: ["--target-branch", "--source-branch", "--description"],
        },
        outputs: ["result", "tool_version", "issue", "repo", "pr_prep", "changed", "description_file", "scaffolded", "superseded_candidate_commit"],
        example: "rondo dev pr-prep --config <repo-registry.json> --issue <KEY> --repo app --change-ref <ref> --candidate-commit <40hex> --title 'fix: ...'",
      },
      "dev brief": {
        inputs: {
          required: ["--issue"],
          optional: ["--config", "--task-refs", "--engineer-id", "--change-ref", "--repos", "--compact", "--summary"],
        },
        outputs: ["result", "issue", "config_path", "config_source", "issue_facts", "root", "change", "dispatch", "repos", "pr_prep_drafts", "recovery", "run_health", "templates", "references", "next_commands", "failed", "unknown", "duration_ms"],
        read_only: true,
        run_health: "sources=available|unavailable|unsupported；当前 heartbeat/recent_terminal/messages=unsupported，recent_terminal_runs=null，active health=UNKNOWN、usage_complete=null",
        example: "rondo dev brief --issue <KEY> --task-refs 1.1 --engineer-id <uuid>",
      },
      "dev evidence-init": {
        inputs: {
          required: ["--issue", "--change-ref", "--task-refs"],
          optional: ["--config", "--repos", "--out", "--force", "--dry-run"],
        },
        outputs: ["result", "issue", "change_ref", "path", "written", "dry_run", "repos", "commits_count", "contract_files_count", "duration_ms"],
        example: "rondo dev evidence-init --issue <KEY> --change-ref <ref> --task-refs 1.1 --repos app",
      },
      "dev validate": {
        inputs: {
          required: ["--issue", "--repo", "--check"],
          optional: ["--config", "--root-repo"],
        },
        outputs: ["schema_version", "result", "issue", "repo", "check", "execution", "code", "reasons", "persistence", "reuse", "record_path", "log_path", "tail_log_path", "evidence_refs", "fingerprint_digest", "exit_code", "signal", "timed_out", "cleanup", "output", "duration_ms"],
        side_effects: "仅静态登记检查命令 + 诊断记录/日志；不写 Evidence/Issue/TFS/远端 Git；不接入完成门禁默认路径",
        example: "rondo dev validate --config <repo-registry.json> --issue <KEY> --repo app --check build",
      },
      "dev warmup": {
        inputs: {
          required: ["--issue", "--repo", "--check"],
          optional: ["--config", "--root-repo"],
        },
        outputs: ["schema_version", "kind", "result", "issue", "repo", "check", "execution", "code", "reasons", "persistence", "reuse", "warmup_registration_digest", "record_path", "log_path", "tail_log_path", "evidence_refs", "fingerprint_digest", "timeout_ms", "exit_code", "signal", "timed_out", "duration_ms", "cleanup", "output", "next_step"],
        side_effects: "仅显式登记在线预热命令（可能写本地 Maven 仓库）+ 独立诊断记录/日志；不写 Evidence/Issue/TFS/远端 Git；不接入完成门禁默认路径",
        example: "rondo dev warmup --config <repo-registry.json> --issue <KEY> --repo app --check build",
      },
      "dev materialize": {
        inputs: {
          required: ["--config", "--issue", "--change-ref", "--task-refs", "--engineer-id", "--approved-comment-ref"],
          optional: ["--projection parent|sub-issue", "--depends-on", "--activate"],
        },
        outputs: ["result", "issue", "dispatch_key", "projection", "dispatch_entry", "sub_issue", "mention_target"],
        example: "rondo dev materialize --config <repo-registry.json> --issue <KEY> --change-ref <ref> --task-refs 1.1 --engineer-id <uuid> --approved-comment-ref <comment-id>",
      },
      "analysis merge-approved": {
        inputs: { required: ["--config", "--issue"], optional: [] },
        outputs: ["result", "issue", "noop", "master_merge", "code", "next_command", "reason"],
        example: "rondo analysis merge-approved --config <repo-registry.json> --issue <KEY>",
      },
    },
  };
}

export function prSchemaDocument() {
  return {
    ...schemaMeta(PR_SCHEMA_VERSION),
    commands: {
      "pr materialize": {
        inputs: { required: ["--issue", "--config"], optional: [] },
        outputs: ["result", "issue", "status", "prs", "steps", "duration_ms", "code", "reason"],
        example: "rondo pr materialize --issue <KEY> --config <repo-registry.json>",
      },
    },
  };
}
