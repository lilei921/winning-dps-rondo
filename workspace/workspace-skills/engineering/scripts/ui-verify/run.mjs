#!/usr/bin/env node
// ui-verify/run.mjs — generic single-entry Ego UI verification runner.
//
// Usage:
//   node <engineering-skill>/scripts/ui-verify/run.mjs --spec <spec.json> \
//     --ego-server-name <name> [--serve-dir <dist> | --base-url <url>] \
//     [--branch <label>] [--commit <sha>] [--out-dir <dir>] \
//     [--mode positive|negative] [--negative-fault <name>] \
//     [--timeout-ms <ms>] [--max-retries <0|1>] \
//     [--ego-bin <path>] [--allow-host <h1,h2>] [--help]
//
// Notes:
//   - No business page/route/selector/mock/endpoint knowledge lives here.
//   - Spec is pure declarative JSON validated by helpers/spec-validator.mjs.
//   - Only localhost/127.0.0.1 (or explicit allowHosts) are permitted.
//   - stdout is a single-line JSON verdict; detailed logs/evidence stay in outDir.
//   - Infrastructure ERROR retries at most once; assertion FAIL is never retried.
//   - Negative mode requires the failed scenario set to match the declared fault,
//     otherwise the run is ERROR (exit 2), never PASS.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateSpecText, SpecValidationError } from "./helpers/spec-validator.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_MODULE_PATH = path.join(HERE, "engine.ego.mjs");
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];
const FALLBACK_EGO_BINS = [
  "C:/Program Files/Citro Labs/ego lite/Application/Current/ego-browser.exe",
  path.join(process.env.ProgramFiles || "C:/Program Files", "Citro Labs", "ego lite", "Application", "Current", "ego-browser.exe"),
];
const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/@:+-]+$/;
const COMMIT_RE = /^[0-9a-fA-F]{7,64}$/;
const HOST_RE = /^[A-Za-z0-9.-]+$/;
const posix = (p) => String(p).replace(/\\/g, "/");

function usage() {
  return [
    "ui-verify/run.mjs — generic declarative Ego UI verification runner",
    "",
    "Required:",
    "  --spec <file>             Task-level declarative ui-verify spec JSON",
    "  --ego-server-name <name>  Host-managed isolated Ego service name (1-64 [A-Za-z0-9._-])",
    "",
    "Options:",
    "  --serve-dir <dir>         Serve a built dist directory on 127.0.0.1 at baseUrl",
    "  --base-url <url>          Local http(s) target URL (default: spec.baseUrl)",
    "  --branch <label>          Actual frontend branch label written to report only",
    "  --commit <sha>            Actual commit SHA written to report only (no git calls)",
    "  --out-dir <dir>           Evidence directory (report.json/verify.log/screenshots/)",
    "  --mode <positive|negative>  Default positive; negative requires expected failure set",
    "  --negative-fault <name>   Declared fault name (required in negative mode)",
    "  --timeout-ms <ms>         Per-attempt timeout 10000..300000 (default 120000)",
    "  --max-retries <0|1>       Infra ERROR retry count (default 1)",
    "  --ego-bin <path>          ego-browser executable (default PATH, then install dir)",
    "  --allow-host <h1,h2>      Extra allowed hostnames (default localhost only)",
    "  --help                    Show this help",
    "",
    "Output: one JSON line on stdout. Exit codes: 0 PASS, 1 FAIL, 2 ERROR.",
    "",
  ].join("\n");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function valueError(message) {
  emit({ verdict: "ERROR", error: message, reportPath: null });
  return 2;
}

function parseArgs(argv) {
  const out = {};
  const valueOpts = new Set([
    "--spec",
    "--serve-dir",
    "--base-url",
    "--branch",
    "--commit",
    "--out-dir",
    "--out",
    "--mode",
    "--negative-fault",
    "--timeout-ms",
    "--max-retries",
    "--ego-bin",
    "--ego-server-name",
    "--allow-host",
    "--allow-hosts",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { out.help = true; continue; }
    if (a.startsWith("--")) {
      let key = a;
      let val;
      const eq = a.indexOf("=");
      if (eq > 0) {
        key = a.slice(0, eq);
        val = a.slice(eq + 1);
      }
      if (!valueOpts.has(key)) throw new Error(`unknown option: ${key}`);
      if (val === undefined) val = argv[++i];
      if (val === undefined) throw new Error(`missing value for ${key}`);
      const dest = key === "--allow-hosts" ? "--allow-host" : key === "--out" ? "--out-dir" : key;
      out[dest.slice(2)] = val;
      continue;
    }
    throw new Error(`unexpected positional argument: ${a}`);
  }
  return out;
}

function parseAllowHosts(raw) {
  if (raw === undefined) return [];
  const list = String(raw).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const out = [];
  for (const h of list) {
    if (!h || h.length > 253 || !HOST_RE.test(h)) throw new Error(`invalid --allow-host entry: ${h.slice(0, 60)}`);
    if (!out.includes(h)) out.push(h);
  }
  return out;
}

function validateBaseUrl(raw, allowHosts) {
  let u;
  try { u = new URL(String(raw)); } catch (e) { throw new Error("invalid base URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("base URL must be http(s)");
  if (u.username || u.password) throw new Error("base URL must not contain credentials");
  if (u.search || u.hash) throw new Error("base URL must not contain query or hash");
  const allowed = new Set(LOCAL_HOSTS.concat(allowHosts || []));
  const host = u.hostname.toLowerCase();
  if (!allowed.has(host)) throw new Error(`base URL host not allowed (localhost only by default): ${host}`);
  if (!u.pathname.endsWith("/")) u.pathname = u.pathname + "/";
  return u;
}

function resolveEgoBin(requested, log) {
  const req = String(requested || "ego-browser");
  const candidates = [];
  if (req.includes("/") || req.includes("\\")) {
    candidates.push(req);
  } else {
    candidates.push(req);
    for (const fb of FALLBACK_EGO_BINS) if (!candidates.includes(fb)) candidates.push(fb);
  }
  const tried = [];
  for (const c of candidates) {
    if (c.includes("/") || c.includes("\\")) {
      if (!fs.existsSync(c)) { tried.push({ bin: c, ok: false, reason: "not found" }); continue; }
    }
    try {
      const r = spawnSync(c, ["--version"], { encoding: "utf8", timeout: 8000, windowsHide: true });
      const ok = !!r && !r.error && ((r.stdout || "").length > 0 || (r.stderr || "").length > 0 || r.status === 0);
      tried.push({ bin: c, ok, reason: r && r.error ? String(r.error.code || r.error.message) : `status=${r && r.status}` });
      if (ok) return { bin: c, tried };
    } catch (e) {
      tried.push({ bin: c, ok: false, reason: String((e && e.message) || e).slice(0, 80) });
    }
  }
  log(`ego-browser not resolved; tried=${JSON.stringify(tried)}`);
  return { bin: null, tried };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

function startStaticServer({ serveDir, baseUrl, serverLogPath }) {
  const u = new URL(baseUrl);
  if (u.protocol !== "http:") throw new Error("--serve-dir requires an http base URL");
  if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error("--serve-dir requires 127.0.0.1/localhost base URL");
  const port = Number(u.port || 80);
  const basePath = u.pathname.endsWith("/") ? u.pathname : u.pathname + "/";
  const root = fs.realpathSync(path.resolve(serveDir));
  if (!fs.existsSync(path.join(root, "index.html"))) throw new Error(`serve dir has no index.html: ${root}`);
  const logLine = (s) => {
    try { fs.appendFileSync(serverLogPath, `[${new Date().toISOString()}] ${s}\n`); } catch (e) {}
  };
  logLine(`static server init root=${posix(root)} basePath=${basePath} port=${port}`);
  const server = http.createServer((req, res) => {
    let urlPath = "/";
    try {
      const ru = new URL(req.url, "http://127.0.0.1");
      urlPath = decodeURIComponent(ru.pathname);
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("method not allowed");
        logLine(`${req.method} ${urlPath} 405`);
        return;
      }
      if (!urlPath.startsWith(basePath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("not found");
        logLine(`${req.method} ${urlPath} 404`);
        return;
      }
      let rel = urlPath.slice(basePath.length);
      if (rel === "" || rel.endsWith("/")) rel += "index.html";
      const abs = path.resolve(root, rel);
      if (abs !== root && !abs.startsWith(root + path.sep)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("forbidden");
        logLine(`${req.method} ${urlPath} 403`);
        return;
      }
      let file = abs;
      let fallbackFlag = "";
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        if (path.extname(rel) !== "") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("not found");
          logLine(`${req.method} ${urlPath} 404`);
          return;
        }
        file = path.join(root, "index.html");
        if (rel !== "index.html") fallbackFlag = " SPA-FALLBACK";
      }
      const stat = fs.statSync(file);
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Content-Length": stat.size,
        "Cache-Control": "no-store",
      });
      logLine(`${req.method} ${urlPath} 200 bytes=${stat.size}${fallbackFlag}`);
      if (req.method === "HEAD") { res.end(); return; }
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      try {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("server error");
      } catch (e2) {}
      logLine(`${req.method} ${urlPath} 500 ${String((e && e.message) || e).slice(0, 120)}`);
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve({
        server,
        port,
        basePath,
        root,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function killTree(child) {
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 15000 });
    } else {
      child.kill("SIGKILL");
    }
  } catch (e) {}
}

function withServerName(serverName, args) {
  return [`--ego-server-name=${serverName}`, ...args];
}

function cleanupSpace(egoBin, spaceName, outDir, serverName) {
  const cleanSession = `uiv-clean-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
  const code = `try {
  const NAME = ${JSON.stringify(spaceName)};
  const spaces = await listTaskSpaces();
  const list = Array.isArray(spaces) ? spaces : [];
  const hit = list.find((s) => {
    if (!s) return false;
    const n = (typeof s === "string") ? s : (s.name || s.id || "");
    return n === NAME || String(n).indexOf(NAME) >= 0;
  });
  if (hit) {
    const n = (typeof hit === "string") ? hit : (hit.name || hit.id || NAME);
    const t = await useTaskSpace(n);
    try { await t.finish({ keep: [] }); } catch (e) {}
    process.stdout.write("cleanup:closed");
  } else {
    process.stdout.write("cleanup:none");
  }
} catch (e) {
  process.stdout.write("cleanup:err:" + String((e && e.message) || e).slice(0, 120));
}
process.exit(0);`;
  try {
    const r = spawnSync(egoBin, withServerName(serverName, ["nodejs", "--session", cleanSession, "--timeout-ms", "20000", "-e", code]), {
      encoding: "utf8",
      timeout: 25000,
      windowsHide: true,
      cwd: outDir,
    });
    const combined = String((r && r.stdout) || "") + "\n" + String((r && r.stderr) || "");
    const m = combined.match(/cleanup:(closed|none|err:[^\r\n]*)/);
    const line = m ? m[0].trim() : "";
    const errLine = (r && r.error) ? String(r.error.message || r.error) : "";
    return { status: r && r.status, line, errLine };
  } catch (e) {
    return { status: null, line: "", errLine: String((e && e.message) || e).slice(0, 120) };
  }
}

function scanTextForLeaks(text, secrets, label) {
  const reasons = [];
  const raw = String(text || "");
  for (let i = 0; i < secrets.length; i++) {
    const s = secrets[i];
    if (s && s.length >= 4 && raw.indexOf(s) >= 0) reasons.push(`${label}:secret-${i + 1}`);
  }
  if (/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/i.test(raw)) reasons.push(`${label}:bearer-like`);
  if (/\b(?:mul_|mcn_|pat_)[A-Za-z0-9_-]{6,}/.test(raw)) reasons.push(`${label}:token-prefix-like`);
  if (/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(raw)) reasons.push(`${label}:jwt-like`);
  return reasons;
}

function scanEvidenceForLeaks(files, secrets) {
  const reasons = [];
  for (const [file, label] of files) {
    try {
      if (!file || !fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, "utf8");
      reasons.push(...scanTextForLeaks(raw, secrets, label));
    } catch (e) {
      reasons.push(`${label}:scan-error`);
    }
  }
  return reasons;
}

function cleanScreenshots(dir) {
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.toLowerCase().endsWith(".png")) {
        try { fs.unlinkSync(path.join(dir, f)); } catch (e) {}
      }
    }
  } catch (e) {}
}

function resetEvidenceDir(outDir, files) {
  fs.mkdirSync(files.screenshotsDir, { recursive: true });
  for (const [p] of [[files.reportPath], [files.logPath], [files.serverLogPath], [files.effectiveSpecPath]]) {
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
  }
  try {
    for (const f of fs.readdirSync(outDir)) {
      if (/^ego-attempt-\d+\.log$/.test(f) || /^report\.attempt-\d+\.json$/.test(f)) {
        try { fs.unlinkSync(path.join(outDir, f)); } catch (e) {}
      }
    }
  } catch (e) {}
  cleanScreenshots(files.screenshotsDir);
}

function validRunnerReport(report, expected) {
  if (!report || typeof report !== "object" || Array.isArray(report)) return false;
  if (report.schemaVersion !== 1) return false;
  if (report.runId !== expected.runId) return false;
  if (report.specId !== expected.specId) return false;
  if (report.specHash !== expected.specHash) return false;
  if (report.verdict !== "PASS" && report.verdict !== "FAIL" && report.verdict !== "ERROR") return false;
  if (!Array.isArray(report.failedScenarios) || !Array.isArray(report.scenarios)) return false;
  if (!report.finish || typeof report.finish !== "object") return false;
  if (!report.requests || typeof report.requests !== "object") return false;
  if (!Array.isArray(report.screenshots)) return false;
  return true;
}

function writeJsonAtomic(filePath, obj) {
  const tmp = filePath + ".tmp-meta";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

async function main() {
  const t0 = Date.now();
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    return valueError(String((e && e.message) || e));
  }
  if (args.help) {
    process.stdout.write(usage());
    return 0;
  }

  // ---------- required/CLI option validation ----------
  if (!args.spec || !String(args.spec).trim()) return valueError("missing --spec");
  const mode = args.mode === undefined ? "positive" : String(args.mode);
  if (mode !== "positive" && mode !== "negative") return valueError("--mode must be positive or negative");
  let negativeFault = null;
  if (args["negative-fault"] !== undefined) {
    negativeFault = String(args["negative-fault"]).trim();
    if (!negativeFault) return valueError("--negative-fault must be non-empty");
    if (!SAFE_SERVER_NAME_RE.test(negativeFault)) return valueError("invalid --negative-fault name");
  }
  if (mode === "positive" && negativeFault) return valueError("--negative-fault is only valid with --mode negative");
  if (mode === "negative" && !negativeFault) return valueError("negative mode requires --negative-fault");

  const egoServerName = args["ego-server-name"] === undefined ? "" : String(args["ego-server-name"]);
  if (!egoServerName) return valueError("missing --ego-server-name (host-managed isolated Ego service name)");
  if (!SAFE_SERVER_NAME_RE.test(egoServerName) || egoServerName.length > 64) {
    return valueError("--ego-server-name must be 1-64 chars of [A-Za-z0-9._-]");
  }

  let branch = null;
  if (args.branch !== undefined) {
    const b = String(args.branch).trim();
    if (b) {
      if (b.length > 200 || !SAFE_BRANCH_RE.test(b)) return valueError("invalid --branch label (max 200 chars of [A-Za-z0-9._/@:+-])");
      branch = b;
    }
  }
  let commit = null;
  if (args.commit !== undefined) {
    const c = String(args.commit).trim();
    if (c) {
      if (!COMMIT_RE.test(c)) return valueError("invalid --commit (7-64 hex chars)");
      commit = c;
    }
  }

  const timeoutMs = args["timeout-ms"] === undefined ? 120000 : Number(args["timeout-ms"]);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 10000 || timeoutMs > 300000) {
    return valueError("--timeout-ms must be an integer within 10000..300000");
  }
  const maxRetriesRaw = args["max-retries"] === undefined ? 1 : Number(args["max-retries"]);
  if (!Number.isInteger(maxRetriesRaw) || maxRetriesRaw < 0 || maxRetriesRaw > 1) {
    return valueError("--max-retries must be 0 or 1");
  }
  const maxRetries = maxRetriesRaw;
  let allowHosts;
  try { allowHosts = parseAllowHosts(args["allow-host"]); } catch (e) { return valueError(String(e.message)); }

  // ---------- spec load + strict validation ----------
  const specPath = path.resolve(String(args.spec));
  let rawSpecText;
  try {
    rawSpecText = fs.readFileSync(specPath, "utf8");
  } catch (e) {
    return valueError(`cannot read spec: ${String((e && e.message) || e).slice(0, 200)}`);
  }
  let specInfo;
  try {
    specInfo = validateSpecText(rawSpecText);
  } catch (e) {
    const msg = e instanceof SpecValidationError ? e.message : `spec validation error: ${String((e && e.message) || e)}`;
    return valueError(msg.slice(0, 600));
  }
  const spec = specInfo.spec;
  const specId = spec.specId;
  const specHash = specInfo.specHash;
  const specSecrets = Array.isArray(spec.secrets) ? spec.secrets.map((v) => String(v)).filter((v) => v.length >= 4) : [];

  if (mode === "negative" && !Object.prototype.hasOwnProperty.call(spec.faults || {}, negativeFault)) {
    return valueError(`unknown --negative-fault: ${negativeFault}`);
  }
  if (mode === "negative") {
    const exp = spec.faults[negativeFault].expectedFailedScenarios || [];
    if (!exp.length) return valueError(`fault ${negativeFault} has no expectedFailedScenarios`);
  }

  // ---------- base URL ----------
  let baseU;
  try {
    baseU = validateBaseUrl(args["base-url"] !== undefined ? args["base-url"] : spec.baseUrl, allowHosts);
  } catch (e) {
    return valueError(String(e.message || e));
  }
  const baseUrl = baseU.href;
  const effectiveSpec = JSON.parse(JSON.stringify(spec));
  effectiveSpec.baseUrl = baseUrl;

  // ---------- output directory ----------
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const runHex = (Math.random().toString(16).slice(2) + "0000").slice(0, 4);
  const runId = `${stamp}-${runHex}`;
  const outDir = path.resolve(args["out-dir"] || path.join(os.tmpdir(), `ui-verify-${runId}`));
  const files = {
    screenshotsDir: path.join(outDir, "screenshots"),
    reportPath: path.join(outDir, "report.json"),
    logPath: path.join(outDir, "verify.log"),
    serverLogPath: path.join(outDir, "server.log"),
    effectiveSpecPath: path.join(outDir, "spec.effective.json"),
  };
  try {
    resetEvidenceDir(outDir, files);
    fs.writeFileSync(files.effectiveSpecPath, JSON.stringify(effectiveSpec, null, 2), "utf8");
  } catch (e) {
    return valueError(`cannot prepare outDir: ${String((e && e.message) || e).slice(0, 200)}`);
  }
  const appendLog = (line) => {
    try { fs.appendFileSync(files.logPath, `[${new Date().toISOString()}] [runner] ${line}\n`); } catch (e) {}
  };
  appendLog(`start runId=${runId} specId=${specId} specHash=${specHash} mode=${mode} negativeFault=${negativeFault || "none"} baseUrl=${baseUrl} egoServerName=${egoServerName} timeoutMs=${timeoutMs} maxRetries=${maxRetries} allowHosts=${allowHosts.join(",") || "none"}`);

  // ---------- ego binary ----------
  const ego = resolveEgoBin(args["ego-bin"], appendLog);
  if (!ego.bin) {
    appendLog("ego-browser not resolved");
    emit({ verdict: "ERROR", specId, specHash, mode, negativeFault, failedScenarios: [], error: "ego-browser not found (use --ego-bin)", reportPath: null });
    return 2;
  }
  const egoBin = ego.bin;
  appendLog(`ego bin resolved: ${posix(egoBin)}`);

  // ---------- optional static server ----------
  let staticSvc = null;
  let serveDirResolved = null;
  if (args["serve-dir"] !== undefined && String(args["serve-dir"]).trim() !== "") {
    serveDirResolved = path.resolve(String(args["serve-dir"]));
    try {
      staticSvc = await startStaticServer({ serveDir: serveDirResolved, baseUrl, serverLogPath: files.serverLogPath });
    } catch (e) {
      appendLog(`static server start error: ${String((e && e.message) || e).slice(0, 200)}`);
      emit({ verdict: "ERROR", specId, specHash, mode, negativeFault, failedScenarios: [], error: `cannot start static server: ${String((e && e.message) || e).slice(0, 200)}`, reportPath: null });
      return 2;
    }
    appendLog(`static server started root=${posix(staticSvc.root)} basePath=${staticSvc.basePath} port=${staticSvc.port}`);
    if (staticSvc.basePath !== baseU.pathname) {
      await staticSvc.close();
      emit({ verdict: "ERROR", specId, specHash, mode, negativeFault, failedScenarios: [], error: `baseUrl path (${baseU.pathname}) does not match static basePath (${staticSvc.basePath})`, reportPath: null });
      return 2;
    }
  }

  // ---------- attempts ----------
  const maxAttempts = 1 + maxRetries;
  const spaceBase = `ui-verify-${runId}`;
  let finalReport = null;
  let accepted = false;
  let attemptOutcome = null;
  let lastReason = "unknown";
  let attempts = 0;
  let nonRetryableError = null;
  let errorReportPath = null;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt;
      const spaceName = `${spaceBase}-a${attempt}`;
      const sessionId = `uiv-${runId.slice(-9)}-${attempt}`;
      const innerCfg = {
        runId,
        specPath: posix(files.effectiveSpecPath),
        specId,
        specHash,
        title: spec.title,
        branch,
        commit,
        mode,
        negativeFault,
        baseUrl,
        reportPath: posix(files.reportPath),
        screenshotsDir: posix(files.screenshotsDir),
        logPath: posix(files.logPath),
        spaceName,
        attempt,
        runStartedAt: new Date(t0).toISOString(),
        allowHosts,
      };
      if (attempt > 1) {
        cleanScreenshots(files.screenshotsDir);
        try { fs.unlinkSync(files.reportPath); } catch (e) {}
      }
      const bootstrap = `globalThis.__EGO_UI_VERIFY_CONFIG = ${JSON.stringify(innerCfg)};\nawait import(${JSON.stringify(pathToFileURL(ENGINE_MODULE_PATH).href)});`;
      const egoArgs = withServerName(egoServerName, ["nodejs", "--session", sessionId, "--timeout-ms", String(timeoutMs), "-e", bootstrap]);
      const attemptLogPath = path.join(outDir, `ego-attempt-${attempt}.log`);
      appendLog(`attempt ${attempt} start space=${spaceName} session=${sessionId}`);
      let logFd = null;
      try { logFd = fs.openSync(attemptLogPath, "w"); } catch (e) {}
      let timedOut = false;
      let exitInfo = { code: null, signal: null, error: null };
      try {
        const child = spawn(egoBin, egoArgs, {
          cwd: outDir,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        const onData = (stream) => (chunk) => {
          if (logFd !== null) {
            try { fs.writeSync(logFd, chunk); } catch (e) {}
          } else {
            try { stream.write(chunk); } catch (e) {}
          }
        };
        child.stdout.on("data", onData(process.stderr));
        child.stderr.on("data", onData(process.stderr));
        const backstopMs = timeoutMs + 20000;
        const killTimer = setTimeout(() => {
          timedOut = true;
          appendLog(`attempt ${attempt} outer backstop ${backstopMs}ms exceeded, killing process tree`);
          killTree(child);
        }, backstopMs);
        exitInfo = await new Promise((resolve) => {
          let settled = false;
          const done = (code, signal, error) => {
            if (settled) return;
            settled = true;
            clearTimeout(killTimer);
            resolve({ code, signal, error: error ? String(error.message || error).slice(0, 200) : null });
          };
          child.once("error", (e) => done(null, null, e));
          child.once("close", (code, signal) => done(code, signal, null));
        });
      } catch (e) {
        exitInfo = { code: null, signal: null, error: String((e && e.message) || e).slice(0, 200) };
      }
      try { if (logFd !== null) fs.closeSync(logFd); } catch (e) {}

      // ---------- read + validate report ----------
      let report = null;
      let reportReadError = null;
      try {
        report = JSON.parse(fs.readFileSync(files.reportPath, "utf8"));
      } catch (e) {
        reportReadError = e.message;
      }
      const shapeOk = validRunnerReport(report, { runId, specId, specHash });
      const completed = !!(
        shapeOk &&
        !timedOut &&
        !exitInfo.error &&
        !report.error &&
        (report.verdict === "PASS" || report.verdict === "FAIL") &&
        report.finish &&
        report.finish.called === true
      );
      const finishOk = !!(report && report.finish && report.finish.ok === true);
      attemptOutcome = {
        exitCode: exitInfo.code,
        signal: exitInfo.signal,
        spawnError: exitInfo.error,
        timedOut,
        attemptLogPath: posix(attemptLogPath),
      };
      appendLog(
        `attempt ${attempt} exit code=${exitInfo.code} signal=${exitInfo.signal} spawnError=${exitInfo.error || "none"} timedOut=${timedOut} completed=${completed} verdict=${report && report.verdict} finishOk=${finishOk} reportError=${reportReadError || (report && report.error && report.error.message) || "none"}`,
      );
      if (!finishOk) {
        const c = cleanupSpace(egoBin, spaceName, outDir, egoServerName);
        appendLog(`cleanup space=${spaceName} status=${c.status} line=${c.line} err=${c.errLine || "none"}`);
      }

      // runner-side leak scan over evidence before any acceptance
      if (report) {
        const leakReasons = scanEvidenceForLeaks(
          [
            [files.reportPath, "report"],
            [files.logPath, "verify.log"],
            [attemptLogPath, "ego-attempt.log"],
            [files.serverLogPath, "server.log"],
          ],
          specSecrets,
        );
        if (leakReasons.length) {
          nonRetryableError = `evidence leak scan failed: ${leakReasons.join(",")}`;
          appendLog(nonRetryableError);
          try { fs.copyFileSync(files.reportPath, path.join(outDir, `report.attempt-${attempt}.json`)); } catch (e) {}
          finalReport = null;
          accepted = false;
          errorReportPath = null;
          lastReason = nonRetryableError;
          break;
        }
      }

      if (completed) {
        if (mode === "negative") {
          const expected = spec.faults[negativeFault].expectedFailedScenarios.slice().sort();
          const actual = (Array.isArray(report.failedScenarios) ? report.failedScenarios : [])
            .map((s) => s && s.key)
            .filter(Boolean)
            .sort();
          const same = expected.length === actual.length && expected.every((k, i) => k === actual[i]);
          if (report.verdict !== "FAIL" || !same) {
            nonRetryableError = `negative gate mismatch for fault ${negativeFault}: expected verdict=FAIL failed=${JSON.stringify(expected)}, got verdict=${report.verdict} failed=${JSON.stringify(actual)}`;
            appendLog(nonRetryableError);
            try { fs.copyFileSync(files.reportPath, path.join(outDir, `report.attempt-${attempt}.json`)); } catch (e) {}
            finalReport = null;
            accepted = false;
            errorReportPath = posix(files.reportPath);
            lastReason = nonRetryableError;
            break;
          }
        }
        finalReport = report;
        accepted = true;
        break;
      }

      if (reportReadError) lastReason = `no/invalid report: ${String(reportReadError).slice(0, 200)}`;
      else if (!report) lastReason = "no report";
      else if (!shapeOk) lastReason = "invalid report shape (runId/specId/specHash/verdict mismatch)";
      else if (report.error) lastReason = `fatal: ${(report.error && report.error.message) || "unknown"}`;
      else if (report.verdict === "ERROR") lastReason = "report verdict ERROR";
      else if (timedOut) lastReason = "attempt timed out";
      else if (exitInfo.error) lastReason = `spawn error: ${exitInfo.error}`;
      else if (!report.finish || report.finish.called !== true) lastReason = "report.finish.called !== true";
      else lastReason = "attempt not completed";
      if (report) {
        try { fs.copyFileSync(files.reportPath, path.join(outDir, `report.attempt-${attempt}.json`)); } catch (e) {}
      }
      if (attempt < maxAttempts) {
        appendLog(`attempt ${attempt} not completed (${lastReason}); retrying once`);
        continue;
      }
    }
  } finally {
    if (staticSvc) {
      try { await staticSvc.close(); } catch (e) {}
      appendLog("static server closed");
    }
  }

  const durationMs = Date.now() - t0;
  if (!accepted || !finalReport) {
    const reason = String(lastReason || nonRetryableError || "unknown").slice(0, 600);
    appendLog(`finished ERROR attempts=${attempts} reason=${reason} durationMs=${durationMs}`);
    emit({
      verdict: "ERROR",
      specId,
      specHash,
      mode,
      negativeFault,
      failedScenarios: [],
      error: reason,
      reportPath: errorReportPath,
      screenshotsDir: posix(files.screenshotsDir),
      logPath: posix(files.logPath),
      attempts,
      durationMs,
      summary: `ERROR: ${reason}`,
    });
    return 2;
  }

  // Attach runner metadata and verify readback.
  finalReport.runner = {
    attempts,
    durationMs,
    timedOut: !!(attemptOutcome && attemptOutcome.timedOut),
    exitCode: attemptOutcome ? attemptOutcome.exitCode : null,
    egoBin: path.basename(egoBin),
    egoServerName,
    staticServerServed: !!staticSvc,
    serveDir: serveDirResolved ? posix(serveDirResolved) : null,
    reportPath: posix(files.reportPath),
    logPath: posix(files.logPath),
    screenshotsDir: posix(files.screenshotsDir),
    startedAt: new Date(t0).toISOString(),
    runner: "ui-verify/run.mjs",
    maxRetries,
  };
  try {
    writeJsonAtomic(files.reportPath, finalReport);
    const readBack = JSON.parse(fs.readFileSync(files.reportPath, "utf8"));
    if (!validRunnerReport(readBack, { runId, specId, specHash }) || !readBack.runner) {
      throw new Error("runner metadata readback invalid");
    }
  } catch (e) {
    appendLog(`runner metadata write error: ${String((e && e.message) || e).slice(0, 200)}`);
    emit({
      verdict: "ERROR",
      specId,
      specHash,
      mode,
      negativeFault,
      failedScenarios: [],
      error: `cannot finalize report metadata: ${String((e && e.message) || e).slice(0, 200)}`,
      reportPath: posix(files.reportPath),
      screenshotsDir: posix(files.screenshotsDir),
      logPath: posix(files.logPath),
      attempts,
      durationMs: Date.now() - t0,
      summary: "ERROR: final report metadata write failed",
    });
    return 2;
  }

  const verdict = finalReport.verdict === "PASS" ? "PASS" : "FAIL";
  const failedScenarios = (finalReport.failedScenarios || []).map((s) => ({
    id: s.id,
    key: s.key,
    name: s.name,
    failedCount: Array.isArray(s.failedChecks) ? s.failedChecks.length : 0,
    failedChecks: Array.isArray(s.failedChecks) ? s.failedChecks.slice(0, 5) : [],
  }));
  const scenarioTotal = Array.isArray(finalReport.scenarios) ? finalReport.scenarios.length : 0;
  const passedCount = Array.isArray(finalReport.scenarios)
    ? finalReport.scenarios.filter((s) => s.status === "PASS").length
    : 0;
  const summary = verdict === "PASS"
    ? `PASS: ${passedCount}/${scenarioTotal} scenarios passed`
    : `FAIL: ${failedScenarios.length}/${scenarioTotal} scenarios failed (${failedScenarios.map((s) => s.key).join(", ")})`;
  appendLog(`finished ${verdict} attempts=${attempts} durationMs=${durationMs}`);
  emit({
    verdict,
    specId,
    specHash,
    title: spec.title,
    mode,
    branch,
    commit,
    negativeFault: finalReport.negativeFault || null,
    failedScenarios,
    reportPath: posix(files.reportPath),
    screenshotsDir: posix(files.screenshotsDir),
    logPath: posix(files.logPath),
    attempts,
    durationMs,
    summary,
  });
  return verdict === "PASS" ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isMain = invokedPath && pathToFileURL(invokedPath).href === import.meta.url;
if (isMain) {
  main().then(
    (code) => { process.exit(typeof code === "number" ? code : 2); },
    (e) => {
      try {
        process.stdout.write(JSON.stringify({ verdict: "ERROR", error: String((e && e.message) || e).slice(0, 300), reportPath: null }) + "\n");
      } catch (e2) {}
      process.exit(2);
    },
  );
}

export { cleanupSpace };
