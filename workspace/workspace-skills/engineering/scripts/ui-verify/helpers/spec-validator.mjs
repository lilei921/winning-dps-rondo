// Strict validator for task-level ui-verify.spec.json (declarative JSON only).
// No eval / arbitrary JS / external URLs; unknown fields, actions, faults and tokens are rejected.
import { createHash } from "node:crypto";

export const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];
export const SCHEMA_VERSION = 1;
export const ALLOWED_ACTIONS = [
  "goto", "reload", "waitForUrl",
  "click", "dblclick", "fill", "select", "hover", "press", "scroll",
  "waitFor", "expectVisible", "expectHidden", "expectText", "expectValue", "expectCount", "expectDisabled",
  "expectRequest", "expectNoRequest", "screenshot",
];
export const ALLOWED_FAULT_TYPES = ["hideSelector", "noopSelector", "failMock", "dropRequest"];

const SAFE_OBJ_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SELECTOR_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const FIELD_RE = /^[A-Za-z0-9_$-]+$/;
const METHOD_SET = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "*"]);

export class SpecValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SpecValidationError";
  }
}

function hasControl(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) return true;
  }
  return false;
}
function hasBrace(s) {
  return s.includes(String.fromCharCode(123)) || s.includes(String.fromCharCode(125));
}
function fail(where, message) {
  throw new SpecValidationError(`${where}: ${message}`);
}
function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
function assertPlainObject(v, where) {
  if (!isPlainObject(v)) fail(where, "must be a plain JSON object");
}
function assertAllowedKeys(obj, allowed, where) {
  const set = allowed instanceof Set ? allowed : new Set(allowed);
  for (const k of Object.keys(obj)) {
    if (SAFE_OBJ_KEYS.has(k)) fail(where, `unsafe key "${k}"`);
    if (!set.has(k)) fail(where, `unknown field "${k}"`);
  }
}
function assertString(v, where, opts) {
  const min = opts && opts.min !== undefined ? opts.min : 1;
  const max = opts && opts.max !== undefined ? opts.max : 4000;
  const pattern = opts && opts.pattern ? opts.pattern : null;
  if (typeof v !== "string") fail(where, "must be a string");
  if (v.length < min || v.length > max) fail(where, `length must be ${min}..${max}`);
  if (hasControl(v)) fail(where, "contains control characters");
  if (pattern && !pattern.test(v)) fail(where, `invalid value "${v.slice(0, 60)}"`);
  return v;
}
function assertInteger(v, where, opts) {
  const min = opts && opts.min !== undefined ? opts.min : -Infinity;
  const max = opts && opts.max !== undefined ? opts.max : Infinity;
  if (!Number.isInteger(v) || v < min || v > max) fail(where, `must be an integer within ${min}..${max}`);
  return v;
}
function assertArray(v, where, opts) {
  const min = opts && opts.min !== undefined ? opts.min : 0;
  const max = opts && opts.max !== undefined ? opts.max : Infinity;
  if (!Array.isArray(v)) fail(where, "must be an array");
  if (v.length < min || v.length > max) fail(where, `must contain ${min}..${max} items`);
  return v;
}
export function hasForbiddenToken(s) {
  const lower = String(s).toLowerCase();
  return lower.includes("javascript:") || lower.includes("<script") || lower.includes("</script") || lower.includes("{{") || lower.includes("}}");
}
function checkNoHardEscape(str, where) {
  if (hasForbiddenToken(str)) fail(where, "contains forbidden token/script marker");
}
// ---------- template tokens (declarative only) ----------
function validPathSegment(seg) {
  return seg.length > 0 && /^[A-Za-z0-9_$-]+$/.test(seg);
}
function validateTemplateToken(token, where, opts) {
  if (!token) fail(where, "empty template token");
  if (token === "autoId") {
    if (!opts.allowAutoId) fail(where, "autoId token not allowed here");
    return;
  }
  if (token.startsWith("collection:")) {
    if (!opts.allowCollection) fail(where, "collection token not allowed here");
    let rest = token.slice("collection:".length);
    if (rest.endsWith(".length")) rest = rest.slice(0, -".length".length);
    if (!SAFE_NAME_RE.test(rest) || !opts.collections.has(rest)) fail(where, `unknown collection token "${token.slice(0, 80)}"`);
    return;
  }
  if (token === "request.body" || token === "request.query") {
    if (!opts.allowRequest) fail(where, "request token not allowed here");
    return;
  }
  if (token.startsWith("request.body.") || token.startsWith("request.query.")) {
    if (!opts.allowRequest) fail(where, "request token not allowed here");
    const prefix = token.startsWith("request.body.") ? "request.body." : "request.query.";
    const parts = token.slice(prefix.length).split(".");
    if (!parts.length || parts.some((p) => !validPathSegment(p))) fail(where, `invalid request path token "${token.slice(0, 80)}"`);
    return;
  }
  fail(where, `unknown/forbidden template token "${token.slice(0, 80)}"`);
}
function validateTemplateString(str, where, opts) {
  assertString(str, where, { min: 0, max: 4000 });
  let i = 0;
  while (i < str.length) {
    const open = str.indexOf("{{", i);
    const strayClose = str.indexOf("}}", i);
    if (open < 0) {
      if (strayClose >= 0) fail(where, "unbalanced template braces");
      break;
    }
    if (strayClose >= 0 && strayClose < open) fail(where, "unbalanced template braces");
    const close = str.indexOf("}}", open + 2);
    if (close < 0) fail(where, "unclosed template token");
    const inner = str.slice(open + 2, close);
    if (inner.includes("{{") || inner.includes("}}")) fail(where, "nested template braces");
    validateTemplateToken(inner.trim(), where, opts);
    i = close + 2;
  }
}
function validateTemplateValue(value, where, opts, depth = 0) {
  if (depth > 12) fail(where, "value nesting too deep");
  if (typeof value === "string") {
    validateTemplateString(value, where, opts);
    return;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => validateTemplateValue(v, `${where}[${i}]`, opts, depth + 1));
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (SAFE_OBJ_KEYS.has(k)) fail(where, `unsafe key "${k}"`);
      if (k.includes("{{") || k.includes("}}")) fail(where, "template brace in object key");
      validateTemplateValue(v, `${where}.${k}`, opts, depth + 1);
    }
    return;
  }
  fail(where, "unsupported JSON value");
}

// ---------- URLs ----------
export function validateLocalUrl(raw, where, opts) {
  const allowRelative = !opts || opts.allowRelative !== false;
  assertString(raw, where, { min: 1, max: 1000 });
  checkNoHardEscape(raw, where);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    let u;
    try { u = new URL(raw); } catch (e) { fail(where, `invalid URL "${raw.slice(0, 100)}"`); }
    if (u.protocol !== "http:" && u.protocol !== "https:") fail(where, "URL must be http(s)");
    if (u.username || u.password) fail(where, "URL must not contain credentials");
    if (!LOCAL_HOSTS.includes(u.hostname.toLowerCase())) fail(where, `external URL host not allowed: ${u.hostname}`);
    return u.href;
  }
  if (!allowRelative) fail(where, "absolute localhost URL required");
  if (raw.startsWith("//")) fail(where, "protocol-relative URL not allowed");
  if (raw.includes(String.fromCharCode(92))) fail(where, "backslash not allowed in URL");
  return raw;
}

// ---------- locators ----------
const LOCATOR_KEYS = new Set(["ref", "css", "role", "name", "text", "tag", "testId", "formItem", "within", "containsText", "equalsText", "visible", "pick"]);
const FORM_ITEM_KEYS = new Set(["css", "labelCss", "label"]);

function validateLocatorNode(raw, where, rawSelectors, stack) {
  assertPlainObject(raw, where);
  assertAllowedKeys(raw, LOCATOR_KEYS, where);
  if ("ref" in raw) {
    if (Object.keys(raw).length !== 1) fail(where, "ref locator must not contain other fields");
    assertString(raw.ref, `${where}.ref`, { min: 1, max: 100, pattern: SELECTOR_NAME_RE });
    if (stack.includes(raw.ref)) fail(where, `locator ref cycle: ${[...stack, raw.ref].join(" -> ")}`);
    if (!(raw.ref in rawSelectors)) fail(where, `unknown selector ref "${raw.ref}"`);
    return validateLocatorNode(rawSelectors[raw.ref], where, rawSelectors, [...stack, raw.ref]);
  }
  const out = {};
  let hasPrimary = false;
  if ("css" in raw) {
    assertString(raw.css, `${where}.css`, { min: 1, max: 1000 });
    checkNoHardEscape(raw.css, `${where}.css`);
    if (hasBrace(raw.css)) fail(`${where}.css`, "CSS selector must not contain braces");
    const lower = raw.css.toLowerCase();
    if (lower.includes("url(") || lower.includes("expression(")) fail(`${where}.css`, "forbidden CSS function");
    out.css = raw.css;
    hasPrimary = true;
  }
  if ("role" in raw) {
    assertString(raw.role, `${where}.role`, { min: 1, max: 40, pattern: /^[A-Za-z-]+$/ });
    if (!("name" in raw)) fail(where, "role locator requires name");
    out.role = raw.role.toLowerCase();
    hasPrimary = true;
  }
  if ("name" in raw) {
    assertString(raw.name, `${where}.name`, { min: 1, max: 200 });
    checkNoHardEscape(raw.name, `${where}.name`);
    if (!("role" in raw)) fail(where, "name is only allowed with role");
    out.name = raw.name;
  }
  if ("text" in raw) {
    assertString(raw.text, `${where}.text`, { min: 1, max: 200 });
    checkNoHardEscape(raw.text, `${where}.text`);
    out.text = raw.text;
    hasPrimary = true;
  }
  if ("tag" in raw) {
    if (!("text" in raw)) fail(where, "tag is only allowed with text");
    assertString(raw.tag, `${where}.tag`, { min: 1, max: 40, pattern: /^[A-Za-z][A-Za-z0-9-]*$/ });
    out.tag = raw.tag;
  }
  if ("testId" in raw) {
    assertString(raw.testId, `${where}.testId`, { min: 1, max: 200 });
    checkNoHardEscape(raw.testId, `${where}.testId`);
    out.testId = raw.testId;
    hasPrimary = true;
  }
  if ("formItem" in raw) {
    const fi = raw.formItem;
    assertPlainObject(fi, `${where}.formItem`);
    assertAllowedKeys(fi, FORM_ITEM_KEYS, `${where}.formItem`);
    for (const k of ["css", "labelCss", "label"]) {
      if (!(k in fi)) fail(`${where}.formItem`, `missing required field "${k}"`);
      assertString(fi[k], `${where}.formItem.${k}`, { min: 1, max: k === "label" ? 200 : 500 });
      checkNoHardEscape(fi[k], `${where}.formItem.${k}`);
    }
    if (hasBrace(fi.css) || hasBrace(fi.labelCss)) fail(`${where}.formItem`, "CSS selector must not contain braces");
    out.formItem = { css: fi.css, labelCss: fi.labelCss, label: fi.label };
    hasPrimary = true;
  }
  if ("within" in raw) {
    out.within = validateLocatorNode(raw.within, `${where}.within`, rawSelectors, stack);
    hasPrimary = true;
  }
  for (const k of ["containsText", "equalsText"]) {
    if (k in raw) {
      assertString(raw[k], `${where}.${k}`, { min: 1, max: 200 });
      checkNoHardEscape(raw[k], `${where}.${k}`);
      out[k] = raw[k];
    }
  }
  if ("visible" in raw) {
    if (raw.visible !== "any" && typeof raw.visible !== "boolean") fail(`${where}.visible`, "must be boolean or \"any\"");
    out.visible = raw.visible;
  } else {
    out.visible = true;
  }
  if ("pick" in raw) {
    if (raw.pick !== "first" && raw.pick !== "last") fail(`${where}.pick`, "must be \"first\" or \"last\"");
    out.pick = raw.pick;
  } else {
    out.pick = "first";
  }
  if (!hasPrimary) fail(where, "locator requires one of css/role/text/testId/formItem/within");
  return out;
}
function expandSelectors(rawSpec) {
  if (rawSpec.selectors === undefined) return {};
  assertPlainObject(rawSpec.selectors, "selectors");
  const rawSelectors = rawSpec.selectors;
  const expanded = {};
  for (const name of Object.keys(rawSelectors)) {
    if (!SELECTOR_NAME_RE.test(name)) fail(`selectors.${name}`, "selector name must match [A-Za-z][A-Za-z0-9_-]*");
    expanded[name] = validateLocatorNode(rawSelectors[name], `selectors.${name}`, rawSelectors, [name]);
  }
  return expanded;
}
// ---------- plain JSON data ----------
function validateJsonData(value, where, depth = 0, opts = {}) {
  const maxString = opts.maxString !== undefined ? opts.maxString : 4000;
  if (depth > 12) fail(where, "data nesting too deep");
  if (value === null) return;
  if (typeof value === "string") {
    assertString(value, where, { min: 0, max: maxString });
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(where, "number must be finite");
    return;
  }
  if (typeof value === "boolean") return;
  if (Array.isArray(value)) {
    if (value.length > 1000) fail(where, "array too large");
    value.forEach((v, i) => validateJsonData(v, `${where}[${i}]`, depth + 1, opts));
    return;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 200) fail(where, "object too large");
    for (const k of keys) {
      if (SAFE_OBJ_KEYS.has(k)) fail(where, `unsafe key "${k}"`);
      if (k.length < 1 || k.length > 200) fail(where, "invalid object key length");
      if (hasControl(k)) fail(where, "control character in object key");
      validateJsonData(value[k], `${where}.${k}`, depth + 1, opts);
    }
    return;
  }
  fail(where, "unsupported JSON value");
}

function validateCollections(raw) {
  if (raw === undefined) return { collections: {}, names: new Set() };
  assertPlainObject(raw, "collections");
  const out = {};
  const names = new Set();
  for (const name of Object.keys(raw)) {
    if (!SAFE_NAME_RE.test(name)) fail(`collections.${name}`, "collection name must match [A-Za-z0-9._-]+");
    assertArray(raw[name], `collections.${name}`, { max: 500 });
    const rows = raw[name].map((row, i) => {
      assertPlainObject(row, `collections.${name}[${i}]`);
      validateJsonData(row, `collections.${name}[${i}]`, 0, { maxString: 4000 });
      return JSON.parse(JSON.stringify(row));
    });
    out[name] = rows;
    names.add(name);
  }
  return { collections: out, names };
}

function validateStorage(raw) {
  if (raw === undefined) return {};
  assertPlainObject(raw, "initialStorage");
  const out = {};
  for (const k of Object.keys(raw)) {
    if (SAFE_OBJ_KEYS.has(k)) fail("initialStorage", `unsafe key "${k}"`);
    assertString(k, "initialStorage key", { min: 1, max: 128 });
    if (k.includes("{{") || k.includes("}}")) fail("initialStorage", "template brace in storage key");
    assertString(raw[k], `initialStorage.${k}`, { min: 0, max: 2000 });
    out[k] = raw[k];
  }
  return out;
}

function validateSecrets(raw) {
  if (raw === undefined) return [];
  assertArray(raw, "secrets", { max: 32 });
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i];
    assertString(s, `secrets[${i}]`, { min: 4, max: 512 });
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

// ---------- mocks ----------
const MOCK_KEYS = new Set(["id", "method", "pathContains", "status", "delayMs", "response", "capture", "onRequest"]);
const ONREQUEST_KEYS = new Set(["collection", "op", "match", "update", "insert", "position", "autoIdPrefix"]);
const MATCH_KEYS = new Set(["field", "from"]);

function validateTemplateMap(map, where, opts) {
  assertPlainObject(map, where);
  const keys = Object.keys(map);
  if (!keys.length) fail(where, "must not be empty");
  const out = {};
  for (const k of keys) {
    if (SAFE_OBJ_KEYS.has(k) || !FIELD_RE.test(k)) fail(where, `invalid field name "${k.slice(0, 40)}"`);
    const v = map[k];
    if (typeof v === "string") {
      validateTemplateString(v, `${where}.${k}`, opts);
      out[k] = v;
    } else if (v === null || typeof v === "number" || typeof v === "boolean") {
      validateJsonData(v, `${where}.${k}`, 0, { maxString: 200 });
      out[k] = v;
    } else {
      fail(`${where}.${k}`, "must be a string/number/boolean/null template value");
    }
  }
  return out;
}

function validateMocks(rawMocks, collections, collectionNames) {
  if (rawMocks === undefined) return [];
  assertArray(rawMocks, "mocks", { max: 100 });
  const out = [];
  const ids = new Set();
  for (let i = 0; i < rawMocks.length; i++) {
    const where = `mocks[${i}]`;
    const raw = rawMocks[i];
    assertPlainObject(raw, where);
    assertAllowedKeys(raw, MOCK_KEYS, where);
    if (!("id" in raw)) fail(where, "missing required field \"id\"");
    assertString(raw.id, `${where}.id`, { min: 1, max: 64, pattern: SAFE_NAME_RE });
    if (ids.has(raw.id)) fail(`${where}.id`, `duplicate mock id "${raw.id}"`);
    ids.add(raw.id);
    if (!("pathContains" in raw)) fail(where, "missing required field \"pathContains\"");
    assertString(raw.pathContains, `${where}.pathContains`, { min: 1, max: 300 });
    checkNoHardEscape(raw.pathContains, `${where}.pathContains`);
    if (raw.pathContains.includes("://")) fail(`${where}.pathContains`, "must be a path fragment, not a URL");
    let method = "*";
    if ("method" in raw) {
      assertString(raw.method, `${where}.method`, { min: 1, max: 10, pattern: /^[A-Za-z*]+$/ });
      method = raw.method.toUpperCase();
      if (!METHOD_SET.has(method)) fail(`${where}.method`, `unsupported method "${raw.method}"`);
    }
    let status = 200;
    if ("status" in raw) status = assertInteger(raw.status, `${where}.status`, { min: 100, max: 599 });
    let delayMs = 0;
    if ("delayMs" in raw) delayMs = assertInteger(raw.delayMs, `${where}.delayMs`, { min: 0, max: 10000 });
    let capture = false;
    if ("capture" in raw) {
      if (typeof raw.capture !== "boolean") fail(`${where}.capture`, "must be a boolean");
      capture = raw.capture;
    }
    const m = { id: raw.id, method, pathContains: raw.pathContains, status, delayMs, capture };
    if ("response" in raw) {
      validateTemplateValue(raw.response, `${where}.response`, { allowRequest: true, allowCollection: true, allowAutoId: false, collections: collectionNames });
      m.response = JSON.parse(JSON.stringify(raw.response));
    } else {
      m.response = { code: 200, data: [] };
    }
    if ("onRequest" in raw) {
      const oq = raw.onRequest;
      const ow = `${where}.onRequest`;
      assertPlainObject(oq, ow);
      assertAllowedKeys(oq, ONREQUEST_KEYS, ow);
      if (!("collection" in oq)) fail(ow, "missing required field \"collection\"");
      assertString(oq.collection, `${ow}.collection`, { min: 1, max: 100, pattern: SAFE_NAME_RE });
      if (!collectionNames.has(oq.collection)) fail(`${ow}.collection`, `unknown collection "${oq.collection}"`);
      if (oq.op !== "upsert") fail(`${ow}.op`, "only \"upsert\" is supported");
      if (!("update" in oq) && !("insert" in oq)) fail(ow, "requires update and/or insert");
      const on = { collection: oq.collection, op: "upsert" };
      if ("match" in oq) {
        assertPlainObject(oq.match, `${ow}.match`);
        assertAllowedKeys(oq.match, MATCH_KEYS, `${ow}.match`);
        for (const k of ["field", "from"]) if (!(k in oq.match)) fail(`${ow}.match`, `missing required field "${k}"`);
        assertString(oq.match.field, `${ow}.match.field`, { min: 1, max: 100, pattern: FIELD_RE });
        validateTemplateString(oq.match.from, `${ow}.match.from`, { allowRequest: true, allowCollection: false, allowAutoId: false, collections: collectionNames });
        on.match = { field: oq.match.field, from: oq.match.from };
      }
      if ("update" in oq) {
        if (!on.match) fail(ow, "update requires match");
        on.update = validateTemplateMap(oq.update, `${ow}.update`, { allowRequest: true, allowCollection: false, allowAutoId: false, collections: collectionNames });
      }
      if ("insert" in oq) {
        on.insert = validateTemplateMap(oq.insert, `${ow}.insert`, { allowRequest: true, allowCollection: false, allowAutoId: true, collections: collectionNames });
      }
      if ("position" in oq) {
        if (oq.position !== "prepend" && oq.position !== "append") fail(`${ow}.position`, "must be \"prepend\" or \"append\"");
        on.position = oq.position;
      } else {
        on.position = "prepend";
      }
      if ("autoIdPrefix" in oq) {
        assertString(oq.autoIdPrefix, `${ow}.autoIdPrefix`, { min: 0, max: 64 });
        if (!/^[A-Za-z0-9._-]*$/.test(oq.autoIdPrefix)) fail(`${ow}.autoIdPrefix`, "invalid prefix characters");
        on.autoIdPrefix = oq.autoIdPrefix;
      } else {
        on.autoIdPrefix = "mock-";
      }
      m.onRequest = on;
    }
    out.push(m);
  }
  return { mocks: out, mockIds: ids };
}
// ---------- steps ----------
const SCREENSHOT_NAME_RE = /^[A-Za-z0-9._-]+[.]png$/;
const BODY_PATH_RE = /^[A-Za-z0-9_$-]+([.][A-Za-z0-9_$-]+)*$/;
const KEY_NAME_RE = /^(?:[A-Za-z0-9]|Enter|Tab|Escape|Esc|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space)$/;
const STEP_KEYS_COMMON = ["action", "label"];

function requireField(raw, key, where) {
  if (!(key in raw)) fail(where, `missing required field "${key}"`);
}
function stepLabel(raw, where) {
  if ("label" in raw) return assertString(raw.label, `${where}.label`, { min: 1, max: 200 });
  return undefined;
}
function stepTimeout(raw, where) {
  if ("timeoutMs" in raw) return assertInteger(raw.timeoutMs, `${where}.timeoutMs`, { min: 50, max: 120000 });
  return undefined;
}
function stepPathContains(raw, where) {
  if (!("pathContains" in raw)) return undefined;
  assertString(raw.pathContains, `${where}.pathContains`, { min: 1, max: 300 });
  checkNoHardEscape(raw.pathContains, `${where}.pathContains`);
  if (raw.pathContains.includes("://")) fail(`${where}.pathContains`, "must be a path fragment, not a URL");
  return raw.pathContains;
}
function stepMethod(raw, where) {
  if (!("method" in raw)) return undefined;
  assertString(raw.method, `${where}.method`, { min: 1, max: 10, pattern: /^[A-Za-z]+$/ });
  const m = raw.method.toUpperCase();
  if (m === "*" || !METHOD_SET.has(m)) fail(`${where}.method`, `unsupported method "${raw.method}"`);
  return m;
}
function stepScope(raw, where) {
  if (!("scope" in raw)) return "scenario";
  if (raw.scope !== "scenario" && raw.scope !== "all") fail(`${where}.scope`, "must be \"scenario\" or \"all\"");
  return raw.scope;
}
function stepRegex(rawValue, where) {
  assertString(rawValue, where, { min: 1, max: 200 });
  checkNoHardEscape(rawValue, where);
  try { new RegExp(rawValue); } catch (e) { fail(where, "invalid regex pattern"); }
  return rawValue;
}
function stepCounts(raw, where) {
  const out = {};
  for (const k of ["count", "minCount", "maxCount"]) {
    if (k in raw) out[k] = assertInteger(raw[k], `${where}.${k}`, { min: 0, max: 1000 });
  }
  if ("count" in out && ("minCount" in out || "maxCount" in out)) fail(where, "count cannot be combined with minCount/maxCount");
  if ("minCount" in out && "maxCount" in out && out.minCount > out.maxCount) fail(where, "minCount must be <= maxCount");
  return out;
}
function stepBodyEquals(raw, where) {
  assertPlainObject(raw, where);
  const keys = Object.keys(raw);
  if (!keys.length) fail(where, "must not be empty");
  if (keys.length > 100) fail(where, "too many fields");
  const out = {};
  for (const k of keys) {
    if (!BODY_PATH_RE.test(k)) fail(where, `invalid body field path "${k.slice(0, 60)}"`);
    assertString(k, `${where} key`, { min: 1, max: 200 });
    validateJsonData(raw[k], `${where}.${k}`, 0, { maxString: 2000 });
    out[k] = JSON.parse(JSON.stringify(raw[k]));
  }
  return out;
}
function stepBodyMatches(raw, where) {
  assertPlainObject(raw, where);
  const keys = Object.keys(raw);
  if (!keys.length) fail(where, "must not be empty");
  if (keys.length > 100) fail(where, "too many fields");
  const out = {};
  for (const k of keys) {
    if (!BODY_PATH_RE.test(k)) fail(where, `invalid body field path "${k.slice(0, 60)}"`);
    out[k] = stepRegex(raw[k], `${where}.${k}`);
  }
  return out;
}
function stepBodyKeys(raw, where) {
  assertArray(raw, where, { min: 1, max: 100 });
  const seen = new Set();
  return raw.map((k, i) => {
    assertString(k, `${where}[${i}]`, { min: 1, max: 100, pattern: FIELD_RE });
    if (seen.has(k)) fail(`${where}[${i}]`, `duplicate body key "${k}"`);
    seen.add(k);
    return k;
  });
}
function stepExpectRequest(raw, where, ctx, mode) {
  const allowed = new Set([
    ...STEP_KEYS_COMMON, "timeoutMs", "mock", "pathContains", "method", "scope",
    "index", "which", "count", "minCount", "maxCount",
    "bodyEquals", "bodyMatches", "bodyKeys",
  ]);
  assertAllowedKeys(raw, allowed, where);
  if (!("mock" in raw) && !("pathContains" in raw)) fail(where, "requires mock and/or pathContains");
  let mock;
  if ("mock" in raw) {
    assertString(raw.mock, `${where}.mock`, { min: 1, max: 64, pattern: SAFE_NAME_RE });
    if (!ctx.mockIds.has(raw.mock)) fail(`${where}.mock`, `unknown mock id "${raw.mock}"`);
    mock = raw.mock;
  }
  const out = { action: raw.action };
  const label = stepLabel(raw, where);
  if (label !== undefined) out.label = label;
  const timeoutMs = stepTimeout(raw, where);
  if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
  out.scope = stepScope(raw, where);
  if (mock !== undefined) out.mock = mock;
  const pathContains = stepPathContains(raw, where);
  if (pathContains !== undefined) out.pathContains = pathContains;
  const method = stepMethod(raw, where);
  if (method !== undefined) out.method = method;
  const counts = stepCounts(raw, where);
  Object.assign(out, counts);
  if (mode === "noRequest") {
    for (const k of ["index", "which", "bodyEquals", "bodyMatches", "bodyKeys"]) {
      if (k in raw) fail(where, `${k} is not allowed for ${raw.action}`);
    }
    if ("label" in raw) out.label = raw.label;
    return out;
  }
  if ("index" in raw) {
    out.index = assertInteger(raw.index, `${where}.index`, { min: 0, max: 1000 });
    if ("count" in counts || "minCount" in counts || "maxCount" in counts) fail(where, "index cannot be combined with count/minCount/maxCount");
  }
  if ("which" in raw) {
    if (raw.which !== "first" && raw.which !== "last") fail(`${where}.which`, "must be \"first\" or \"last\"");
    out.which = raw.which;
  } else {
    out.which = "last";
  }
  let hasBody = false;
  if ("bodyEquals" in raw) { out.bodyEquals = stepBodyEquals(raw.bodyEquals, `${where}.bodyEquals`); hasBody = true; }
  if ("bodyMatches" in raw) { out.bodyMatches = stepBodyMatches(raw.bodyMatches, `${where}.bodyMatches`); hasBody = true; }
  if ("bodyKeys" in raw) { out.bodyKeys = stepBodyKeys(raw.bodyKeys, `${where}.bodyKeys`); hasBody = true; }
  const hasCount = "count" in counts || "minCount" in counts || "maxCount" in counts;
  if (!("index" in out) && !hasCount && !hasBody) {
    fail(where, "requires at least one of index/count/minCount/maxCount/bodyEquals/bodyMatches/bodyKeys");
  }
  return out;
}
function stepTarget(raw, where, ctx, required) {
  if (!("target" in raw)) {
    if (required) fail(where, "missing required field \"target\"");
    return undefined;
  }
  return validateLocatorNode(raw.target, `${where}.target`, ctx.rawSelectors, []);
}
function validateStep(raw, where, ctx) {
  assertPlainObject(raw, where);
  requireField(raw, "action", where);
  assertString(raw.action, `${where}.action`, { min: 1, max: 40, pattern: /^[A-Za-z]+$/ });
  const action = raw.action;
  if (!ALLOWED_ACTIONS.includes(action)) fail(`${where}.action`, `unsupported action "${action.slice(0, 40)}"`);
  if ("label" in raw) stepLabel(raw, where);
  const base = [...STEP_KEYS_COMMON];

  if (action === "goto") {
    assertAllowedKeys(raw, new Set([...base, "url"]), where);
    requireField(raw, "url", where);
    const url = validateLocalUrl(raw.url, `${where}.url`, { allowRelative: true });
    const out = { action, url };
    if ("label" in raw) out.label = raw.label;
    return out;
  }
  if (action === "reload") {
    assertAllowedKeys(raw, new Set(base), where);
    const out = { action };
    if ("label" in raw) out.label = raw.label;
    return out;
  }
  if (action === "waitForUrl") {
    assertAllowedKeys(raw, new Set([...base, "contains", "equals", "timeoutMs"]), where);
    const hasContains = "contains" in raw;
    const hasEquals = "equals" in raw;
    if (hasContains === hasEquals) fail(where, "requires exactly one of contains/equals");
    const out = { action };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    if (hasContains) {
      assertString(raw.contains, `${where}.contains`, { min: 1, max: 500 });
      checkNoHardEscape(raw.contains, `${where}.contains`);
      out.contains = raw.contains;
    } else {
      assertString(raw.equals, `${where}.equals`, { min: 1, max: 1000 });
      checkNoHardEscape(raw.equals, `${where}.equals`);
      out.equals = validateLocalUrl(raw.equals, `${where}.equals`, { allowRelative: false });
    }
    return out;
  }
  if (action === "click" || action === "dblclick" || action === "hover") {
    assertAllowedKeys(raw, new Set([...base, "target", "timeoutMs"]), where);
    requireField(raw, "target", where);
    const out = { action, target: stepTarget(raw, where, ctx, true) };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    return out;
  }
  if (action === "fill" || action === "select") {
    assertAllowedKeys(raw, new Set([...base, "target", "value", "timeoutMs"]), where);
    requireField(raw, "target", where);
    requireField(raw, "value", where);
    assertString(raw.value, `${where}.value`, { min: 0, max: 2000 });
    const out = { action, target: stepTarget(raw, where, ctx, true), value: raw.value };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    return out;
  }
  if (action === "press") {
    assertAllowedKeys(raw, new Set([...base, "target", "key", "timeoutMs"]), where);
    requireField(raw, "key", where);
    assertString(raw.key, `${where}.key`, { min: 1, max: 40, pattern: KEY_NAME_RE });
    const out = { action, key: raw.key };
    if ("target" in raw) out.target = stepTarget(raw, where, ctx, false);
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    return out;
  }
  if (action === "scroll") {
    assertAllowedKeys(raw, new Set([...base, "target", "dy", "timeoutMs"]), where);
    if (!("target" in raw) && !("dy" in raw)) fail(where, "requires target and/or dy");
    const out = { action };
    if ("target" in raw) out.target = stepTarget(raw, where, ctx, false);
    if ("dy" in raw) out.dy = assertInteger(raw.dy, `${where}.dy`, { min: -10000, max: 10000 });
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    return out;
  }
  if (action === "waitFor") {
    assertAllowedKeys(raw, new Set([...base, "target", "state", "value", "request", "minCount", "scope", "timeoutMs"]), where);
    const out = { action };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    if ("request" in raw) {
      if ("target" in raw || "state" in raw || "value" in raw) fail(where, "request wait cannot be combined with target/state/value");
      requireField(raw, "minCount", where);
      assertString(raw.request, `${where}.request`, { min: 1, max: 64, pattern: SAFE_NAME_RE });
      if (!ctx.mockIds.has(raw.request)) fail(`${where}.request`, `unknown mock id "${raw.request}"`);
      out.request = raw.request;
      out.minCount = assertInteger(raw.minCount, `${where}.minCount`, { min: 1, max: 1000 });
      out.scope = stepScope(raw, where);
      return out;
    }
    if ("minCount" in raw || "scope" in raw) fail(where, "minCount/scope require request");
    requireField(raw, "target", where);
    requireField(raw, "state", where);
    if (!["visible", "hidden", "value"].includes(raw.state)) fail(`${where}.state`, "must be visible|hidden|value");
    out.target = stepTarget(raw, where, ctx, true);
    out.state = raw.state;
    if (raw.state === "value") {
      requireField(raw, "value", where);
      assertString(raw.value, `${where}.value`, { min: 0, max: 2000 });
      out.value = raw.value;
    } else if ("value" in raw) {
      fail(where, "value is only allowed when state is \"value\"");
    }
    return out;
  }
  if (action === "expectVisible" || action === "expectHidden") {
    assertAllowedKeys(raw, new Set([...base, "target", "timeoutMs"]), where);
    requireField(raw, "target", where);
    const out = { action, target: stepTarget(raw, where, ctx, true) };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    return out;
  }
  if (action === "expectText") {
    assertAllowedKeys(raw, new Set([...base, "target", "equals", "contains", "matches", "normalize", "timeoutMs"]), where);
    requireField(raw, "target", where);
    const modes = ["equals", "contains", "matches"].filter((k) => k in raw);
    if (modes.length !== 1) fail(where, "requires exactly one of equals/contains/matches");
    const out = { action, target: stepTarget(raw, where, ctx, true) };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    if ("normalize" in raw) {
      if (typeof raw.normalize !== "boolean") fail(`${where}.normalize`, "must be a boolean");
      out.normalize = raw.normalize;
    } else {
      out.normalize = true;
    }
    const mode = modes[0];
    if (mode === "matches") {
      out.matches = stepRegex(raw.matches, `${where}.matches`);
    } else {
      assertString(raw[mode], `${where}.${mode}`, { min: 1, max: 1000 });
      checkNoHardEscape(raw[mode], `${where}.${mode}`);
      out[mode] = raw[mode];
    }
    return out;
  }
  if (action === "expectValue") {
    assertAllowedKeys(raw, new Set([...base, "target", "equals", "matches", "timeoutMs"]), where);
    requireField(raw, "target", where);
    const modes = ["equals", "matches"].filter((k) => k in raw);
    if (modes.length !== 1) fail(where, "requires exactly one of equals/matches");
    const out = { action, target: stepTarget(raw, where, ctx, true) };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    if (modes[0] === "matches") {
      out.matches = stepRegex(raw.matches, `${where}.matches`);
    } else {
      assertString(raw.equals, `${where}.equals`, { min: 0, max: 1000 });
      checkNoHardEscape(raw.equals, `${where}.equals`);
      out.equals = raw.equals;
    }
    return out;
  }
  if (action === "expectCount") {
    assertAllowedKeys(raw, new Set([...base, "target", "count", "minCount", "maxCount", "timeoutMs"]), where);
    requireField(raw, "target", where);
    const counts = stepCounts(raw, where);
    if (!Object.keys(counts).length) fail(where, "requires at least one of count/minCount/maxCount");
    const out = { action, target: stepTarget(raw, where, ctx, true), ...counts };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    return out;
  }
  if (action === "expectDisabled") {
    assertAllowedKeys(raw, new Set([...base, "target", "equals", "timeoutMs"]), where);
    requireField(raw, "target", where);
    const out = { action, target: stepTarget(raw, where, ctx, true) };
    if ("label" in raw) out.label = raw.label;
    const timeoutMs = stepTimeout(raw, where);
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    if ("equals" in raw) {
      if (typeof raw.equals !== "boolean") fail(`${where}.equals`, "must be a boolean");
      out.equals = raw.equals;
    } else {
      out.equals = true;
    }
    return out;
  }
  if (action === "expectRequest") return stepExpectRequest(raw, where, ctx, "request");
  if (action === "expectNoRequest") return stepExpectRequest(raw, where, ctx, "noRequest");
  if (action === "screenshot") {
    assertAllowedKeys(raw, new Set([...base, "name", "description"]), where);
    requireField(raw, "name", where);
    assertString(raw.name, `${where}.name`, { min: 5, max: 120, pattern: SCREENSHOT_NAME_RE });
    if (!ctx.screenshots.has(raw.name)) fail(`${where}.name`, `screenshot "${raw.name}" is not declared in screenshots`);
    const out = { action, name: raw.name };
    if ("label" in raw) out.label = raw.label;
    if ("description" in raw) {
      assertString(raw.description, `${where}.description`, { min: 1, max: 300 });
      out.description = raw.description;
    }
    return out;
  }
  fail(where, `unsupported action "${action.slice(0, 40)}"`);
}

// ---------- scenarios / screenshots / faults ----------
function validateScreenshotDeclarations(raw) {
  requireField({ screenshots: raw.screenshots }, "screenshots", "spec");
  assertArray(raw.screenshots, "screenshots", { min: 1, max: 50 });
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.screenshots.length; i++) {
    const name = raw.screenshots[i];
    assertString(name, `screenshots[${i}]`, { min: 5, max: 120, pattern: SCREENSHOT_NAME_RE });
    if (seen.has(name)) fail(`screenshots[${i}]`, `duplicate screenshot "${name}"`);
    seen.add(name);
    out.push(name);
  }
  return { screenshots: out, names: seen };
}

const SCENARIO_KEYS = new Set(["id", "key", "name", "steps"]);

function validateScenarios(rawScenarios, ctx) {
  requireField({ scenarios: rawScenarios }, "scenarios", "spec");
  assertArray(rawScenarios, "scenarios", { min: 1, max: 50 });
  const out = [];
  const ids = new Set();
  const keys = new Set();
  const screenshotUse = new Map();
  for (let i = 0; i < rawScenarios.length; i++) {
    const where = `scenarios[${i}]`;
    const raw = rawScenarios[i];
    assertPlainObject(raw, where);
    assertAllowedKeys(raw, SCENARIO_KEYS, where);
    for (const k of ["id", "key", "name", "steps"]) requireField(raw, k, where);
    const id = assertInteger(raw.id, `${where}.id`, { min: 1, max: 100000 });
    if (ids.has(id)) fail(`${where}.id`, `duplicate scenario id ${id}`);
    ids.add(id);
    assertString(raw.key, `${where}.key`, { min: 1, max: 80, pattern: SAFE_NAME_RE });
    if (keys.has(raw.key)) fail(`${where}.key`, `duplicate scenario key "${raw.key}"`);
    keys.add(raw.key);
    assertString(raw.name, `${where}.name`, { min: 1, max: 200 });
    assertArray(raw.steps, `${where}.steps`, { min: 1, max: 200 });
    const steps = raw.steps.map((st, j) => {
      const sw = `${where}.steps[${j}]`;
      const step = validateStep(st, sw, ctx);
      if (step.action === "screenshot") {
        screenshotUse.set(step.name, (screenshotUse.get(step.name) || 0) + 1);
      }
      return step;
    });
    out.push({ id, key: raw.key, name: raw.name, steps });
  }
  for (const name of ctx.screenshots) {
    const count = screenshotUse.get(name) || 0;
    if (count !== 1) fail(`screenshots.${name}`, `declared screenshot must be captured by exactly one screenshot step (found ${count})`);
  }
  return { scenarios: out, ids, keys };
}
// ---------- faults / budgets ----------
const FAULT_KEYS = new Set(["type", "description", "selector", "mock", "expectedFailedScenarios"]);

function validateCssSelectorValue(raw, where) {
  assertString(raw, where, { min: 1, max: 500 });
  checkNoHardEscape(raw, where);
  if (hasBrace(raw)) fail(where, "CSS selector must not contain braces");
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code === 92 || code === 59 || code === 60 || code === 62 || code === 64) {
      fail(where, "CSS selector contains a forbidden character");
    }
  }
  const lower = raw.toLowerCase();
  if (lower.includes("url(") || lower.includes("expression(") || lower.includes("javascript:")) {
    fail(where, "CSS selector contains a forbidden function/token");
  }
  return raw;
}

function validateFaults(rawFaults, scenarioKeys, mockIds) {
  if (rawFaults === undefined) return {};
  assertPlainObject(rawFaults, "faults");
  const names = Object.keys(rawFaults);
  if (names.length > 20) fail("faults", "too many faults");
  const out = {};
  for (const name of names) {
    if (!SAFE_NAME_RE.test(name)) fail(`faults.${name}`, "fault name must match [A-Za-z0-9._-]+");
    const where = `faults.${name}`;
    const raw = rawFaults[name];
    assertPlainObject(raw, where);
    assertAllowedKeys(raw, FAULT_KEYS, where);
    requireField(raw, "type", where);
    assertString(raw.type, `${where}.type`, { min: 1, max: 40, pattern: /^[A-Za-z]+$/ });
    if (!ALLOWED_FAULT_TYPES.includes(raw.type)) fail(`${where}.type`, `unsupported fault type "${raw.type.slice(0, 40)}"`);
    if ("description" in raw) assertString(raw.description, `${where}.description`, { min: 1, max: 300 });
    requireField(raw, "expectedFailedScenarios", where);
    assertArray(raw.expectedFailedScenarios, `${where}.expectedFailedScenarios`, { min: 1, max: 100 });
    const seen = new Set();
    const expected = raw.expectedFailedScenarios.map((k, i) => {
      assertString(k, `${where}.expectedFailedScenarios[${i}]`, { min: 1, max: 80, pattern: SAFE_NAME_RE });
      if (!scenarioKeys.has(k)) fail(`${where}.expectedFailedScenarios[${i}]`, `unknown scenario key "${k}"`);
      if (seen.has(k)) fail(`${where}.expectedFailedScenarios[${i}]`, `duplicate scenario key "${k}"`);
      seen.add(k);
      return k;
    });
    const fault = { type: raw.type, expectedFailedScenarios: expected };
    if ("description" in raw) fault.description = raw.description;
    if (raw.type === "hideSelector" || raw.type === "noopSelector") {
      if ("mock" in raw) fail(where, `mock is not allowed for ${raw.type}`);
      requireField(raw, "selector", where);
      fault.selector = validateCssSelectorValue(raw.selector, `${where}.selector`);
    } else {
      if ("selector" in raw) fail(where, `selector is not allowed for ${raw.type}`);
      requireField(raw, "mock", where);
      assertString(raw.mock, `${where}.mock`, { min: 1, max: 64, pattern: SAFE_NAME_RE });
      if (!mockIds.has(raw.mock)) fail(`${where}.mock`, `unknown mock id "${raw.mock}"`);
      fault.mock = raw.mock;
    }
    out[name] = fault;
  }
  return out;
}

function validateBudgets(raw, screenshotCount) {
  let defaultTimeoutMs = 120000;
  let waitForTimeoutMs = 5000;
  let maxScreenshots = 30;
  if (raw !== undefined) {
    assertPlainObject(raw, "budgets");
    assertAllowedKeys(raw, new Set(["defaultTimeoutMs", "waitForTimeoutMs", "maxScreenshots"]), "budgets");
    if ("defaultTimeoutMs" in raw) defaultTimeoutMs = assertInteger(raw.defaultTimeoutMs, "budgets.defaultTimeoutMs", { min: 5000, max: 300000 });
    if ("waitForTimeoutMs" in raw) waitForTimeoutMs = assertInteger(raw.waitForTimeoutMs, "budgets.waitForTimeoutMs", { min: 50, max: 120000 });
    if ("maxScreenshots" in raw) maxScreenshots = assertInteger(raw.maxScreenshots, "budgets.maxScreenshots", { min: 1, max: 50 });
  }
  if (waitForTimeoutMs > defaultTimeoutMs) fail("budgets.waitForTimeoutMs", "must be <= defaultTimeoutMs");
  if (screenshotCount > maxScreenshots) fail("budgets.maxScreenshots", `declared screenshots (${screenshotCount}) exceed maxScreenshots (${maxScreenshots})`);
  return { defaultTimeoutMs, waitForTimeoutMs, maxScreenshots };
}

function validateTaskRefs(raw) {
  if (raw === undefined) return [];
  assertArray(raw, "taskRefs", { min: 1, max: 20 });
  const seen = new Set();
  return raw.map((v, i) => {
    assertString(v, `taskRefs[${i}]`, { min: 1, max: 120, pattern: /^[A-Za-z0-9._:-]+$/ });
    if (seen.has(v)) fail(`taskRefs[${i}]`, `duplicate taskRef "${v}"`);
    seen.add(v);
    return v;
  });
}

function validateApiPatterns(raw, hasMocks) {
  let out = [];
  if (raw !== undefined) {
    assertArray(raw, "apiPatterns", { max: 50 });
    const seen = new Set();
    out = raw.map((p, i) => {
      assertString(p, `apiPatterns[${i}]`, { min: 1, max: 300 });
      checkNoHardEscape(p, `apiPatterns[${i}]`);
      if (p.includes("://")) fail(`apiPatterns[${i}]`, "must be a path/API pattern, not a URL");
      if (/^\*+$/.test(p.trim())) fail(`apiPatterns[${i}]`, "wildcard-only pattern not allowed");
      if (seen.has(p)) fail(`apiPatterns[${i}]`, `duplicate pattern "${p}"`);
      seen.add(p);
      return p;
    });
  }
  if (hasMocks && out.length === 0) fail("apiPatterns", "must be non-empty when mocks are declared");
  return out;
}

const ROOT_KEYS = new Set([
  "schemaVersion", "specId", "title", "taskRefs", "baseUrl", "initialStorage", "secrets",
  "apiPatterns", "defaultMockResponse", "selectors", "collections", "mocks",
  "scenarios", "screenshots", "reportScenarioId", "faults", "budgets",
]);

export function validateSpecObject(raw) {
  assertPlainObject(raw, "spec");
  assertAllowedKeys(raw, ROOT_KEYS, "spec");
  requireField(raw, "schemaVersion", "spec");
  const sv = assertInteger(raw.schemaVersion, "schemaVersion", { min: SCHEMA_VERSION, max: SCHEMA_VERSION });
  if (sv !== SCHEMA_VERSION) fail("schemaVersion", `must be ${SCHEMA_VERSION}`);
  for (const k of ["specId", "title", "baseUrl", "scenarios", "screenshots", "reportScenarioId"]) requireField(raw, k, "spec");

  assertString(raw.specId, "specId", { min: 1, max: 100, pattern: SAFE_NAME_RE });
  assertString(raw.title, "title", { min: 1, max: 200 });
  const taskRefs = validateTaskRefs(raw.taskRefs);

  const baseUrl = validateLocalUrl(raw.baseUrl, "baseUrl", { allowRelative: false });
  let parsedBase;
  try { parsedBase = new URL(baseUrl); } catch (e) { fail("baseUrl", "invalid URL"); }
  if (!parsedBase.pathname.endsWith("/")) fail("baseUrl", "path must end with \"/\"");
  if (parsedBase.search || parsedBase.hash) fail("baseUrl", "query/hash not allowed in baseUrl");

  const initialStorage = validateStorage(raw.initialStorage);
  const secrets = validateSecrets(raw.secrets);
  const { collections, names: collectionNames } = validateCollections(raw.collections);
  const rawSelectors = raw.selectors === undefined ? {} : raw.selectors;
  const selectors = expandSelectors(raw);
  const { mocks, mockIds } = validateMocks(raw.mocks, collections, collectionNames);
  const apiPatterns = validateApiPatterns(raw.apiPatterns, mocks.length > 0);
  let defaultMockResponse = { code: 200, data: [] };
  if ("defaultMockResponse" in raw) {
    validateTemplateValue(raw.defaultMockResponse, "defaultMockResponse", { allowRequest: true, allowCollection: true, allowAutoId: false, collections: collectionNames });
    defaultMockResponse = JSON.parse(JSON.stringify(raw.defaultMockResponse));
  }

  if (!("screenshots" in raw)) fail("spec", "missing required field \"screenshots\"");
  const { screenshots, names: screenshotNames } = validateScreenshotDeclarations({ screenshots: raw.screenshots });
  const ctx = { rawSelectors, mockIds, screenshots: screenshotNames };
  const { scenarios, ids: scenarioIds, keys: scenarioKeys } = validateScenarios(raw.scenarios, ctx);

  const reportScenarioId = assertInteger(raw.reportScenarioId, "reportScenarioId", { min: 1, max: 100000 });
  if (!scenarioIds.has(reportScenarioId)) fail("reportScenarioId", `unknown scenario id ${reportScenarioId}`);

  const faults = validateFaults(raw.faults, scenarioKeys, mockIds);
  const budgets = validateBudgets(raw.budgets, screenshots.length);

  return {
    schemaVersion: SCHEMA_VERSION,
    specId: raw.specId,
    title: raw.title,
    taskRefs,
    baseUrl,
    initialStorage,
    secrets,
    apiPatterns,
    defaultMockResponse,
    selectors,
    collections,
    mocks,
    scenarios,
    screenshots,
    reportScenarioId,
    faults,
    budgets,
  };
}

export function validateSpecText(text) {
  if (typeof text !== "string") fail("spec", "spec file must be UTF-8 JSON text");
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new SpecValidationError("spec: invalid JSON");
  }
  const spec = validateSpecObject(raw);
  const specHash = createHash("sha256").update(text, "utf8").digest("hex");
  return { spec, specHash };
}




