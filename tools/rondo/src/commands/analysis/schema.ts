/**
 * analysis schema —— 稳定机器契约（AN-1）：字段、模板、metadata 键与命名规则。
 * 用法: rondo analysis schema [--section <name>] [--json] [--help]
 * `--section <name>` 只输出顶层小节（如 triage_schema / intake_schema / facts_schema / commands），
 * 供准入等按需读取；省略输出完整文档。stdout 仅 JSON；用法错误 stderr exit 64。
 */
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { helpText, wantsHelp, analysisSchemaDocument } from "./contract.js";

export type SchemaSectionResult =
  | { ok: true; value: unknown }
  | { ok: false; available: string[] };

export function resolveSchemaSection(
  doc: Record<string, unknown>,
  section: string,
): SchemaSectionResult {
  if (Object.prototype.hasOwnProperty.call(doc, section)) {
    return { ok: true, value: doc[section] };
  }
  return { ok: false, available: Object.keys(doc) };
}

function parseSectionArg(argv: readonly string[]): { ok: true; section?: string } | { ok: false; message: string } {
  let section: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg !== "--section") continue;
    if (section !== undefined) return { ok: false, message: "--section 只能指定一次" };
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      return { ok: false, message: "--section 需要非空 section 名" };
    }
    const trimmed = next.trim();
    if (!trimmed) return { ok: false, message: "--section 需要非空 section 名" };
    section = trimmed;
    i++;
  }
  return section === undefined ? { ok: true } : { ok: true, section };
}

export function main(argv: string[]): number {
  if (wantsHelp(argv)) {
    process.stdout.write(helpText("analysis schema"));
    return 0;
  }
  const parsed = parseSectionArg(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.message}\n${helpText("analysis schema")}`);
    return 64;
  }
  const doc = analysisSchemaDocument() as Record<string, unknown>;
  if (parsed.section !== undefined) {
    const resolved = resolveSchemaSection(doc, parsed.section);
    if (!resolved.ok) {
      process.stderr.write(
        `未知 section: ${parsed.section}；可用: ${resolved.available.join(", ")}\n${helpText("analysis schema")}`,
      );
      return 64;
    }
    process.stdout.write(JSON.stringify(resolved.value) + "\n");
    return 0;
  }
  process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
  return 0;
}

export function registerAnalysisSchema(group: Command): void {
  group
    .command("schema")
    .description("输出 Analysis facts 稳定机器契约（JSON Schema / 模板 / 字段 / 退出码；--section 按需取小节）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
