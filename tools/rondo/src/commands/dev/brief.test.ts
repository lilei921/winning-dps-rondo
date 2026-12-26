import test from "node:test";
import assert from "node:assert/strict";

import { compactBriefPayload, parseTaskLines } from "./brief.js";

test("parseTaskLines：解析 checkbox 任务清单（含 [x]/[X] 勾选与点号编号）", () => {
  const content = [
    "# Tasks",
    "",
    "- [ ] 1.1 初始化配置",
    "- [x] 1.2：完成接口",
    "- [X] 2.1.3 build",
    "* [ ] 3 无描述",
    "- [ ] 非编号任务",
    "- [ ]1.4 缺空格",
  ].join("\r\n");
  const out = parseTaskLines(content);
  assert.deepEqual(out, [
    { ref: "1.1", checked: false, text: "初始化配置" },
    { ref: "1.2", checked: true, text: "：完成接口" },
    { ref: "2.1.3", checked: true, text: "build" },
    { ref: "3", checked: false, text: "无描述" },
  ]);
});

test("compactBriefPayload：去除 templates/references，保留 next_commands 与其他事实", () => {
  const compact = compactBriefPayload({
    result: "PASS", issue: "MULT-9", next_commands: { dev_finish: "rondo dev finish" },
    templates: { a: 1 }, references: { b: 2 }, repos: [],
  });
  assert.equal(compact.compact, true);
  assert.deepEqual(compact.omitted_fields, ["templates", "references"]);
  assert.equal("templates" in compact, false);
  assert.equal("references" in compact, false);
  assert.equal((compact.next_commands as Record<string, string>).dev_finish, "rondo dev finish");
  assert.equal(compact.result, "PASS");
});
