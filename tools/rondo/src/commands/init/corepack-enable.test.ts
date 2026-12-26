/**
 * corepack-enable.test.ts — corepack enable 权限兼容层（§8.9）单测。
 *
 * runner 全注入（stub 记录 argv 并按谓词给剧本），不碰真机 PATH/UAC/注册表：
 *   MateBookXPro 实证场景 = 假 corepack 对裸 enable 吐 EPERM，断言三选分支的调用序列与回传语义。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";
import type { Runner } from "./guide.js";
import { corepackEnableCompat, defaultUserBinDir, isPermissionDenied } from "./corepack-enable.js";

interface Call { cmd: string; args: string[] }

/** 剧本 stub：handlers 自前而后首个谓词命中者出结果；均未命中默认 ok。 */
function stubRunner(handlers: Array<{ when: (c: Call) => boolean; result: Partial<{ ok: boolean; code: number | null; stdout: string; stderr: string }> }>) {
  const calls: Call[] = [];
  const runner: Runner = async (cmd, args) => {
    const call = { cmd, args };
    calls.push(call);
    const h = handlers.find((x) => x.when(call));
    const r = h?.result ?? {};
    return { ok: r.ok ?? true, code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { calls, runner };
}

const EPERM = "Internal Error: EPERM: operation not permitted, open 'D:\\HUAWEI\\Software\\ENV\\nodejs\\pnpm'";
const USER_DIR = "C:\\Users\\someone\\AppData\\Local\\multica\\bin";
const OPTS = { allowElevate: false, userBinDir: USER_DIR, platform: "win32" as const };

const isPowershell = (c: Call) => c.cmd === "powershell";
const isEnable = (c: Call) => c.args[0] === "enable" && !c.args.includes("--install-directory");
const isEnableFallback = (c: Call) => c.args[0] === "enable" && c.args.includes("--install-directory");

test("direct：常规 enable 一次过，不触发提权/回落/PATH 写入", async () => {
  const { calls, runner } = stubRunner([]);
  const out = await corepackEnableCompat("corepack", undefined, runner, OPTS);
  assert.equal(out.ok, true);
  assert.equal(out.via, "direct");
  assert.equal(out.shimDir, null);
  assert.equal(out.detail, undefined);
  assert.deepEqual(calls.map((c) => c.cmd), ["corepack"]);
});

test("EPERM 且禁提权：直接回落 --install-directory 用户目录 + 写用户 PATH", async () => {
  const { calls, runner } = stubRunner([
    { when: isEnable, result: { ok: false, code: 1, stderr: EPERM } },
  ]);
  const out = await corepackEnableCompat("corepack", undefined, runner, OPTS);
  assert.equal(out.ok, true);
  assert.equal(out.via, "user-dir");
  assert.equal(out.shimDir, USER_DIR);
  assert.match(out.detail ?? "", /回落用户目录/);
  const kinds = calls.map((c) => (isEnableFallback(c) ? "fb" : isPowershell(c) ? "ps" : "enable"));
  assert.deepEqual(kinds, ["enable", "fb", "ps"], "回落成功后才持久化用户 PATH");
  const fb = calls.find(isEnableFallback)!;
  assert.equal(fb.args[fb.args.indexOf("--install-directory") + 1], USER_DIR);
  const ps = calls.find(isPowershell)!;
  const script = ps.args[ps.args.indexOf("-Command") + 1];
  assert.match(script, /SetEnvironmentVariable\('Path'/);
  assert.ok(script.includes(USER_DIR), "PATH 写入脚本须含回落目录");
  assert.match(script, /notcontains/, "已含目录时须幂等跳过");
});

test("EPERM 且允许提权：先 UAC（-Verb RunAs -Wait），成功则不再回落", async () => {
  const { calls, runner } = stubRunner([
    { when: isEnable, result: { ok: false, code: 1, stderr: EPERM } },
  ]);
  const out = await corepackEnableCompat("corepack", undefined, runner, { ...OPTS, allowElevate: true });
  assert.equal(out.ok, true);
  assert.equal(out.via, "elevated");
  assert.equal(out.shimDir, null);
  assert.match(out.detail ?? "", /UAC/);
  const kinds = calls.map((c) => (isPowershell(c) && /RunAs/.test(c.args.join(" ")) ? "uac" : isEnable(c) ? "enable" : "other"));
  assert.deepEqual(kinds, ["enable", "uac"]);
  const uac = calls[1];
  assert.ok(uac.args.join(" ").includes("-Verb RunAs"));
  assert.ok(uac.args.join(" ").includes("-Wait"));
});

test("UAC 被拒后仍回落用户目录（不抬死），detail 提示经历了提权", async () => {
  const { calls, runner } = stubRunner([
    { when: isEnable, result: { ok: false, code: 1, stderr: EPERM } },
    { when: (c) => isPowershell(c) && /RunAs/.test(c.args.join(" ")), result: { ok: false, code: 1, stderr: "canceled by user" } },
  ]);
  const out = await corepackEnableCompat("corepack", undefined, runner, { ...OPTS, allowElevate: true });
  assert.equal(out.ok, true);
  assert.equal(out.via, "user-dir");
  const uac = calls.find((c) => isPowershell(c) && /RunAs/.test(c.args.join(" ")));
  assert.ok(uac, "拒绝后仍应走过 UAC 尝试");
  assert.ok(calls.some(isEnableFallback));
});

test("非权限错误（网络类）不触发提权/回落，原样失败", async () => {
  const { calls, runner } = stubRunner([
    { when: isEnable, result: { ok: false, code: 1, stderr: "Error: getaddrinfo ENOTFOUND nexus.example" } },
  ]);
  const out = await corepackEnableCompat("corepack", undefined, runner, { ...OPTS, allowElevate: true });
  assert.equal(out.ok, false);
  assert.match(out.detail ?? "", /ENOTFOUND/);
  assert.equal(calls.length, 1, "网络错误不得进入权限兼容分支");
});

test("全失败：EPERM + UAC 拒 + 回落也失败 → detail 汇总三段原因", async () => {
  const { calls, runner } = stubRunner([
    { when: isEnable, result: { ok: false, code: 1, stderr: EPERM } },
    { when: (c) => isPowershell(c) && /RunAs/.test(c.args.join(" ")), result: { ok: false, code: 1, stderr: "denied" } },
    { when: isEnableFallback, result: { ok: false, code: 1, stderr: "no space" } },
  ]);
  const out = await corepackEnableCompat("corepack", undefined, runner, { ...OPTS, allowElevate: true });
  assert.equal(out.ok, false);
  assert.match(out.detail ?? "", /EPERM/);
  assert.match(out.detail ?? "", /提权被拒/);
  assert.match(out.detail ?? "", /回落也失败/);
  assert.equal(calls.some((c) => isPowershell(c) && /SetEnvironmentVariable/.test(c.args.join(" "))), false, "回落失败不写 PATH");
});

test("POSIX：EPERM 回落 ~/.local/bin 不写注册表 PATH（无 powershell 持久化）", async () => {
  const posixDir = "/home/someone/.local/bin";
  const { calls, runner } = stubRunner([{ when: isEnable, result: { ok: false, code: 1, stderr: "EACCES: permission denied, open '/usr/local/bin/pnpm'" } }]);
  const out = await corepackEnableCompat("corepack", undefined, runner, { allowElevate: false, userBinDir: posixDir, platform: "linux" });
  assert.equal(out.ok, true);
  assert.equal(out.via, "user-dir");
  assert.equal(out.shimDir, posixDir);
  assert.equal(calls.some(isPowershell), false);
  assert.match(out.detail ?? "", /加入 PATH/);
});

test("defaultUserBinDir：Windows 走 LOCALAPPDATA，POSIX 走 <home>/.local/bin", () => {
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = "C:\\Users\\x\\AppData\\Local";
  try {
    assert.equal(defaultUserBinDir("win32"), "C:\\Users\\x\\AppData\\Local\\multica\\bin");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
  }
  // 注意 homedir() 永远返回真实平台的 home——POSIX 分支只保证拼到 <home>/.local/bin
  assert.equal(defaultUserBinDir("linux"), path.join(homedir(), ".local", "bin"));
});

test("isPermissionDenied：权限签名命中，普通错误不命中", () => {
  for (const s of [EPERM, "EACCES: permission denied", "Access is denied.", "Error: 拒绝访问。"]) {
    assert.equal(isPermissionDenied(s), true, s);
  }
  for (const s of ["ENOTFOUND", "ETIMEDOUT", "checksum mismatch", ""]) {
    assert.equal(isPermissionDenied(s), false, s);
  }
});
