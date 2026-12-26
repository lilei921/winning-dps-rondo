/**
 * analysis template —— 输出可直接填写的最小 facts 与 OpenSpec 工件骨架（AN-1）。
 * 用法: rondo analysis template [--change-kind corrective|intentional] [--change-ref <id>]
 *          [--module <module>] [--tfs-id <id>] [--help]
 * 省略 --change-ref 时由确定性命名规则生成；stdout 仅 JSON。
 */
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { parseFlags } from "../../cli/chain.js";
import { CHANGE_KINDS, type ChangeKind } from "./change-schema.js";
import {
  ANALYSIS_FACTS_SCHEMA_VERSION,
  helpText,
  suggestChangeRef,
  templateArtifacts,
  templateCanonicalPaths,
  templateFacts,
  templateOpenSpecCommands,
  wantsHelp,
} from "./contract.js";

const USAGE = helpText("analysis template");

function main(argv: string[]): number {
  if (wantsHelp(argv)) {
    process.stdout.write(USAGE);
    return 0;
  }
  const { values } = parseFlags(argv);
  const kindRaw = values["change-kind"] ?? "corrective";
  if (!(CHANGE_KINDS as readonly string[]).includes(kindRaw)) {
    process.stderr.write(`${USAGE}错误: --change-kind 仅支持 corrective|intentional\n`);
    return 64;
  }
  const changeKind = kindRaw as ChangeKind;
  let changeRef: string;
  try {
    if (values["change-ref"] !== undefined) {
      changeRef = values["change-ref"];
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(changeRef) || changeRef === "." || changeRef === "..") {
        throw new Error("--change-ref 必须是稳定 Change ID（不含路径分隔符）");
      }
    } else {
      changeRef = suggestChangeRef({
        module: values.module ?? "change",
        changeKind,
        tfsId: values["tfs-id"] ?? "0000",
      });
    }
  } catch (exc) {
    process.stderr.write(`${USAGE}错误: ${exc instanceof Error ? exc.message : String(exc)}\n`);
    return 64;
  }
  const artifacts = templateArtifacts(changeKind, changeRef);
  const payload = {
    result: "PASS",
    schema_version: ANALYSIS_FACTS_SCHEMA_VERSION,
    change_kind: changeKind,
    change_ref: changeRef,
    facts: templateFacts(changeKind, changeRef),
    artifacts,
    required_artifacts: Object.keys(artifacts),
    canonical_paths: templateCanonicalPaths(changeRef),
    openspec_commands: templateOpenSpecCommands(changeKind, changeRef),
    replace: [
      "facts 中的占位说明、change_ref 与 conclusion 六字段按实际分析填写",
      "intentional 的 ai_review.verdict=NEEDS_REVISION 为安全占位；专业复核通过后改 APPROVED 再 stage/Gate",
      "artifacts 只是完整骨架，按实际证据与任务补全；不适用文件（如 design.md/spec）按 Schema 规则省略；OpenSpec 与 Gate 校验语义不变",
    ],
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  return 0;
}

export function registerAnalysisTemplate(group: Command): void {
  group
    .command("template")
    .description("输出最小 facts 与 OpenSpec 工件骨架（change_ref 支持确定性命名）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
