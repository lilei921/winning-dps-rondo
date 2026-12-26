/**
 * init/corepack-enable.ts — corepack enable 权限兼容层（全链引导方案 §8.9，MateBookXPro 实证）。
 *
 * 背景：公司机把 node 装在 ACL 收紧的目录（如 D:\HUAWEI\Software\ENV\nodejs），
 * 标准用户跑 corepack enable 写垫片撞 EPERM/EACCES——这不是 rondo 的错，但首屏卡死
 * 在 corepack/pnpm 节点会让整链引导不可用。本模块按序提供三种手段：
 *
 *   1. direct    常规 corepack enable（node 安装目录可写时一次过，绝大多数机器）。
 *   2. elevated  UAC 提权重试：仅交互 TTY 且非 --yes 时尝试（无人值守永不弹窗）；
 *                Start-Process -Verb RunAs 触发系统同意弹窗，-Wait -PassThru 取回真实退出码。
 *   3. user-dir  回落 corepack enable --install-directory <用户目录>：不碰 node 目录 ACL；
 *                垫片落 %LOCALAPPDATA%\multica\bin（POSIX ~/.local/bin），追加写入用户 PATH
 *                （[Environment] User 级，无需提权；不用 setx——有 1024 字符截断 PATH 的老坑）。
 *
 * 手段 2 拒绝/失败不抬错，继续手段 3；全部失败才返回 ok=false，detail 汇总各段失败原因。
 * runner 注入（默认 defaultRunner），测试用 stub 记录 argv 即可全路径覆盖，不碰真机 PATH/UAC。
 */

import path from "node:path";
import { homedir } from "node:os";
import type { Runner } from "./guide.js";

/** corepack enable 权限类失败签名（Windows EPERM / POSIX EACCES / 中英文 ACL 拒绝文案）。 */
export function isPermissionDenied(text: string): boolean {
  return /EPERM|EACCES|operation not permitted|access is denied|access denied|拒绝访问|没有权限|权限不足/i.test(text);
}

export interface EnableOutcome {
  ok: boolean;
  /** 失败原因汇总，或成功但走了非常规路径时的说明（调用方透传给 detail）。 */
  detail?: string;
  /** 垫片实际落地目录（via=user-dir 时为用户目录；其余为 null=node 安装目录）。 */
  shimDir?: string | null;
  /** 经历路径：direct / elevated / user-dir。 */
  via?: "direct" | "elevated" | "user-dir";
}

export interface EnableCompatOptions {
  /** 允许 UAC 提权重试——仅交互 TTY 且非 --yes 时为 true（无人值守/管道场景永不弹窗）。 */
  allowElevate: boolean;
  /** 用户目录回落位（测试注入 fixture；缺省 defaultUserBinDir）。 */
  userBinDir?: string;
  /** 平台（测试可注入；缺省 process.platform）。 */
  platform?: NodeJS.Platform;
}

/** 用户目录回落位：Windows=%LOCALAPPDATA%\multica\bin；POSIX=~/.local/bin。 */
export function defaultUserBinDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local"), "multica", "bin");
  }
  return path.join(homedir(), ".local", "bin");
}

/** UAC 提权重试：powershell Start-Process -Verb RunAs -Wait；拒绝/失败返回 ok=false（调用方回落）。 */
async function elevatedEnable(cp: string, runner: Runner): Promise<{ ok: boolean }> {
  // 内层 powershell（提权后跑 corepack enable）：单引号串内 '' 转义；exit $LASTEXITCODE 透传真实退出码。
  const inner = `& '${cp.replace(/'/g, "''")}' enable; exit $LASTEXITCODE`;
  // 外层 -NonInteractive 不影响 UAC 弹窗（弹窗走 shell，不走控制台输入）。
  // Start-Process 弹窗被拒时抛异常 → 非零退出 → 判失败走用户目录回落。
  const script =
    `$p = Start-Process powershell -ArgumentList '-NoProfile','-Command','${inner.replace(/'/g, "''")}' ` +
    `-Verb RunAs -Wait -PassThru; if ($null -eq $p) { exit 1 }; exit $p.ExitCode`;
  const r = await runner("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 120000 });
  return { ok: r.ok };
}

/** 用户 PATH 追加（Windows）：[Environment] User 级写 HKCU\Environment，标准用户可写、立即对新进程生效。 */
async function persistUserPath(dir: string, runner: Runner): Promise<void> {
  const d = dir.replace(/'/g, "''");
  // 不用 setx（1024 字符截断 PATH 的老坑）。注意 SetEnvironmentVariable 会把 REG_EXPAND_SZ
  // 展开写回为 REG_SZ——用户 PATH 里若罕见地含 %VAR% 引用会被固化（主流装机工具同行为，留痕于此）。
  const script =
    `$u = [Environment]::GetEnvironmentVariable('Path','User'); if ($null -eq $u) { $u = '' }; ` +
    `if (($u -split ';') -notcontains '${d}') { ` +
    `if ($u.Length -gt 0) { [Environment]::SetEnvironmentVariable('Path', $u + ';${d}', 'User') } ` +
    `else { [Environment]::SetEnvironmentVariable('Path', '${d}', 'User') } }`;
  await runner("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 30000 });
}

/**
 * corepack enable 权限兼容入口：direct → elevated（可选）→ user-dir。
 * 返回值 detail 语义：失败=各段原因汇总；成功且 via!=='direct'=非常规路径说明（含新垫片目录提示）。
 */
export async function corepackEnableCompat(
  cp: string,
  baseEnv: NodeJS.ProcessEnv | undefined,
  runner: Runner,
  opts: EnableCompatOptions,
): Promise<EnableOutcome> {
  const platform = opts.platform ?? process.platform;
  const userBinDir = opts.userBinDir ?? defaultUserBinDir(platform);

  const direct = await runner(cp, ["enable"], { env: baseEnv, timeoutMs: 30000 });
  if (direct.ok) return { ok: true, via: "direct", shimDir: null };

  const errText = `${direct.stderr}\n${direct.stdout}`.trim();
  if (!isPermissionDenied(errText)) {
    return { ok: false, detail: `corepack enable 失败：${errText.slice(0, 300)}` };
  }

  if (opts.allowElevate && platform === "win32") {
    const el = await elevatedEnable(cp, runner);
    if (el.ok) {
      return { ok: true, via: "elevated", shimDir: null, detail: "写入 node 目录需管理员权限，已 UAC 提权重试成功" };
    }
    // 拒绝/失败不抬错，继续用户目录回落
  }

  const fb = await runner(cp, ["enable", "--install-directory", userBinDir], { env: baseEnv, timeoutMs: 30000 });
  if (!fb.ok) {
    const fbText = `${fb.stderr}\n${fb.stdout}`.trim();
    const elevatedNote = opts.allowElevate && platform === "win32" ? "UAC 提权被拒/失败；" : "";
    return {
      ok: false,
      detail:
        `corepack enable 权限不足（${errText.slice(0, 200)}）；${elevatedNote}` +
        `用户目录回落也失败：${fbText.slice(0, 200)}`,
    };
  }

  // 回落成功：垫片就位。调用方须把 shimDir prepend 进本进程 PATH，同链后续回读/探测才找得到 pnpm。
  if (platform === "win32") {
    await persistUserPath(userBinDir, runner);
  }
  const persistNote = platform === "win32" ? "（已追加用户 PATH，新开终端生效）" : "（请把该目录加入 PATH）";
  return {
    ok: true,
    via: "user-dir",
    shimDir: userBinDir,
    detail: `node 安装目录不可写，已回落用户目录：${userBinDir}${persistNote}`,
  };
}
