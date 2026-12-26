/**
 * client.ts 回归（2026-12-04，TFS 271562 探针实锤）：
 * rawRequest 必须 Buffer.concat 后整体解码——逐 chunk `data += c` 会把每个 TCP 分片
 * 独立按 UTF-8 解码，跨片的多字节字符被切成 U+FFFD（同一字段连读 10 次产出 5 种字节形态，
 * 随机污染块哈希校验/评论镜像文本）。本测试用本地 HTTP 服务把多字节字符从中间劈成两个
 * chunk 下发，钉死分片安全。
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { TfsClient } from "./client.js";

test("rawRequest：多字节字符跨 chunk 分片不产生 U+FFFD（271562 乱码根因回归）", async () => {
  const payload = JSON.stringify({ text: "逐次分析：实体解码 → 乱码排查" });
  const body = Buffer.from(payload, "utf-8");
  // 下刀点必须落在多字节字符内部（UTF-8 后续字节 10xxxxxx）
  let cut = -1;
  for (let i = 1; i < body.length - 1; i++) {
    if ((body[i] & 0xc0) === 0x80) {
      cut = i;
      break;
    }
  }
  assert.ok(cut > 0, "前提：payload 含多字节字符");

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.write(body.subarray(0, cut));
    setTimeout(() => res.end(body.subarray(cut)), 30);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const oldPat = process.env.TFS_PAT;
  const oldUrl = process.env.TFS_SERVER_URL;
  process.env.TFS_PAT = "dummy-pat-for-local-chunk-test";
  process.env.TFS_SERVER_URL = `http://127.0.0.1:${port}`;
  try {
    const client = new TfsClient();
    const res = await client.rawRequest(`http://127.0.0.1:${port}/_apis/chunk-probe`, "GET");
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, payload, "跨片多字节字符必须完整还原");
    assert.ok(!res.body.includes("�"), "不得出现 U+FFFD 替换字符");
  } finally {
    if (oldPat === undefined) delete process.env.TFS_PAT;
    else process.env.TFS_PAT = oldPat;
    if (oldUrl === undefined) delete process.env.TFS_SERVER_URL;
    else process.env.TFS_SERVER_URL = oldUrl;
    await new Promise<void>((r) => server.close(() => r()));
  }
});
