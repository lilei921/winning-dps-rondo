/**
 * commands/dev/validate.ts — M4 可选验证 Runner CLI（dev-validate/v1）。
 *
 * 只执行 repo-registry `validation` overlay 中已静态登记的 argv；按登记预算单次执行，
 * 记录脱敏日志与 validation-record/v1，同一 Run/worktree/指纹下仅严格复用有效 PASS。
 * stdin/额外参数/命令字符串均不接受；不写 Multica/TFS/Issue Metadata/Evidence/远端 Git；
 * 不接入 dev start/finish/check-completion/Delivery 默认关键路径。
 *
 * 用法: rondo dev validate --issue <KEY> --repo <repo_key> --check <lint|build|compile|test>
 *        [--config <repo-registry.json>] [--root-repo <path>] [--help]
 * 退出码：0 PASS / 2 FAIL / 3 UNKNOWN / 64 用法错误。stdout 仅 JSON，诊断走 stderr。
 */

import { Command } from "commander";
import { UnknownError } from "../../cli/errors.js";
import { logLine as log, markLeafExecuted } from "../../cli/output.js";
import { resolveValidationRegistration } from "../../clients/validation-config.js";
import { ValidationOpError } from "./validation-fingerprint.js";
import {
  parseValidationCli,
  resolveValidationBase,
  resolveValidationCheckout,
} from "./validation-cli.js";
import { runValidationAttempt } from "./validation-runner.js";

export const VALIDATION_OUTPUT_SCHEMA = "dev-validate/v1";

const USAGE =
  "用法: rondo dev validate --issue <KEY> --repo <repo_key> --check <lint|build|compile|test>\n" +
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
    schema_version: VALIDATION_OUTPUT_SCHEMA,
    result: input.result,
    issue: input.issue,
    repo: input.repo,
    check: input.check,
    code: input.code,
    reasons: input.reasons,
    ...(input.extra ?? {}),
  };
}

async function main(argv: string[]): Promise<number> {
  const startedAt = Date.now();
  const parsed = parseValidationCli(argv, USAGE, "dev validate");
  if (parsed.kind === "exit") {
    if (parsed.stdout) process.stdout.write(parsed.stdout);
    if (parsed.stderr) process.stderr.write(parsed.stderr);
    return parsed.code;
  }
  const { issue, repo, check } = parsed.args;

  // 1. 配置、仓库项、登记（validation-config 唯一 Owner）与运行时目标。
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
  const registration = resolveValidationRegistration(base.entry, repo, check);
  if (!registration.ok) {
    return writeOut(
      failurePayload({
        result: "FAIL",
        issue,
        repo,
        check,
        code: registration.code,
        reasons: [registration.reason],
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

  // 2. 单次执行或同 Run 严格复用。
  try {
    const outcome = await runValidationAttempt({
      issue,
      repo,
      check,
      registration: registration.registration,
      registrationDigest: registration.digest,
      scope: target.scope,
      checkout: target.checkout,
      worktree: target.worktree,
    });
    const exitCode = outcome.classification === "PASS" ? 0 : outcome.classification === "FAIL" ? 2 : 3;
    log(
      `dev validate ${repo}/${check}: ${outcome.classification} (${outcome.code}) ` +
        `execution=${outcome.execution} attempt=${outcome.attempt_id} record=${outcome.record_path}`,
    );
    return writeOut(
      {
        schema_version: VALIDATION_OUTPUT_SCHEMA,
        result: outcome.classification,
        issue,
        repo,
        check,
        execution: outcome.execution,
        code: outcome.code,
        reasons: outcome.reasons,
        persistence: outcome.persistence,
        reuse: outcome.reuse,
        attempt_id: outcome.attempt_id,
        record_path: outcome.record_path,
        log_path: outcome.log_path,
        tail_log_path: outcome.tail_log_path,
        evidence_refs: outcome.evidence_refs,
        fingerprint_digest: outcome.fingerprint.digest,
        exit_code: outcome.exit_code,
        signal: outcome.signal,
        timed_out: outcome.timed_out,
        duration_ms: outcome.duration_ms,
        cleanup: outcome.cleanup,
        output: outcome.output,
        ...configFields,
      },
      exitCode,
    );
  } catch (exc) {
    const code = exc instanceof ValidationOpError
      ? exc.code
      : exc instanceof UnknownError ? "validation_unknown" : "validation_error";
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
        },
      }),
      3,
    );
  }
}

export function registerDevValidate(group: Command): void {
  group
    .command("validate")
    .description("可选验证 Runner：执行已登记静态检查命令，日志脱敏有界，同 Run/指纹严格复用 PASS")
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
          schema_version: VALIDATION_OUTPUT_SCHEMA,
          result: "UNKNOWN",
          code: "unexpected_error",
          reasons: [exc instanceof Error ? exc.message : String(exc)],
        }, null, 2) + "\n");
        process.exitCode = 3;
      });
    });
}
