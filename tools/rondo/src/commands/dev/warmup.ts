/**
 * commands/dev/warmup.ts — EV-05 Maven 在线依赖预热（dev-warmup/v1）。
 *
 * 仅执行 repo-registry `validation.<repo>.<check>.online_warmup` 显式登记的静态 argv：
 * 单次、有界（默认 120000ms，上限 600000ms）、脱敏日志与独立 warmup record；
 * 不自动重试、不切换 -o/-llr/Profile、不扫描/不复用 PASS，不写 Evidence/Issue/TFS/远端 Git。
 * 成功后由调用方显式恢复离线优先的 `dev validate`；FAIL/UNKNOWN 停止并交人工/运维。
 *
 * 用法: rondo dev warmup --issue <KEY> --repo <repo_key> --check <lint|build|compile|test>
 *        [--config <repo-registry.json>] [--root-repo <path>] [--help]
 * 退出码：0 PASS（预热命令 exit 0）/ 2 FAIL（未登记/配置非法/缺 checkout/预热非零退出）/ 3 UNKNOWN / 64 用法错误。
 */

import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { logLine as log, markLeafExecuted } from "../../cli/output.js";
import { resolveOnlineWarmupRegistration } from "../../clients/validation-config.js";
import { ValidationOpError } from "./validation-fingerprint.js";
import {
  parseValidationCli,
  resolveValidationBase,
  resolveValidationCheckout,
} from "./validation-cli.js";
import { runValidationAttempt, type ValidationClassification } from "./validation-runner.js";

export const WARMUP_OUTPUT_SCHEMA = "dev-warmup/v1";

const USAGE =
  "用法: rondo dev warmup --issue <KEY> --repo <repo_key> --check <lint|build|compile|test>\n" +
  "  [--config <repo-registry.json>] [--root-repo <path>] [--help]\n";

function writeOut(payload: Record<string, unknown>, exitCode: number): number {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  return exitCode;
}

function failurePayload(input: {
  result: "FAIL" | "UNKNOWN";
  issue: string;
  repo: string;
  check: string;
  code: string;
  reasons: string[];
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    schema_version: WARMUP_OUTPUT_SCHEMA,
    kind: "online_dependency_warmup",
    result: input.result,
    issue: input.issue,
    repo: input.repo,
    check: input.check,
    code: input.code,
    reasons: input.reasons,
    ...(input.extra ?? {}),
  };
}

function nextStep(result: ValidationClassification, issue: string, repo: string, check: string): Record<string, unknown> {
  if (result === "PASS") {
    return {
      mode: "offline_first",
      action: "rerun_validation_offline",
      auto_executed: false,
      reason: "在线依赖预热已完成；显式恢复离线优先的 dev validate，不自动切换在线模式重试检查",
      command: `rondo dev validate --issue ${issue} --repo ${repo} --check ${check}`,
    };
  }
  return {
    mode: "stop",
    action: "manual_diagnosis",
    auto_executed: false,
    reason: result === "FAIL"
      ? "dependency_unavailable：在线预热失败，不自动重试、不切换 -o/-llr/Profile"
      : "预热结果不可确认（超时/信号/漂移/清理或环境异常），不自动重试",
  };
}

async function main(argv: string[]): Promise<number> {
  const startedAt = Date.now();
  const parsed = parseValidationCli(argv, USAGE, "dev warmup");
  if (parsed.kind === "exit") {
    if (parsed.stdout) process.stdout.write(parsed.stdout);
    if (parsed.stderr) process.stderr.write(parsed.stderr);
    return parsed.code;
  }
  const { issue, repo, check } = parsed.args;

  // 1. 配置、仓库项与显式 warmup 登记（validation-config 唯一 Owner）。
  const base = resolveValidationBase(parsed.args, startedAt);
  if (!base.ok) {
    return writeOut(
      failurePayload({
        result: base.result,
        issue,
        repo,
        check,
        code: base.code,
        reasons: base.reasons,
        extra: base.extra,
      }),
      base.exit_code,
    );
  }
  const configFields = base.configFields;
  const warmup = resolveOnlineWarmupRegistration(base.entry, repo, check);
  if (!warmup.ok) {
    return writeOut(
      failurePayload({
        result: "FAIL",
        issue,
        repo,
        check,
        code: warmup.code,
        reasons: [warmup.reason],
        extra: configFields,
      }),
      2,
    );
  }
  const target = await resolveValidationCheckout(base, parsed.args, startedAt);
  if (!target.ok) {
    return writeOut(
      failurePayload({
        result: target.result,
        issue,
        repo,
        check,
        code: target.code,
        reasons: target.reasons,
        extra: target.extra,
      }),
      target.exit_code,
    );
  }

  // 2. 单次有界预热（无复用、无自动重试）。
  try {
    const outcome = await runValidationAttempt({
      issue,
      repo,
      check,
      registration: warmup.registration,
      registrationDigest: warmup.digest,
      scope: target.scope,
      checkout: target.checkout,
      worktree: target.worktree,
      phase: "online_warmup",
    });
    const exitCode = outcome.classification === "PASS" ? 0 : outcome.classification === "FAIL" ? 2 : 3;
    log(
      `dev warmup ${repo}/${check}: ${outcome.classification} (${outcome.code}) ` +
        `attempt=${outcome.attempt_id} record=${outcome.record_path}`,
    );
    return writeOut(
      {
        schema_version: WARMUP_OUTPUT_SCHEMA,
        kind: "online_dependency_warmup",
        result: outcome.classification,
        issue,
        repo,
        check,
        execution: outcome.execution,
        code: outcome.code,
        reasons: outcome.reasons,
        persistence: outcome.persistence,
        reuse: outcome.reuse,
        warmup_registration_digest: warmup.digest,
        attempt_id: outcome.attempt_id,
        record_path: outcome.record_path,
        log_path: outcome.log_path,
        tail_log_path: outcome.tail_log_path,
        evidence_refs: outcome.evidence_refs,
        fingerprint_digest: outcome.fingerprint.digest,
        timeout_ms: warmup.registration.timeout_ms,
        exit_code: outcome.exit_code,
        signal: outcome.signal,
        timed_out: outcome.timed_out,
        duration_ms: outcome.duration_ms,
        cleanup: outcome.cleanup,
        output: outcome.output,
        next_step: nextStep(outcome.classification, issue, repo, check),
        ...configFields,
      },
      exitCode,
    );
  } catch (exc) {
    const code = exc instanceof ValidationOpError
      ? exc.code
      : exc instanceof UnknownError ? "warmup_unknown" : "warmup_error";
    return writeOut(
      failurePayload({
        result: "UNKNOWN",
        issue,
        repo,
        check,
        code,
        reasons: [exc instanceof Error ? exc.message : String(exc)],
        extra: {
          ...configFields,
          root_repo: target.runtimeRootRepo,
          checkout: target.checkout,
          scope_kind: target.scope.kind,
          duration_ms: Date.now() - startedAt,
          next_step: nextStep("UNKNOWN", issue, repo, check),
        },
      }),
      3,
    );
  }
}

export function registerDevWarmup(group: Command): void {
  group
    .command("warmup")
    .description("EV-05 在线依赖预热：显式登记命令单次有界执行，脱敏日志，不自动重试、不复用 PASS")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      main(cmd.args).then((code) => {
        process.exitCode = code;
      }, (exc) => {
        log(`UNKNOWN: ${exc instanceof Error ? exc.stack ?? exc.message : String(exc)}`);
        process.stdout.write(JSON.stringify({
          schema_version: WARMUP_OUTPUT_SCHEMA,
          kind: "online_dependency_warmup",
          result: "UNKNOWN",
          code: "unexpected_error",
          reasons: [exc instanceof Error ? exc.message : String(exc)],
        }, null, 2) + "\n");
        process.exitCode = 3;
      });
    });
}
