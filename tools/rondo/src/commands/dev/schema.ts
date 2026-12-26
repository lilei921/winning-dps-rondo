/**
 * dev schema —— dev / pr / analysis-merge 命令稳定机器契约（CM-1）。
 * 用法: rondo dev schema [--json] [--help]
 * stdout 仅 JSON；--help 输出用法 exit 0。
 */
import { Command } from "commander";
import { ExitSignal, markLeafExecuted } from "../../cli/output.js";
import { devHelp, devSchemaDocument, wantsHelp } from "./contract.js";

function main(argv: string[]): number {
  if (wantsHelp(argv)) {
    process.stdout.write(devHelp("dev schema"));
    return 0;
  }
  process.stdout.write(JSON.stringify(devSchemaDocument(), null, 2) + "\n");
  return 0;
}

export function registerDevSchema(group: Command): void {
  group
    .command("schema")
    .description("输出 dev/analysis-merge 命令稳定机器契约（输入/输出字段、退出码、最小示例）")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((...cbArgs: unknown[]) => {
      markLeafExecuted();
      const cmd = cbArgs[cbArgs.length - 1] as Command;
      throw new ExitSignal(main(cmd.args));
    });
}
