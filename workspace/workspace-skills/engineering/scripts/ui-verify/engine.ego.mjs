// engine.ego.mjs — generic declarative Ego UI verification engine.
// Runs inside `ego-browser nodejs`; executed via runner bootstrap. No business page/route/selector data here.
const CFG = globalThis.__EGO_UI_VERIFY_CONFIG;
if (!CFG || typeof CFG !== "object") throw new Error("ui-verify: missing __EGO_UI_VERIFY_CONFIG");

const fs = await import("node:fs");
const nodePath = await import("node:path");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const b64 = (s) => Buffer.from(String(s), "utf8").toString("base64");

const RUN_ID = String(CFG.runId || "run");
const SPEC_PATH = String(CFG.specPath || "");
let SPEC = null;
try {
  SPEC = JSON.parse(fs.readFileSync(SPEC_PATH, "utf8"));
} catch (e) {
  throw new Error("ui-verify: cannot read effective spec: " + String((e && e.message) || e));
}
const SPEC_ID = String(CFG.specId || SPEC.specId || "unknown");
const SPEC_HASH = String(CFG.specHash || "");
const SPEC_TITLE = String(SPEC.title || "");
const BRANCH = CFG.branch === null || CFG.branch === undefined ? null : String(CFG.branch);
const COMMIT = CFG.commit === null || CFG.commit === undefined ? null : String(CFG.commit);
const MODE = CFG.mode === "negative" ? "negative" : "positive";
const NEG_FAULT = MODE === "negative" ? String(CFG.negativeFault || "") : null;
const BASE_URL = String(SPEC.baseUrl || CFG.baseUrl || "");
const REPORT_PATH = String(CFG.reportPath || "");
const SHOTS_DIR = String(CFG.screenshotsDir || "");
const LOG_PATH = String(CFG.logPath || "");
const SPACE_NAME = String(CFG.spaceName || "ui-verify-" + RUN_ID);
const ATTEMPT = Number(CFG.attempt || 1);
const RUN_STARTED_AT = String(CFG.runStartedAt || new Date().toISOString());
const ALLOW_HOSTS = Array.isArray(CFG.allowHosts) ? CFG.allowHosts.map((h) => String(h).toLowerCase()).filter(Boolean) : [];
const BUDGETS = SPEC.budgets || {};
const WAIT_FOR_TIMEOUT_MS = Number(BUDGETS.waitForTimeoutMs) || 5000;
const DEFAULT_TIMEOUT_MS = Number(BUDGETS.defaultTimeoutMs) || 120000;
const FAULTS = SPEC.faults || {};
let activeFault = null;
if (MODE === "negative") {
  if (!NEG_FAULT || !Object.prototype.hasOwnProperty.call(FAULTS, NEG_FAULT)) {
    throw new Error("ui-verify: unknown negative fault in effective spec");
  }
  activeFault = Object.assign({ name: NEG_FAULT }, FAULTS[NEG_FAULT]);
}
const REPORT_SCENARIO_ID = Number(SPEC.reportScenarioId);
const SCENARIOS = Array.isArray(SPEC.scenarios) ? SPEC.scenarios : [];
if (!REPORT_SCENARIO_ID || !SCENARIOS.some((s) => s && s.id === REPORT_SCENARIO_ID)) {
  throw new Error("ui-verify: spec reportScenarioId must reference a declared scenario");
}
const DECLARED_SHOTS = Array.isArray(SPEC.screenshots) ? SPEC.screenshots : [];
const INITIAL_STORAGE = SPEC.initialStorage && typeof SPEC.initialStorage === "object" ? SPEC.initialStorage : {};
const SECRET_VALUES = (Array.isArray(SPEC.secrets) ? SPEC.secrets : []).map((v) => String(v)).filter((v) => v.length >= 4);

try { fs.mkdirSync(SHOTS_DIR, { recursive: true }); } catch (e) {}
try { fs.mkdirSync(nodePath.dirname(REPORT_PATH), { recursive: true }); } catch (e) {}
try { fs.mkdirSync(nodePath.dirname(LOG_PATH), { recursive: true }); } catch (e) {}

function log(msg) {
  try { fs.appendFileSync(LOG_PATH, "[" + new Date().toISOString() + "] " + msg + "\n"); } catch (e) {}
}
function writeFileAtomic(p, content) {
  const tmp = p + ".tmp-" + (process.pid || 0);
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, p);
}
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (e) { return false; }
}
function sizeOf(p) {
  try { return fs.statSync(p).size; } catch (e) { return 0; }
}
function deepClone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}
function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

// ---------- runtime state ----------
const state = {
  collections: deepClone(SPEC.collections || {}),
  autoCounters: {},
  scenarioKey: null,
  scenarioCalls: [],
  allCalls: [],
  captures: [],
  faultCalls: [],
  mocked: 0,
  mockErrors: [],
};
function resetScenarioState(key) {
  state.collections = deepClone(SPEC.collections || {});
  state.autoCounters = {};
  state.scenarioCalls = [];
  state.scenarioKey = key;
}

// ---------- declarative templates ----------
function parseRequestBody(raw) {
  const s = String(raw === null || raw === undefined ? "" : raw).trim();
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : null;
  } catch (e) {
    return null;
  }
}
function parseQuery(search) {
  const params = new URLSearchParams(search || "");
  const out = {};
  for (const pair of params) {
    const k = pair[0];
    const v = pair[1];
    if (hasOwn(out, k)) {
      if (Array.isArray(out[k])) out[k].push(v);
      else out[k] = [out[k], v];
    } else {
      out[k] = v;
    }
  }
  return out;
}
function getPathValue(obj, segments) {
  let cur = obj;
  for (const seg of segments) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (!hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}
function resolveToken(token, ctx) {
  if (token === "autoId") return ctx.autoId === undefined ? "" : ctx.autoId;
  if (token.startsWith("collection:")) {
    const restAll = token.slice(11);
    const colls = state.collections || {};
    if (restAll.endsWith(".length")) {
      const base = restAll.slice(0, -7);
      if (hasOwn(colls, base)) return Array.isArray(colls[base]) ? colls[base].length : 0;
    }
    if (hasOwn(colls, restAll)) return deepClone(colls[restAll]);
    return "";
  }
  if (token === "request.body") return ctx.body === null || ctx.body === undefined ? "" : deepClone(ctx.body);
  if (token.startsWith("request.body.")) {
    const v = getPathValue(ctx.body, token.slice(13).split("."));
    return v === undefined ? "" : deepClone(v);
  }
  if (token === "request.query") return deepClone(ctx.query || {});
  if (token.startsWith("request.query.")) {
    const v = getPathValue(ctx.query, token.slice(14).split("."));
    return v === undefined ? "" : deepClone(v);
  }
  return "";
}
function stringifyEmbedded(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
function resolveTemplateString(str, ctx) {
  if (str.startsWith("{{") && str.endsWith("}}")) {
    const inner = str.slice(2, -2);
    if (!inner.includes("{{") && !inner.includes("}}")) {
      return deepClone(resolveToken(inner.trim(), ctx));
    }
  }
  let out = "";
  let i = 0;
  while (i < str.length) {
    const open = str.indexOf("{{", i);
    if (open < 0) { out += str.slice(i); break; }
    out += str.slice(i, open);
    const close = str.indexOf("}}", open + 2);
    if (close < 0) { out += str.slice(open); break; }
    const inner = str.slice(open + 2, close).trim();
    out += stringifyEmbedded(resolveToken(inner, ctx));
    i = close + 2;
  }
  return out;
}
function resolveTemplate(value, ctx) {
  if (typeof value === "string") return resolveTemplateString(value, ctx);
  if (Array.isArray(value)) return value.map((v) => resolveTemplate(v, ctx));
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value)) out[k] = resolveTemplate(value[k], ctx);
    return out;
  }
  return value;
}
function applyOnRequest(mock, requestCtx) {
  const on = mock && mock.onRequest ? mock.onRequest : null;
  if (!on) return;
  if (!hasOwn(state.collections, on.collection) || !Array.isArray(state.collections[on.collection])) {
    state.collections[on.collection] = [];
  }
  const rows = state.collections[on.collection];
  let idx = -1;
  if (on.match) {
    const rawMatch = resolveTemplate(on.match.from, requestCtx);
    const matchVal = rawMatch === null || rawMatch === undefined ? "" : String(rawMatch);
    if (matchVal !== "") {
      idx = rows.findIndex((r) => r && typeof r === "object" && String(r[on.match.field]) === matchVal);
    }
  }
  if (idx >= 0 && on.update) {
    for (const field of Object.keys(on.update)) {
      rows[idx][field] = resolveTemplate(on.update[field], requestCtx);
    }
    return;
  }
  if (on.insert) {
    const n = Number(state.autoCounters[on.collection] || 1);
    const prefix = typeof on.autoIdPrefix === "string" ? on.autoIdPrefix : "mock-";
    const insertCtx = Object.assign({}, requestCtx, { autoId: prefix + String(n) });
    const row = {};
    for (const field of Object.keys(on.insert)) {
      row[field] = resolveTemplate(on.insert[field], insertCtx);
    }
    state.autoCounters[on.collection] = n + 1;
    if (on.position === "append") rows.push(row);
    else rows.unshift(row);
  }
}

// ---------- mocking ----------
function matchMock(method, urlPath) {
  const list = Array.isArray(SPEC.mocks) ? SPEC.mocks : [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const mm = String(m.method || "*").toUpperCase();
    if (mm !== "*" && mm !== method) continue;
    if (typeof m.pathContains === "string" && m.pathContains.length > 0 && urlPath.includes(m.pathContains)) {
      return m;
    }
  }
  return null;
}
function publicCall(c) {
  return { scenario: c.scenario, mockId: c.mockId, method: c.method, path: c.path.slice(0, 200), at: c.at };
}
async function handlePaused(ev) {
  if (!ev || ev.method !== "Fetch.requestPaused") return false;
  const p = ev.params || {};
  try {
    const u = new URL(p.request.url);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      await page.cdp("Fetch.continueRequest", { requestId: p.requestId });
      return false;
    }
    const method = String(p.request.method || "GET").toUpperCase();
    const urlPath = u.pathname + u.search;
    const call = {
      scenario: state.scenarioKey,
      mockId: null,
      method,
      path: urlPath.slice(0, 300),
      at: Date.now(),
      body: parseRequestBody(p.request.postData || ""),
      faultInjected: null,
    };
    const mock = matchMock(method, urlPath);
    call.mockId = mock ? mock.id : null;
    state.scenarioCalls.push(call);
    state.allCalls.push(call);
    const requestCtx = { body: call.body, query: parseQuery(u.search) };

    const faultType = mock && activeFault && activeFault.mock === mock.id &&
      (activeFault.type === "failMock" || activeFault.type === "dropRequest") ? activeFault.type : null;
    if (faultType === "failMock") {
      call.faultInjected = "failMock";
      state.faultCalls.push({ type: "failMock", fault: activeFault.name, scenario: call.scenario, mockId: call.mockId, method, path: call.path, at: call.at });
      const body = JSON.stringify({ code: 500, message: "mock failure (injected fault)", data: null });
      await page.cdp("Fetch.fulfillRequest", {
        requestId: p.requestId,
        responseCode: 500,
        responseHeaders: [{ name: "Content-Type", value: "application/json;charset=UTF-8" }],
        body: b64(body),
      });
      state.mocked++;
      log("mock fault failMock: " + (mock ? mock.id : "?") + " " + method + " " + call.path);
      return true;
    }
    if (faultType === "dropRequest") {
      call.faultInjected = "dropRequest";
      state.faultCalls.push({ type: "dropRequest", fault: activeFault.name, scenario: call.scenario, mockId: call.mockId, method, path: call.path, at: call.at });
      await page.cdp("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
      state.mocked++;
      log("mock fault dropRequest: " + (mock ? mock.id : "?") + " " + method + " " + call.path);
      return true;
    }

    if (mock && Number(mock.delayMs) > 0) await sleep(Number(mock.delayMs));
    if (mock) applyOnRequest(mock, requestCtx);
    const template = mock ? mock.response : SPEC.defaultMockResponse;
    const resolved = resolveTemplate(template, requestCtx);
    const status = mock && Number.isInteger(mock.status) ? mock.status : 200;
    if (mock && mock.capture) {
      state.captures.push({
        scenario: call.scenario,
        mockId: mock.id,
        method,
        path: call.path,
        at: call.at,
        requestBody: call.body,
        response: resolved,
      });
    }
    const payload = resolved === undefined ? { code: 200, data: [] } : resolved;
    const json = JSON.stringify(payload);
    await page.cdp("Fetch.fulfillRequest", {
      requestId: p.requestId,
      responseCode: status,
      responseHeaders: [{ name: "Content-Type", value: "application/json;charset=UTF-8" }],
      body: b64(json),
    });
    state.mocked++;
    return true;
  } catch (e) {
    state.mockErrors.push(String((e && e.message) || e).slice(0, 200));
    log("mock error: " + String((e && e.message) || e));
    try { await page.cdp("Fetch.continueRequest", { requestId: p.requestId }); } catch (e2) {}
    return false;
  }
}

let task = null;
let page = null;
let fetchEnabled = false;
let helperReady = false;

async function pump(options) {
  const opts = options || {};
  const idleMs = opts.idleMs === undefined ? 60 : opts.idleMs;
  const maxMs = opts.maxMs === undefined ? 600 : opts.maxMs;
  const started = Date.now();
  let last = started;
  let handled = 0;
  while (Date.now() - started < maxMs) {
    let evs = null;
    try {
      evs = await page.events();
    } catch (e) {
      log("pump events error: " + String((e && e.message) || e));
      break;
    }
    if (evs && evs.length) {
      last = Date.now();
      for (const ev of evs) {
        try {
          if (await handlePaused(ev)) handled++;
        } catch (e) {
          log("pump handle error: " + String((e && e.message) || e));
        }
      }
    } else if (Date.now() - last >= idleMs) {
      break;
    } else {
      await sleep(10);
    }
  }
  return handled;
}

async function until(fn, arg, timeout, interval) {
  const t = timeout === undefined ? 6000 : timeout;
  const gap = interval === undefined ? 80 : interval;
  const end = Date.now() + t;
  let firstErr = null;
  while (Date.now() < end) {
    try {
      await pump({ idleMs: 60, maxMs: Math.min(700, Math.max(40, end - Date.now())) });
      const v = arg === undefined ? await page.evaluate(fn) : await page.evaluate(fn, arg);
      if (v) return v;
    } catch (e) {
      if (!firstErr) {
        firstErr = String((e && e.message) || e);
        log("until evaluate error: " + firstErr);
      }
    }
    await sleep(gap);
  }
  return false;
}

async function pollNode(fn, timeout, interval) {
  const gap = interval === undefined ? 80 : interval;
  const end = Date.now() + Math.max(50, timeout);
  let last = null;
  let lastError = null;
  while (true) {
    try {
      await pump({ idleMs: 60, maxMs: Math.min(300, Math.max(30, end - Date.now())) });
      const r = await fn();
      last = r;
      if (r && r.ok) return r;
    } catch (e) {
      lastError = String((e && e.message) || e).slice(0, 200);
    }
    if (Date.now() >= end) break;
    await sleep(gap);
  }
  if (last && typeof last === "object") return Object.assign({}, last, { error: last.error || lastError });
  return { ok: false, error: lastError || "condition not met", value: last };
}
// ---------- page helpers (installed into the page; self-contained, no outer refs) ----------
function installPageHelpers() {
  const VERSION = 1;
  const norm = (s) => {
    const t = String(s === null || s === undefined ? "" : s);
    let out = "";
    for (let i = 0; i < t.length; i++) {
      const c = t.charAt(i);
      if (c !== "*" && c.trim() !== "") out += c;
    }
    return out;
  };
  const rawTextOf = (el) => {
    if (!el) return "";
    const t = el.innerText !== undefined ? el.innerText : el.textContent;
    return t === null || t === undefined ? "" : String(t);
  };
  const textOf = (el) => {
    if (!el) return "";
    const t = rawTextOf(el);
    if (!t.trim() && "value" in el && typeof el.value === "string") return el.value;
    return t;
  };
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    let cs = null;
    try { cs = getComputedStyle(el); } catch (e) { return false; }
    if (!cs) return false;
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (Number(cs.opacity) === 0) return false;
    if (el.getClientRects && el.getClientRects().length === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const isDisabled = (el) => {
    if (!el) return false;
    if (el.disabled === true) return true;
    if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return true;
    return false;
  };
  const accessibleName = (el) => {
    if (!el) return "";
    let name = (el.getAttribute && el.getAttribute("aria-label")) || "";
    if (!name) {
      const ids = el.getAttribute ? el.getAttribute("aria-labelledby") : "";
      if (ids) {
        name = ids.split(" ").map((id) => {
          const n = document.getElementById(id);
          return n ? textOf(n) : "";
        }).join(" ");
      }
    }
    if (!name && el.labels && el.labels.length) {
      name = Array.from(el.labels).map((l) => textOf(l)).join(" ");
    }
    if (!name && el.tagName === "INPUT" && (el.type === "button" || el.type === "submit" || el.type === "reset")) {
      name = el.value || "";
    }
    if (!name) name = textOf(el);
    return norm(name);
  };
  const queryAll = (root, sel) => {
    try { return Array.from((root || document).querySelectorAll(sel)); } catch (e) { return []; }
  };
  const ROLE_SELECTORS = {
    button: 'button,[role="button"],input[type="button"],input[type="submit"],input[type="reset"]',
    textbox: 'input:not([type]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]),input[type="text"],input[type="search"],input[type="email"],input[type="url"],input[type="tel"],input[type="password"],input[type="number"],textarea,[role="textbox"]',
    combobox: 'select,[role="combobox"]',
    option: 'option,[role="option"]',
    dialog: 'dialog,[role="dialog"]',
    link: 'a[href],[role="link"]',
    heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]',
    checkbox: 'input[type="checkbox"],[role="checkbox"]',
    radio: 'input[type="radio"],[role="radio"]',
    tab: '[role="tab"]',
    menuitem: '[role="menuitem"]',
    listitem: 'li,[role="listitem"]',
  };
  const resolveBase = (loc, root) => {
    const scope = root || document;
    if (loc.within) {
      const scopes = resolveLocator(loc.within, scope, false);
      const hasPrimary = !!(loc.css || loc.role || loc.text || loc.testId || loc.formItem);
      if (!hasPrimary) return scopes;
      const sub = {};
      for (const k of Object.keys(loc)) if (k !== "within") sub[k] = loc[k];
      let out = [];
      for (const sc of scopes) {
        if (!sc) continue;
        out = out.concat(resolveBase(sub, sc));
      }
      return out;
    }
    if (loc.formItem) {
      const fi = loc.formItem;
      const wantLabel = norm(fi.label);
      const containers = queryAll(scope, fi.css).filter((c) =>
        queryAll(c, fi.labelCss).some((l) => norm(textOf(l)) === wantLabel)
      );
      if (loc.css) {
        let out = [];
        for (const c of containers) out = out.concat(queryAll(c, loc.css));
        return out;
      }
      return containers;
    }
    if (loc.css) return queryAll(scope, loc.css);
    if (loc.role) {
      const role = String(loc.role).toLowerCase();
      const sel = ROLE_SELECTORS[role] || ('*[role="' + String(loc.role).replace(/"/g, "") + '"]');
      const want = norm(loc.name || "");
      return queryAll(scope, sel).filter((el) => accessibleName(el) === want);
    }
    if (loc.text) {
      const tag = loc.tag || "*";
      const want = norm(loc.text);
      let list = queryAll(scope, tag).filter((el) => norm(textOf(el)) === want);
      if (!loc.tag && list.length > 1) {
        const leaf = list.filter((el) => !Array.from(el.querySelectorAll("*")).some((ch) => norm(textOf(ch)) === want));
        if (leaf.length) list = leaf;
      }
      return list;
    }
    if (loc.testId) {
      let esc = String(loc.testId);
      try {
        esc = window.CSS && window.CSS.escape ? window.CSS.escape(esc) : esc.replace(/"/g, "");
      } catch (e) {
        esc = esc.replace(/"/g, "");
      }
      return queryAll(scope, '[data-testid="' + esc + '"]');
    }
    return [];
  };
  const resolveAll = (loc, root, ignoreVisible) => {
    const raw = resolveBase(loc, root || document);
    let els = [];
    for (const el of raw) if (els.indexOf(el) < 0) els.push(el);
    if (loc.containsText !== undefined) {
      const target = norm(loc.containsText);
      els = els.filter((el) => norm(textOf(el)).indexOf(target) >= 0);
    }
    if (loc.equalsText !== undefined) {
      const target = norm(loc.equalsText);
      els = els.filter((el) => norm(textOf(el)) === target);
    }
    const vis = ignoreVisible ? "any" : (loc.visible === undefined ? true : loc.visible);
    if (vis === true) els = els.filter(isVisible);
    else if (vis === false) els = els.filter((el) => !isVisible(el));
    return els;
  };
  const pickOne = (list, loc) => {
    if (!list.length) return null;
    return loc.pick === "last" ? list[list.length - 1] : list[0];
  };
  const resolveLocator = (loc, root, ignoreVisible) => {
    const pick = pickOne(resolveAll(loc, root, ignoreVisible), loc);
    return pick ? [pick] : [];
  };
  const info = (loc) => {
    const all = resolveAll(loc, document, false);
    const el = pickOne(all, loc);
    return {
      count: all.length,
      exists: !!el,
      visible: el ? isVisible(el) : false,
      text: el ? norm(textOf(el)) : "",
      rawText: el ? String(textOf(el)).trim() : null,
      value: el && typeof el.value === "string" ? el.value : null,
      disabled: el ? isDisabled(el) : false,
      tag: el ? String(el.tagName || "").toLowerCase() : null,
    };
  };
  const mark = (loc, token) => {
    const el = pickOne(resolveAll(loc, document, false), loc);
    if (!el) return null;
    const safeToken = String(token).replace(/"/g, "");
    const attr = "data-ego-ui-verify-target";
    el.setAttribute(attr, safeToken);
    return "[" + attr + '="' + safeToken + '"]';
  };
  const center = (loc) => {
    const el = pickOne(resolveAll(loc, document, false), loc);
    if (!el) return null;
    try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (e) {}
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), width: r.width, height: r.height };
  };
  const scrollIntoView = (loc) => {
    const el = pickOne(resolveAll(loc, document, false), loc);
    if (!el) return false;
    try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (e) {}
    return true;
  };
  const scrollByDy = (dy) => {
    window.scrollBy(0, Number(dy) || 0);
    return true;
  };
  const focus = (loc) => {
    const el = pickOne(resolveAll(loc, document, false), loc);
    if (!el) return false;
    try { el.focus(); } catch (e) {}
    return true;
  };
  const hover = (loc) => {
    const el = pickOne(resolveAll(loc, document, false), loc);
    if (!el) return false;
    try {
      el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: true }));
      el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true }));
    } catch (e) {}
    return true;
  };
  const dispatchKey = (key) => {
    const el = document.activeElement || document.body;
    if (!el) return false;
    try {
      el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
    } catch (e) {}
    return true;
  };
  const locationHref = () => location.href;
  const blocked = () => Array.from(window.__egoUiVerifyBlocked || []).map((u) => String(u).slice(0, 160));
  const faultStyle = () => {
    const s = document.getElementById("__egoUiVerifyFault");
    return !!(s && s.textContent && s.textContent.length > 0);
  };
  window.__egoUiVerify = {
    version: VERSION,
    info,
    mark,
    center,
    scrollIntoView,
    scrollByDy,
    focus,
    hover,
    dispatchKey,
    locationHref,
    blocked,
    faultStyle,
  };
  return true;
}

async function ensureHelpers() {
  if (helperReady) return;
  await page.evaluate(installPageHelpers);
  helperReady = true;
}
async function helperCall(method, args) {
  await ensureHelpers();
  return page.evaluate((payload) => {
    const h = window.__egoUiVerify;
    if (!h || typeof h[payload.method] !== "function") return null;
    return h[payload.method].apply(h, payload.args);
  }, { method, args });
}
const pageInfo = (loc) => helperCall("info", [loc]);
const pageMark = (loc, token) => helperCall("mark", [loc, token]);
const pageCenter = (loc) => helperCall("center", [loc]);
const pageFocus = (loc) => helperCall("focus", [loc]);
const pageHover = (loc) => helperCall("hover", [loc]);
const pageScrollBy = (dy) => helperCall("scrollByDy", [dy]);
const pageLocation = () => helperCall("locationHref", []);
const pageBlocked = () => helperCall("blocked", []);
const pageFaultStyle = () => helperCall("faultStyle", []);

// ---------- page init script ----------
function faultCssFor(fault) {
  if (!fault) return "";
  if (fault.type === "hideSelector") {
    return ".__fault_noop__ {}\n" + fault.selector + " { display: none !important; visibility: hidden !important; opacity: 0 !important; }";
  }
  if (fault.type === "noopSelector") {
    return ".__fault_noop__ {}\n" + fault.selector + " { pointer-events: none !important; }";
  }
  return "";
}
function buildInitScript(storage, faultCss, allowHosts) {
  const entries = Object.entries(storage || {}).map(([k, v]) => [String(k), String(v)]);
  const setLines = entries
    .map(([k, v]) => "    localStorage.setItem(" + JSON.stringify(k) + ", " + JSON.stringify(v) + ");")
    .join("\n");
  return `(() => {
  try {
${setLines}
  } catch (e) {}
  try {
    var css = ${JSON.stringify(faultCss || "")};
    if (css) {
      var addFaultStyle = function () {
        try {
          if (document.getElementById("__egoUiVerifyFault")) return;
          var st = document.createElement("style");
          st.id = "__egoUiVerifyFault";
          st.textContent = css;
          (document.head || document.documentElement).appendChild(st);
        } catch (e) {}
      };
      if (document.documentElement) addFaultStyle();
      document.addEventListener("DOMContentLoaded", addFaultStyle);
    }
  } catch (e) {}
  try {
    var blocked = [];
    window.__egoUiVerifyBlocked = blocked;
    var allowOrigin = location.origin;
    var extraHosts = ${JSON.stringify(allowHosts || [])};
    var isAllowed = function (raw) {
      try {
        if (typeof raw !== "string") return true;
        if (raw.indexOf("data:") === 0 || raw.indexOf("blob:") === 0 || raw.indexOf("about:") === 0) return true;
        var u = new URL(raw, location.href);
        if (u.origin === allowOrigin || u.protocol === "data:" || u.protocol === "blob:") return true;
        return extraHosts.indexOf(String(u.hostname || "").toLowerCase()) >= 0;
      } catch (e) { return false; }
    };
    var record = function (raw) {
      try { var u = new URL(raw, location.href); blocked.push(u.origin + u.pathname.slice(0, 120)); }
      catch (e) { blocked.push(String(raw).slice(0, 80)); }
    };
    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function (input) {
        var raw = "";
        try { raw = typeof input === "string" ? input : (input && input.url) || ""; } catch (e) {}
        if (!isAllowed(raw)) { record(raw); return Promise.reject(new TypeError("blocked by ui-verify origin guard")); }
        return origFetch.apply(this, arguments);
      };
    }
    var OrigXHR = window.XMLHttpRequest;
    if (OrigXHR && OrigXHR.prototype && OrigXHR.prototype.open) {
      var origOpen = OrigXHR.prototype.open;
      OrigXHR.prototype.open = function (method, url) {
        if (!isAllowed(url)) { record(url); throw new Error("blocked by ui-verify origin guard"); }
        return origOpen.apply(this, arguments);
      };
    }
    if (navigator.sendBeacon) {
      var origBeacon = navigator.sendBeacon;
      navigator.sendBeacon = function (url) {
        if (!isAllowed(url)) { record(url); return false; }
        return origBeacon.apply(this, arguments);
      };
    }
    var OrigWS = window.WebSocket;
    if (OrigWS) {
      window.WebSocket = function (url) {
        if (!isAllowed(url)) { record(url); throw new Error("blocked by ui-verify origin guard"); }
        return new OrigWS(url);
      };
      window.WebSocket.prototype = OrigWS.prototype;
    }
  } catch (e) {}
})();`;
}

// ---------- action primitives ----------
let markSeq = 0;
function resolveTargetUrl(raw) {
  let u;
  try { u = new URL(String(raw), BASE_URL); } catch (e) { throw new Error("invalid URL: " + String(raw).slice(0, 120)); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("unsupported URL protocol");
  const host = u.hostname.toLowerCase();
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (!local && !ALLOW_HOSTS.includes(host)) throw new Error("URL host not allowed: " + host);
  return u.href;
}
async function stableCenter(loc, timeoutMs) {
  const end = Date.now() + Math.max(300, timeoutMs || 1200);
  let prev = null;
  while (Date.now() < end) {
    await pump({ idleMs: 50, maxMs: 180 });
    let p = null;
    try { p = await pageCenter(loc); } catch (e) { p = null; }
    if (p && prev && Math.abs(p.x - prev.x) <= 1 && Math.abs(p.y - prev.y) <= 1) {
      let again = null;
      try { again = await pageCenter(loc); } catch (e) { again = null; }
      if (again && Math.abs(again.x - p.x) <= 1 && Math.abs(again.y - p.y) <= 1) return again;
    }
    prev = p;
    await sleep(120);
  }
  return prev;
}
async function waitForMark(loc, timeoutMs) {
  const end = Date.now() + Math.max(300, timeoutMs || 1500);
  while (Date.now() < end) {
    await pump({ idleMs: 40, maxMs: 160 });
    let sel = null;
    try { sel = await pageMark(loc, "t" + (++markSeq)); } catch (e) { sel = null; }
    if (sel) return sel;
    await sleep(80);
  }
  return null;
}
async function settle(ms) {
  const wait = ms === undefined ? 140 : ms;
  await pump({ idleMs: wait, maxMs: Math.max(wait + 250, 500) });
  await sleep(80);
}
async function waitReadyAfterNav(timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await pump({ idleMs: 60, maxMs: 220 });
    try {
      const ready = await page.evaluate(() => document.readyState === "complete" || document.readyState === "interactive");
      if (ready) return true;
    } catch (e) {}
    await sleep(80);
  }
  return false;
}
function actionTimeout(step, fallback) {
  return step && Number.isInteger(step.timeoutMs) ? step.timeoutMs : fallback;
}
// ---------- checks / report state ----------
const checks = [];
const screenshots = [];
const timings = { startedAt: RUN_STARTED_AT, finishedAt: null, totalMs: null, marks: [] };
const flowStart = Date.now();
const finishInfo = { called: false, ok: false, error: null };
let fatalError = null;

function mark(name) {
  timings.marks.push({ name, atMs: Date.now() - flowStart });
}
function check(scenarioId, assertion, pass, detail) {
  checks.push({
    scenarioId,
    assert: assertion,
    pass: !!pass,
    detail: detail === undefined ? null : detail,
  });
  log("CHECK [s" + scenarioId + "] " + (pass ? "PASS" : "FAIL") + " " + assertion + " :: " + JSON.stringify(detail === undefined ? null : detail));
}
function stepName(step, idx) {
  return step && step.label ? String(step.label) : String(step.action) + " #" + (idx + 1);
}
function normText(s) {
  const t = String(s === null || s === undefined ? "" : s);
  let out = "";
  for (let i = 0; i < t.length; i++) {
    const c = t.charAt(i);
    if (c !== "*" && c.trim() !== "") out += c;
  }
  return out;
}
function assertionTimeout(step, fallback) {
  if (step && Number.isInteger(step.timeoutMs)) return step.timeoutMs;
  return fallback === undefined ? Math.min(1500, WAIT_FOR_TIMEOUT_MS) : fallback;
}
function bodyGet(obj, path) {
  let cur = obj;
  for (const seg of String(path).split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object" || !hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}
function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (typeof a === "object") {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] !== kb[i]) return false;
      if (!deepEqual(a[ka[i]], b[kb[i]])) return false;
    }
    return true;
  }
  return false;
}
function filterCalls(step) {
  const pool = step.scope === "all" ? state.allCalls : state.scenarioCalls;
  return pool.filter((c) => {
    if (step.mock !== undefined && c.mockId !== step.mock) return false;
    if (step.pathContains !== undefined && String(c.path || "").indexOf(step.pathContains) < 0) return false;
    if (step.method !== undefined && c.method !== step.method) return false;
    return true;
  });
}
function evaluateRequestAssertion(step, calls) {
  const filteredCount = calls.length;
  if (step.count !== undefined && filteredCount !== step.count) {
    return { ok: false, detail: { filteredCount, expectedCount: step.count } };
  }
  if (step.minCount !== undefined && filteredCount < step.minCount) {
    return { ok: false, detail: { filteredCount, minCount: step.minCount } };
  }
  if (step.maxCount !== undefined && filteredCount > step.maxCount) {
    return { ok: false, detail: { filteredCount, maxCount: step.maxCount } };
  }
  let selected = null;
  if (step.index !== undefined) {
    selected = calls[step.index] || null;
    if (!selected) return { ok: false, detail: { filteredCount, index: step.index, reason: "request index out of range" } };
  }
  const hasBodyAssert = !!(step.bodyEquals || step.bodyMatches || step.bodyKeys);
  if (hasBodyAssert && step.index === undefined) {
    selected = step.which === "first" ? (calls[0] || null) : (calls[calls.length - 1] || null);
    if (!selected) return { ok: false, detail: { filteredCount, reason: "no matching request for body assertion" } };
  }
  if (hasBodyAssert) {
    const body = selected ? selected.body : null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, detail: { filteredCount, reason: "request body is not a JSON object" } };
    }
    if (step.bodyEquals) {
      for (const p of Object.keys(step.bodyEquals)) {
        const actual = bodyGet(body, p);
        const expected = step.bodyEquals[p];
        if (!deepEqual(actual, expected)) {
          return { ok: false, detail: { filteredCount, bodyField: p, expected, actual: actual === undefined ? null : actual } };
        }
      }
    }
    if (step.bodyMatches) {
      for (const p of Object.keys(step.bodyMatches)) {
        const actual = bodyGet(body, p);
        let ok = false;
        try { ok = new RegExp(step.bodyMatches[p]).test(String(actual === undefined || actual === null ? "" : actual)); } catch (e) { ok = false; }
        if (!ok) return { ok: false, detail: { filteredCount, bodyMatchField: p, pattern: step.bodyMatches[p], actual: actual === undefined ? null : actual } };
      }
    }
    if (step.bodyKeys) {
      const actualKeys = Object.keys(body).sort();
      const expectedKeys = step.bodyKeys.slice().sort();
      const same = actualKeys.length === expectedKeys.length && actualKeys.every((k, i) => k === expectedKeys[i]);
      if (!same) return { ok: false, detail: { filteredCount, expectedKeys, actualKeys } };
    }
  }
  return { ok: true, detail: { filteredCount } };
}

// ---------- step execution ----------
async function runGoto(step) {
  const href = resolveTargetUrl(step.url);
  log("goto " + href);
  await page.goto(href, { timeout: 30000 });
  helperReady = false;
  await waitReadyAfterNav(5000);
  await pump({ idleMs: 120, maxMs: 500 });
  log("goto loaded " + href);
}
async function runReload() {
  await page.cdp("Page.reload", { ignoreCache: true });
  helperReady = false;
  await sleep(150);
  await waitReadyAfterNav(8000);
  await pump({ idleMs: 120, maxMs: 500 });
}
async function runWaitForUrl(step) {
  const timeout = actionTimeout(step, WAIT_FOR_TIMEOUT_MS);
  const expected = step.equals !== undefined ? resolveTargetUrl(step.equals) : null;
  const end = Date.now() + timeout;
  let last = "";
  while (Date.now() < end) {
    await pump({ idleMs: 60, maxMs: 250 });
    try { last = String(await pageLocation() || ""); } catch (e) { last = ""; }
    const ok = step.contains !== undefined ? last.indexOf(step.contains) >= 0 : last === expected;
    if (ok) {
      log("waitForUrl ok: " + last);
      return;
    }
    await sleep(80);
  }
  throw new Error("waitForUrl timeout, last=" + last.slice(0, 160));
}
async function runClick(step, isDouble) {
  const timeout = actionTimeout(step, 1500);
  const pos = await stableCenter(step.target, timeout);
  if (!pos) throw new Error("target not found/visible: " + JSON.stringify(step.target).slice(0, 200));
  const sel = await pageMark(step.target, "t" + (++markSeq));
  if (!sel) throw new Error("target vanished before click");
  const opts = { label: step.label || step.action };
  await page.mouse.click(pos.x, pos.y, opts);
  if (isDouble) {
    await sleep(80);
    await page.mouse.click(pos.x, pos.y, opts);
  }
  await settle(140);
}
async function runHover(step) {
  const pos = await stableCenter(step.target, actionTimeout(step, 1500));
  if (!pos) throw new Error("target not found/visible for hover");
  let moved = false;
  try {
    if (page.mouse && typeof page.mouse.move === "function") {
      await page.mouse.move(pos.x, pos.y);
      moved = true;
    }
  } catch (e) { moved = false; }
  if (!moved) await pageHover(step.target);
  await settle(120);
}
async function runFill(step) {
  const sel = await waitForMark(step.target, actionTimeout(step, 1800));
  if (!sel) throw new Error("target not found/visible for fill: " + JSON.stringify(step.target).slice(0, 200));
  await page.fill("loc=css=" + sel, step.value);
  await settle(120);
}
async function runSelect(step) {
  const sel = await waitForMark(step.target, actionTimeout(step, 1800));
  if (!sel) throw new Error("target not found/visible for select");
  try {
    if (typeof page.selectOption !== "function") throw new Error("selectOption unavailable");
    await page.selectOption("loc=css=" + sel, step.value);
  } catch (e) {
    await page.evaluate(([selector, value]) => {
      const el = document.querySelector(selector);
      if (!el) return false;
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }, [sel, step.value]);
  }
  await settle(120);
}
async function runPress(step) {
  if (step.target) {
    const focused = await pageFocus(step.target);
    if (!focused) throw new Error("target not found/visible for press");
  }
  let pressed = false;
  try {
    if (page.keyboard && typeof page.keyboard.press === "function") {
      await page.keyboard.press(step.key);
      pressed = true;
    }
  } catch (e) { pressed = false; }
  if (!pressed) await helperCall("dispatchKey", [step.key]);
  await settle(100);
}
async function runScroll(step) {
  let pos = null;
  if (step.target) {
    pos = await stableCenter(step.target, actionTimeout(step, 1500));
    if (!pos) throw new Error("target not found/visible for scroll");
  }
  if (step.dy !== undefined) {
    let wheeled = false;
    if (pos && page.mouse && typeof page.mouse.wheel === "function") {
      try {
        if (typeof page.mouse.move === "function") await page.mouse.move(pos.x, pos.y);
        await page.mouse.wheel(0, step.dy, { label: step.label || "scroll" });
        wheeled = true;
      } catch (e) { wheeled = false; }
    }
    if (!wheeled) await pageScrollBy(step.dy);
  }
  await settle(100);
}
async function runWaitFor(step) {
  const timeout = actionTimeout(step, WAIT_FOR_TIMEOUT_MS);
  if (step.request !== undefined) {
    const r = await pollNode(async () => {
      const calls = step.scope === "all" ? state.allCalls : state.scenarioCalls;
      const count = calls.filter((c) => c.mockId === step.request).length;
      return { ok: count >= step.minCount, count };
    }, timeout);
    if (!r.ok) throw new Error("waitFor request timeout: " + step.request + " count=" + String(r.count));
    log("waitFor request ok: " + step.request + " count=" + r.count);
    return;
  }
  const stateName = step.state;
  const loc = Object.assign({}, step.target, { visible: true });
  const r = await pollNode(async () => {
    const info = await pageInfo(loc);
    let ok = false;
    if (stateName === "visible") ok = info.exists && info.visible;
    else if (stateName === "hidden") ok = !info.exists;
    else if (stateName === "value") ok = info.exists && info.value === step.value;
    return { ok, info };
  }, timeout);
  if (!r.ok) throw new Error("waitFor timeout: " + stateName + " info=" + JSON.stringify(r.info || null).slice(0, 200));
  log("waitFor ok: " + stateName);
}
async function runExpectVisible(scenario, step, idx, wantVisible) {
  const loc = Object.assign({}, step.target, { visible: true });
  const r = await pollNode(async () => {
    const info = await pageInfo(loc);
    const ok = wantVisible ? (info.exists && info.visible) : !info.exists;
    return { ok, info };
  }, assertionTimeout(step));
  const pass = !!(r && r.ok);
  const detail = { info: r && r.info ? r.info : null };
  if (!pass && r && r.error) detail.error = r.error;
  check(scenario.id, stepName(step, idx), pass, detail);
}
async function runExpectText(scenario, step, idx) {
  const doNorm = step.normalize !== false;
  const r = await pollNode(async () => {
    const info = await pageInfo(step.target);
    const actual = doNorm ? info.text : (info.rawText === null ? "" : String(info.rawText));
    let ok = false;
    if (step.equals !== undefined) {
      const want = doNorm ? normText(step.equals) : step.equals;
      ok = info.exists && actual === want;
    } else if (step.contains !== undefined) {
      const want = doNorm ? normText(step.contains) : step.contains;
      ok = info.exists && actual.indexOf(want) >= 0;
    } else if (step.matches !== undefined) {
      try { ok = info.exists && new RegExp(step.matches).test(actual); } catch (e) { ok = false; }
    }
    return { ok, info, actual };
  }, assertionTimeout(step));
  const pass = !!(r && r.ok);
  const detail = { actual: r && r.actual !== undefined ? r.actual : null, info: r && r.info ? r.info : null };
  if (!pass && r && r.error) detail.error = r.error;
  check(scenario.id, stepName(step, idx), pass, detail);
}
async function runExpectValue(scenario, step, idx) {
  const r = await pollNode(async () => {
    const info = await pageInfo(step.target);
    const actual = info.value;
    let ok = false;
    if (info.exists && actual !== null && actual !== undefined) {
      if (step.equals !== undefined) ok = actual === step.equals;
      else if (step.matches !== undefined) {
        try { ok = new RegExp(step.matches).test(String(actual)); } catch (e) { ok = false; }
      }
    }
    return { ok, info, actual };
  }, assertionTimeout(step));
  const pass = !!(r && r.ok);
  const detail = { actual: r && r.actual !== undefined ? r.actual : null, info: r && r.info ? r.info : null };
  if (!pass && r && r.error) detail.error = r.error;
  check(scenario.id, stepName(step, idx), pass, detail);
}
async function runExpectCount(scenario, step, idx) {
  const r = await pollNode(async () => {
    const info = await pageInfo(step.target);
    let ok = true;
    if (step.count !== undefined) ok = ok && info.count === step.count;
    if (step.minCount !== undefined) ok = ok && info.count >= step.minCount;
    if (step.maxCount !== undefined) ok = ok && info.count <= step.maxCount;
    return { ok, info, count: info.count };
  }, assertionTimeout(step));
  const pass = !!(r && r.ok);
  const detail = { count: r && typeof r.count === "number" ? r.count : null, info: r && r.info ? r.info : null };
  if (!pass && r && r.error) detail.error = r.error;
  check(scenario.id, stepName(step, idx), pass, detail);
}
async function runExpectDisabled(scenario, step, idx) {
  const want = step.equals !== false;
  const r = await pollNode(async () => {
    const info = await pageInfo(step.target);
    const ok = info.exists && info.disabled === want;
    return { ok, info };
  }, assertionTimeout(step));
  const pass = !!(r && r.ok);
  const detail = { expectedDisabled: want, info: r && r.info ? r.info : null };
  if (!pass && r && r.error) detail.error = r.error;
  check(scenario.id, stepName(step, idx), pass, detail);
}
async function runExpectRequest(scenario, step, idx) {
  const timeout = assertionTimeout(step, 1600);
  const r = await pollNode(async () => {
    const calls = filterCalls(step);
    const ev = evaluateRequestAssertion(step, calls);
    return { ok: ev.ok, detail: ev.detail };
  }, timeout);
  const pass = !!(r && r.ok);
  const detail = r && r.detail ? r.detail : {};
  if (!pass && r && r.error) detail.error = r.error;
  check(scenario.id, stepName(step, idx), pass, detail);
}
async function runExpectNoRequest(scenario, step, idx) {
  await pump({ idleMs: 250, maxMs: 650 });
  await sleep(80);
  const calls = filterCalls(step);
  const ok = calls.length === 0;
  const detail = { filteredCount: calls.length };
  if (calls.length) detail.first = { mockId: calls[0].mockId, method: calls[0].method, path: calls[0].path.slice(0, 160) };
  check(scenario.id, stepName(step, idx), ok, detail);
}
async function runScreenshot(scenario, step, idx) {
  const dest = nodePath.join(SHOTS_DIR, step.name);
  await page.screenshot({ path: dest });
  const bytes = sizeOf(dest);
  screenshots.push({
    name: step.name,
    scenarioKey: scenario.key,
    step: idx + 1,
    label: step.label || step.action,
    path: dest,
    bytes,
  });
  log("screenshot " + step.name + " -> " + bytes + " bytes (" + scenario.key + ")");
  if (bytes <= 0) throw new Error("screenshot file is empty: " + step.name);
}

async function executeStep(scenario, step, idx) {
  switch (step.action) {
    case "goto": return runGoto(step);
    case "reload": return runReload(step);
    case "waitForUrl": return runWaitForUrl(step);
    case "click": return runClick(step, false);
    case "dblclick": return runClick(step, true);
    case "hover": return runHover(step);
    case "fill": return runFill(step);
    case "select": return runSelect(step);
    case "press": return runPress(step);
    case "scroll": return runScroll(step);
    case "waitFor": return runWaitFor(step);
    case "expectVisible": return runExpectVisible(scenario, step, idx, true);
    case "expectHidden": return runExpectVisible(scenario, step, idx, false);
    case "expectText": return runExpectText(scenario, step, idx);
    case "expectValue": return runExpectValue(scenario, step, idx);
    case "expectCount": return runExpectCount(scenario, step, idx);
    case "expectDisabled": return runExpectDisabled(scenario, step, idx);
    case "expectRequest": return runExpectRequest(scenario, step, idx);
    case "expectNoRequest": return runExpectNoRequest(scenario, step, idx);
    case "screenshot": return runScreenshot(scenario, step, idx);
    default: throw new Error("unsupported action: " + String(step.action));
  }
}
// ---------- lifecycle / scenarios ----------
let blockedAtEnd = [];
let blockedCaptured = false;

async function captureBlocked() {
  if (blockedCaptured || !page) return;
  try {
    const b = await pageBlocked();
    blockedAtEnd = Array.isArray(b) ? b.map((u) => String(u).slice(0, 160)) : [];
    blockedCaptured = true;
  } catch (e) {
    log("blocked capture error: " + String((e && e.message) || e));
  }
}

async function runScenarios() {
  for (const sc of SCENARIOS) {
    resetScenarioState(sc.key);
    log("scenario start #" + sc.id + " " + sc.key + " (" + sc.name + ")");
    for (let i = 0; i < sc.steps.length; i++) {
      const step = sc.steps[i];
      try {
        await executeStep(sc, step, i);
      } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 300);
        check(sc.id, stepName(step, i), false, { action: step.action, error: msg });
        log("step failed [" + sc.key + " #" + (i + 1) + " " + step.action + "]: " + msg);
      }
    }
    if (!checks.some((c) => c.scenarioId === sc.id)) {
      check(sc.id, "场景未产生任何断言", false, { key: sc.key });
    }
    log("scenario end #" + sc.id + " " + sc.key);
  }
}

async function runFlow() {
  mark("start");
  task = await createTaskSpace(SPACE_NAME);
  log("task space created: " + SPACE_NAME + " (attempt " + ATTEMPT + ", mode " + MODE + ", spec " + SPEC_ID + ")");
  page = task.page("p1");
  try { await page.events(); } catch (e) { log("initial events drain: " + String((e && e.message) || e)); }

  const initSource = buildInitScript(INITIAL_STORAGE, faultCssFor(activeFault), ALLOW_HOSTS);
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: initSource });
  const apiPatterns = Array.isArray(SPEC.apiPatterns) ? SPEC.apiPatterns : [];
  if (apiPatterns.length) {
    const patterns = apiPatterns.map((urlPattern) => ({ urlPattern, requestStage: "Request" }));
    await page.cdp("Fetch.enable", { patterns });
    fetchEnabled = true;
  }
  mark("cdp-ready");
  log("engine start spec=" + SPEC_ID + " mode=" + MODE + " scenarios=" + SCENARIOS.length +
    " activeFault=" + (activeFault ? activeFault.name + ":" + activeFault.type : "none"));
  await runScenarios();
  await captureBlocked();
  mark("flow-end");
}

// ---------- finalize / report ----------
function buildReport() {
  const scenarios = SCENARIOS.map((def) => {
    let cs = checks.filter((c) => c.scenarioId === def.id);
    if (!cs.length) {
      cs = [{ scenarioId: def.id, assert: "场景未产生任何断言", pass: false, detail: { key: def.key } }];
    }
    const status = cs.every((c) => c.pass) ? "PASS" : "FAIL";
    return {
      id: def.id,
      key: def.key,
      name: def.name,
      status,
      checks: cs.map((c) => ({ assert: c.assert, pass: c.pass, detail: c.detail })),
    };
  });
  const failedScenarios = scenarios
    .filter((s) => s.status !== "PASS")
    .map((s) => ({
      id: s.id,
      key: s.key,
      name: s.name,
      failedChecks: s.checks.filter((c) => !c.pass).map((c) => c.assert),
    }));
  const allPass = failedScenarios.length === 0 && !fatalError;
  const verdict = fatalError ? "ERROR" : allPass ? "PASS" : "FAIL";
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    runId: RUN_ID,
    specId: SPEC_ID,
    specHash: SPEC_HASH,
    title: SPEC_TITLE,
    branch: BRANCH,
    commit: COMMIT,
    mode: MODE,
    negativeFault: NEG_FAULT,
    attempt: ATTEMPT,
    target: {
      baseUrl: BASE_URL,
      urlWhitelist: ["127.0.0.1", "localhost", "::1", ...ALLOW_HOSTS],
    },
    verdict,
    failedScenarios,
    scenarios,
    requests: {
      mocked: state.mocked,
      apiCallsTotal: state.allCalls.length,
      apiCalls: state.allCalls.slice(-500).map(publicCall),
      captured: state.captures.slice(-200),
      faultInjected: state.faultCalls.slice(-200),
      mockErrors: state.mockErrors.slice(-100),
      blocked: blockedAtEnd,
      blockedCaptured,
    },
    screenshots: screenshots.map((s) => ({
      name: s.name,
      scenarioKey: s.scenarioKey,
      step: s.step,
      label: s.label,
      path: s.path,
      bytes: sizeOf(s.path),
    })),
    timings,
    finish: finishInfo,
    error: fatalError,
  };
}

function validateReportShape(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const requiredKeys = [
    "schemaVersion", "generatedAt", "runId", "specId", "specHash", "title",
    "branch", "commit", "mode", "negativeFault", "attempt", "target", "verdict",
    "failedScenarios", "scenarios", "requests", "screenshots", "timings", "finish", "error",
  ];
  if (!requiredKeys.every((k) => hasOwn(parsed, k))) return false;
  if (parsed.schemaVersion !== 1) return false;
  if (parsed.specId !== SPEC_ID) return false;
  if (parsed.specHash !== SPEC_HASH) return false;
  if (!parsed.target || typeof parsed.target.baseUrl !== "string") return false;
  if (!Array.isArray(parsed.scenarios) || parsed.scenarios.length !== SCENARIOS.length) return false;
  if (!Array.isArray(parsed.failedScenarios)) return false;
  if (!Array.isArray(parsed.screenshots) || parsed.screenshots.length !== DECLARED_SHOTS.length) return false;
  if (!parsed.screenshots.every((s) => s && typeof s.path === "string" && s.path.length > 0 && typeof s.name === "string")) return false;
  if (!parsed.requests || !Array.isArray(parsed.requests.apiCalls) || !Array.isArray(parsed.requests.mockErrors)) return false;
  if (!parsed.finish || typeof parsed.finish !== "object") return false;
  if (!parsed.timings || typeof parsed.timings !== "object") return false;
  return true;
}

function scanLeak(text, where) {
  const reasons = [];
  const raw = String(text || "");
  for (const secret of SECRET_VALUES) {
    if (secret && raw.indexOf(secret) >= 0) reasons.push(where + ":spec-secret");
  }
  if (/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/i.test(raw)) reasons.push(where + ":bearer-like");
  if (/\b(?:mul_|mcn_|pat_)[A-Za-z0-9_-]{6,}/.test(raw)) reasons.push(where + ":token-prefix-like");
  if (/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(raw)) reasons.push(where + ":jwt-like");
  return reasons;
}

async function finalize() {
  timings.finishedAt = new Date().toISOString();
  timings.totalMs = Date.now() - flowStart;
  let faultStyleApplied = false;
  try {
    if (page && activeFault && (activeFault.type === "hideSelector" || activeFault.type === "noopSelector")) {
      faultStyleApplied = !!(await pageFaultStyle());
      if (faultStyleApplied) {
        state.faultCalls.push({
          type: activeFault.type,
          fault: activeFault.name,
          selector: activeFault.selector,
          at: new Date().toISOString(),
        });
      }
    }
  } catch (e) { log("fault style capture error: " + String((e && e.message) || e)); }
  try { if (page) await captureBlocked(); } catch (e) { log("capture blocked before finish error: " + String((e && e.message) || e)); }
  try {
    if (fetchEnabled && page) {
      await page.cdp("Fetch.disable", {});
      fetchEnabled = false;
    }
  } catch (e) { log("Fetch.disable error: " + String((e && e.message) || e)); }
  if (task) {
    try {
      await task.finish({ keep: [] });
      finishInfo.called = true;
      finishInfo.ok = true;
      finishInfo.error = null;
      log("task.finish({keep: []}) ok");
    } catch (e) {
      finishInfo.called = true;
      finishInfo.ok = false;
      finishInfo.error = String((e && e.message) || e).slice(0, 200);
      log("task.finish error: " + finishInfo.error);
    }
  }

  const reportScenarioId = REPORT_SCENARIO_ID;
  const shotNames = screenshots.map((s) => s.name);
  const shotsComplete = DECLARED_SHOTS.length > 0 &&
    shotNames.length === DECLARED_SHOTS.length &&
    DECLARED_SHOTS.every((n) => shotNames.indexOf(n) >= 0 && sizeOf(nodePath.join(SHOTS_DIR, n)) > 1000);
  check(reportScenarioId, "运行结束已关闭 TaskSpace（task.finish ok，无残留标签页）", finishInfo.called && finishInfo.ok === true, Object.assign({}, finishInfo));
  check(reportScenarioId, "无越界/外连请求被拦截", blockedCaptured && blockedAtEnd.length === 0, {
    blockedCaptured,
    blocked: blockedAtEnd,
  });
  check(reportScenarioId, "关键节点截图齐全且非空（" + DECLARED_SHOTS.length + " 张）", shotsComplete, {
    shots: DECLARED_SHOTS.map((n) => ({ name: n, bytes: sizeOf(nodePath.join(SHOTS_DIR, n)) })),
  });
  check(reportScenarioId, "Mock 接口调用成功且无 mock 错误", state.mockErrors.length === 0 && state.mocked > 0, {
    mocked: state.mocked,
    mockErrors: state.mockErrors,
  });
  if (activeFault) {
    const cssFault = activeFault.type === "hideSelector" || activeFault.type === "noopSelector";
    const faultCount = state.faultCalls.filter((c) => c.type === activeFault.type).length;
    const injectedOk = cssFault ? faultStyleApplied : faultCount > 0;
    check(reportScenarioId, "负向故障已实际注入（faultInjected 有记录）", injectedOk, {
      negativeFault: activeFault.name,
      faultType: activeFault.type,
      injected: cssFault ? faultStyleApplied : faultCount,
    });
  }

  // First write (draft) then read back to validate report structure.
  let report = buildReport();
  let draftOk = false;
  let draftBytes = 0;
  try {
    writeFileAtomic(REPORT_PATH, JSON.stringify(report, null, 2));
    const rawDraft = fs.readFileSync(REPORT_PATH, "utf8");
    draftBytes = rawDraft.length;
    draftOk = validateReportShape(JSON.parse(rawDraft));
  } catch (e) {
    log("draft report write/read error: " + String((e && e.message) || e));
  }
  check(reportScenarioId, "统一 JSON 报告已写入且结构完整（verdict、失败场景、请求捕获、截图路径）", draftOk, {
    reportPath: REPORT_PATH,
    draftBytes,
    screenshots: DECLARED_SHOTS.length,
  });

  // Leak scan over report draft and verify log.
  let leakReasons = [];
  try {
    leakReasons = leakReasons.concat(scanLeak(fs.readFileSync(REPORT_PATH, "utf8"), "report"));
    leakReasons = leakReasons.concat(scanLeak(fs.readFileSync(LOG_PATH, "utf8"), "log"));
  } catch (e) {
    leakReasons.push("scan-error:" + String((e && e.message) || e).slice(0, 120));
  }
  check(reportScenarioId, "报告与日志不含 mock 凭据/真实凭据内容", leakReasons.length === 0, {
    leakReasons,
  });

  // Second write (final verdict including report self-checks) and read back.
  report = buildReport();
  let finalOk = false;
  try {
    writeFileAtomic(REPORT_PATH, JSON.stringify(report, null, 2));
    const parsed = JSON.parse(fs.readFileSync(REPORT_PATH, "utf8"));
    finalOk = validateReportShape(parsed) &&
      parsed.verdict === report.verdict &&
      parsed.failedScenarios.length === report.failedScenarios.length;
  } catch (e) {
    log("final report write/read error: " + String((e && e.message) || e));
  }
  if (!finalOk) {
    report = buildReport();
    report.verdict = "ERROR";
    report.error = report.error || { message: "final report write/verify failed" };
    try { writeFileAtomic(REPORT_PATH, JSON.stringify(report, null, 2)); } catch (e) {}
  }
  return report;
}

// ---------- entry ----------
let finalReport = null;
try {
  await runFlow();
} catch (e) {
  fatalError = {
    message: String((e && e.message) || e).slice(0, 500),
    stack: String((e && e.stack) || "").split(/\r?\n/).slice(0, 8).join("\n").slice(0, 1500),
  };
  log("FATAL " + fatalError.message + "\n" + fatalError.stack);
}
try {
  finalReport = await finalize();
} catch (e) {
  log("finalize error: " + String((e && e.message) || e));
  try {
    writeFileAtomic(
      REPORT_PATH,
      JSON.stringify(
        {
          schemaVersion: 1,
          generatedAt: new Date().toISOString(),
          runId: RUN_ID,
          specId: SPEC_ID,
          specHash: SPEC_HASH,
          title: SPEC_TITLE,
          branch: BRANCH,
          commit: COMMIT,
          mode: MODE,
          negativeFault: NEG_FAULT,
          attempt: ATTEMPT,
          target: { baseUrl: BASE_URL, urlWhitelist: ["127.0.0.1", "localhost", "::1", ...ALLOW_HOSTS] },
          verdict: "ERROR",
          failedScenarios: [],
          scenarios: [],
          requests: { mocked: state.mocked, apiCalls: [], captured: [], faultInjected: [], mockErrors: state.mockErrors, blocked: blockedAtEnd, blockedCaptured },
          screenshots,
          timings,
          finish: finishInfo,
          error: { message: String((e && e.message) || e).slice(0, 500) },
        },
        null,
        2,
      ),
    );
  } catch (e2) {}
}
const exitVerdict = finalReport && finalReport.verdict ? finalReport.verdict : "ERROR";
try {
  process.stdout.write("ui-verify/engine: done verdict=" + exitVerdict + "\n");
} catch (e) {}
process.exit(exitVerdict === "PASS" ? 0 : 1);



