const VERSION = "1.0.0";
const INTERNAL = "https://state.internal";
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
  "accept-encoding"
]);
const SENSITIVE_LOG_HEADERS = new Set([
  "authorization", "cookie", "set-cookie", "x-api-key", "proxy-authorization"
]);
const DEFAULT_FORWARD_HEADERS = [
  "accept", "accept-language", "content-type", "user-agent", "referer",
  "x-requested-with", "authorization", "x-api-key"
];

/* ----------------------------- YAML subset ----------------------------- */
// Deliberately supports the small, predictable YAML subset used by CONFIG_YAML:
// mappings, scalar values, and indented scalar lists. JSON is also valid input.
function parseConfigYAML(input = "") {
  const source = String(input).trim();
  if (!source) return {};
  try { return JSON.parse(source); } catch { /* continue with the supported YAML subset */ }
  const lines = String(input).split(/\r?\n/);
  const root = {};
  const stack = [{ indent: -1, value: root }];
  const scalar = (raw) => {
    const value = raw.trim();
    if (!value) return null;
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1);
    if (value === "true") return true;
    if (value === "false") return false;
    if (value === "null" || value === "~") return null;
    if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
    if (value.startsWith("[") && value.endsWith("]")) {
      const inside = value.slice(1, -1).trim();
      return inside ? inside.split(",").map((part) => scalar(part)) : [];
    }
    return value;
  };
  const meaningful = (from) => {
    for (let j = from; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t && !t.startsWith("#")) return { indent: lines[j].match(/^ */)[0].length, text: t };
    }
    return null;
  };
  for (let i = 0; i < lines.length; i++) {
    const original = lines[i];
    if (!original.trim() || /^\s*#/.test(original)) continue;
    const indent = original.match(/^ */)[0].length;
    let line = original.trim();
    // Remove unquoted trailing comments. Quoted # characters are preserved.
    if (!line.startsWith("'") && !line.startsWith('"')) line = line.replace(/\s+#.*$/, "").trim();
    while (stack.length > 1 && indent <= stack.at(-1).indent) stack.pop();
    const parent = stack.at(-1).value;
    if (line.startsWith("- ")) {
      if (!Array.isArray(parent)) throw new Error("Invalid YAML list indentation");
      parent.push(scalar(line.slice(2)));
      continue;
    }
    const split = line.indexOf(":");
    if (split < 1 || Array.isArray(parent)) throw new Error(`Invalid YAML line: ${line}`);
    const key = line.slice(0, split).trim();
    const raw = line.slice(split + 1).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error(`Invalid YAML key: ${key}`);
    if (raw) parent[key] = scalar(raw);
    else {
      const next = meaningful(i + 1);
      const child = next && next.indent > indent && next.text.startsWith("- ") ? [] : {};
      parent[key] = child;
      stack.push({ indent, value: child });
    }
  }
  return root;
}
function getConfig(env) {
  let parsed = {};
  let parseError = "";
  try { parsed = parseConfigYAML(env.CONFIG_YAML || ""); } catch (error) {
    parseError = `Invalid CONFIG_YAML: ${error.message}`;
  }
  const number = (key, fallback, min, max) => {
    const value = Number(parsed[key] ?? fallback);
    return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
  };
  const cors = parsed.cors || {};
  const rates = parsed.rate_limit || {};
  const list = (value, fallback) => Array.isArray(value) ? value.map(String) : fallback;
  const corsOrigins = list(cors.origins, ["*"]);
  const credentials = cors.credentials === true;
  const configError = parseError || (credentials && corsOrigins.includes("*")
    ? "cors.credentials=true cannot be used with cors.origins containing '*'; list exact origins."
    : "");
  return {
    configError,
    timeoutMs: number("timeout_ms", 15000, 100, 120000),
    maxRequestBytes: number("max_request_bytes", 10 * 1024 * 1024, 1024, 100 * 1024 * 1024),
    maxResponseBytes: number("max_response_bytes", 25 * 1024 * 1024, 1024, 100 * 1024 * 1024),
    maxRedirects: number("max_redirects", 5, 0, 10),
    sessionTtlSeconds: number("session_ttl_seconds", 604800, 60, 2592000),
    rate: {
      session: numberFrom(rates.session_per_minute, 60, 1, 100000),
      origin: numberFrom(rates.origin_per_minute, 300, 1, 1000000),
      global: numberFrom(rates.global_per_minute, 1000, 1, 10000000)
    },
    cors: {
      origins: corsOrigins,
      methods: list(cors.allow_methods, ["GET", "POST", "OPTIONS", "HEAD"]),
      headers: list(cors.allow_headers, ["Content-Type", "Authorization", "X-Requested-With", "X-Proxy-Session", "X-API-Key"]),
      expose: list(cors.expose_headers, ["Location", "X-Proxy-Set-Cookie-JSON", "X-Final-URL", "X-Final-Status", "Retry-After"]),
      maxAge: numberFrom(cors.max_age, 86400, 0, 86400),
      credentials
    },
    allowlist: list(parsed.target_allowlist, ["jsonplaceholder.typicode.com"]),
    blocklist: list(parsed.target_blocklist, []),
    forwardHeaders: list(parsed.forward_headers, DEFAULT_FORWARD_HEADERS).map((x) => x.toLowerCase()),
    logging: !parseError && parsed.log !== false
  };
}
function numberFrom(value, fallback, min, max) {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

/* ----------------------------- Response utils ----------------------------- */
function json(data, status = 200, headers = {}) {
  const out = new Headers(headers);
  out.set("content-type", "application/json; charset=utf-8");
  out.set("cache-control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: out });
}
function errorResponse(code, message, status = 400, extra = {}) {
  return json({ ok: false, error: { code, message, ...extra } }, status);
}
function makeRequestId() {
  return crypto.randomUUID();
}
function safeLog(config, record) {
  if (!config.logging) return;
  try { console.log(JSON.stringify({ service: "munitos-cors", ...record })); } catch { /* logging must never break requests */ }
}
function redactHeaders(headers) {
  const result = {};
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    result[name] = SENSITIVE_LOG_HEADERS.has(key) || /token|secret|api-key|proxy-session/i.test(key) ? "[REDACTED]" : value;
  }
  return result;
}
function corsHeaders(request, config) {
  const headers = new Headers();
  const origin = request.headers.get("Origin");
  const allowed = config.cors.origins;
  if (origin && (allowed.includes(origin) || (!config.cors.credentials && allowed.includes("*")))) {
    headers.set("Access-Control-Allow-Origin", config.cors.credentials ? origin : (allowed.includes("*") ? "*" : origin));
    if (config.cors.credentials) headers.set("Access-Control-Allow-Credentials", "true");
    if (!allowed.includes("*")) headers.append("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", config.cors.methods.join(", "));
  headers.set("Access-Control-Allow-Headers", config.cors.headers.join(", "));
  headers.set("Access-Control-Expose-Headers", config.cors.expose.join(", "));
  headers.set("Access-Control-Max-Age", String(config.cors.maxAge));
  return headers;
}
function mergeHeaders(...sources) {
  const result = new Headers();
  for (const source of sources) for (const [k, v] of new Headers(source)) result.set(k, v);
  return result;
}
function withCors(response, request, config) {
  const headers = mergeHeaders(response.headers, corsHeaders(request, config));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* ----------------------------- Input parsing ----------------------------- */
async function readLimited(request, limit) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw new ProxyError("REQUEST_TOO_LARGE", "Request body exceeds configured limit", 413);
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel("request body limit exceeded");
        throw new ProxyError("REQUEST_TOO_LARGE", "Request body exceeds configured limit", 413);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return joined;
}
function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
function base64ToBytes(value) {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch { throw new ProxyError("INVALID_BASE64", "bodyBase64 is not valid base64", 400); }
}
async function parseEnvelope(request, config) {
  const bytes = await readLimited(request, config.maxRequestBytes);
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new ProxyError("INVALID_JSON", "Expected a valid JSON envelope", 400); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new ProxyError("INVALID_ENVELOPE", "Envelope must be a JSON object", 400);
  return payload;
}
function payloadBody(payload) {
  if (payload.bodyBase64 !== undefined) return base64ToBytes(String(payload.bodyBase64));
  if (payload.body === undefined || payload.body === null) return undefined;
  if (typeof payload.body === "string") return new TextEncoder().encode(payload.body);
  if (typeof payload.body === "object") return new TextEncoder().encode(JSON.stringify(payload.body));
  return new TextEncoder().encode(String(payload.body));
}

/* ----------------------------- SSRF and target policy ----------------------------- */
function ipv4IsPublic(host) {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p) || Number(p) > 255)) return false;
  const [a, b, c] = parts.map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168)) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}
function ipv6IsPublic(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(":")) return true;
  // Permit only global-unicast 2000::/3 literals. This also blocks IPv4-mapped,
  // ULA, loopback, link-local, multicast, NAT64 and other special-purpose ranges.
  const first = Number.parseInt(host.split(":")[0] || "0", 16);
  if (!Number.isFinite(first) || first < 0x2000 || first > 0x3fff) return false;
  const groups = host.split(":");
  if (first === 0x2002 || (first === 0x2001 && [0x0000, 0x0010, 0x0db8].includes(Number.parseInt(groups[1] || "0", 16)))) return false;
  return true;
}
function hostMatchesRule(host, rule) {
  const normalized = String(rule).trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === "*") return true;
  if (normalized.startsWith("*.")) return host.endsWith(normalized.slice(1)) && host !== normalized.slice(2);
  return host === normalized;
}
function validateTarget(rawUrl, config) {
  let target;
  try { target = new URL(rawUrl); } catch { throw new ProxyError("INVALID_URL", "Target URL must be an absolute URL", 400); }
  if (!(["http:", "https:"].includes(target.protocol))) throw new ProxyError("UNSUPPORTED_PROTOCOL", "Only HTTP and HTTPS targets are supported", 400);
  if (target.username || target.password) throw new ProxyError("URL_CREDENTIALS_BLOCKED", "Credentials inside target URLs are not allowed", 400);
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".test") || host.endsWith(".invalid") || host.endsWith(".example") || host === "home.arpa" || host.endsWith(".home.arpa") || host === "metadata.google.internal" || host === "metadata" || host === "instance-data") {
    throw new ProxyError("PRIVATE_TARGET_BLOCKED", "Local and metadata destinations are blocked", 403);
  }
  if (host.includes(":")) {
    if (!ipv6IsPublic(host)) throw new ProxyError("PRIVATE_TARGET_BLOCKED", "Private or reserved IP destinations are blocked", 403);
  } else if (/^\d+(?:\.\d+){0,3}$/.test(host) && !ipv4IsPublic(host)) {
    throw new ProxyError("PRIVATE_TARGET_BLOCKED", "Private or reserved IP destinations are blocked", 403);
  }
  if (config.blocklist.some((rule) => hostMatchesRule(host, rule))) throw new ProxyError("TARGET_BLOCKED", "Target host is blocklisted", 403);
  if (!config.allowlist.includes("*") && !config.allowlist.some((rule) => hostMatchesRule(host, rule))) {
    throw new ProxyError("TARGET_NOT_ALLOWED", `Target host is not allowlisted: ${host}`, 403);
  }
  return target;
}

/* ----------------------------- State RPC ----------------------------- */
async function stateCall(env, name, data) {
  if (!env.STATE) throw new ProxyError("STATE_UNAVAILABLE", "Durable Object binding STATE is not configured", 503);
  const id = env.STATE.idFromName(name);
  const stub = env.STATE.get(id);
  const response = await stub.fetch(`${INTERNAL}/${data.op}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data)
  });
  if (!response.ok) throw new ProxyError("STATE_ERROR", "State storage operation failed", 503);
  return response.json();
}
function normalizeOrigin(value) {
  if (!value) return "no-origin";
  try { const url = new URL(value); return `${url.protocol}//${url.host}`; } catch { return "invalid-origin"; }
}
async function checkRateLimits(env, config, request, sessionId) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const origin = normalizeOrigin(request.headers.get("Origin"));
  const checks = [
    { key: sessionId ? `session:${sessionId}` : `client:${ip}`, label: "session", limit: config.rate.session },
    { key: `origin:${origin}`, label: "origin", limit: config.rate.origin },
    { key: "global:all", label: "global", limit: config.rate.global }
  ];
  const result = await stateCall(env, "rate:central", { op: "rate_multi", checks, windowSeconds: 60 });
  if (!result.allowed) throw new ProxyError("RATE_LIMITED", `${result.bucket} rate limit exceeded`, 429, { bucket: result.bucket, retryAfter: result.retryAfter });
}

function newSessionId() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ----------------------------- Cookie jar ----------------------------- */
function splitSetCookieHeaders(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const combined = headers.get("set-cookie");
  if (!combined) return [];
  return combined.split(/,(?=\s*[^;,=\s]+=[^;,]*)/g).map((v) => v.trim()).filter(Boolean);
}
function defaultCookiePath(pathname) {
  if (!pathname || !pathname.startsWith("/") || pathname === "/") return "/";
  const last = pathname.lastIndexOf("/");
  return last <= 0 ? "/" : pathname.slice(0, last);
}
function parseSetCookie(line, target, now = Date.now()) {
  const pieces = String(line).split(";");
  const first = pieces.shift();
  const equals = first.indexOf("=");
  if (equals <= 0) return null;
  const name = first.slice(0, equals).trim();
  const value = first.slice(equals + 1).trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return null;
  const cookie = {
    name, value, domain: target.hostname.toLowerCase(), hostOnly: true,
    path: defaultCookiePath(target.pathname), secure: false, httpOnly: false,
    sameSite: null, expiresAt: null, createdAt: now
  };
  for (const part of pieces) {
    const i = part.indexOf("=");
    const key = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? "" : part.slice(i + 1).trim();
    if (key === "domain" && val) {
      const domain = val.replace(/^\./, "").toLowerCase();
      const host = target.hostname.toLowerCase();
      if (host !== domain && !host.endsWith(`.${domain}`)) return null;
      cookie.domain = domain;
      cookie.hostOnly = false;
    } else if (key === "path" && val.startsWith("/")) cookie.path = val;
    else if (key === "secure") cookie.secure = true;
    else if (key === "httponly") cookie.httpOnly = true;
    else if (key === "samesite") cookie.sameSite = val;
    else if (key === "max-age" && /^-?\d+$/.test(val)) cookie.expiresAt = now + Number(val) * 1000;
    else if (key === "expires" && cookie.expiresAt === null) {
      const time = Date.parse(val);
      if (Number.isFinite(time)) cookie.expiresAt = time;
    }
  }
  if (cookie.name.startsWith("__Secure-") && !cookie.secure) return null;
  if (cookie.name.startsWith("__Host-") && (!cookie.secure || !cookie.hostOnly || cookie.path !== "/")) return null;
  if (cookie.expiresAt !== null && cookie.expiresAt <= now) cookie.delete = true;
  return cookie;
}
function cookieApplies(cookie, target, now = Date.now()) {
  if (cookie.expiresAt !== null && cookie.expiresAt <= now) return false;
  const host = target.hostname.toLowerCase();
  const domainMatch = cookie.hostOnly ? host === cookie.domain : (host === cookie.domain || host.endsWith(`.${cookie.domain}`));
  const path = target.pathname || "/";
  const pathMatch = path === cookie.path || path.startsWith(cookie.path.endsWith("/") ? cookie.path : `${cookie.path}/`) || cookie.path === "/";
  return domainMatch && pathMatch && (!cookie.secure || target.protocol === "https:");
}
async function getSessionCookies(env, sessionId, originKey, target) {
  const result = await stateCall(env, `session:${sessionId}`, { op: "cookies_get", origin: originKey });
  const cookies = Array.isArray(result.cookies) ? result.cookies : [];
  const applicable = cookies.filter((cookie) => cookieApplies(cookie, target));
  return applicable.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}
async function saveSetCookies(env, sessionId, originKey, target, lines, ttlSeconds) {
  if (!lines.length) return;
  const parsed = lines.map((line) => parseSetCookie(line, target)).filter(Boolean);
  if (!parsed.length) return;
  await stateCall(env, `session:${sessionId}`, { op: "cookies_set", origin: originKey, cookies: parsed, ttlSeconds });
}

/* ----------------------------- Header policy ----------------------------- */
function buildUpstreamHeaders(inputHeaders, config, serviceHeaders = {}, cookieHeader = "") {
  const output = new Headers();
  const source = new Headers(inputHeaders || {});
  for (const name of config.forwardHeaders) {
    if (name === "x-api-key" || name === "x-proxy-session" || name === "x-upstream-api-key") continue;
    const value = source.get(name);
    if (value !== null && !HOP_BY_HOP.has(name) && name !== "cookie" && name !== "origin") output.set(name, value);
  }
  const upstreamKey = source.get("x-upstream-api-key");
  if (upstreamKey) output.set("X-API-Key", upstreamKey);
  // Service-defined headers take precedence over caller-provided headers.
  for (const [name, value] of Object.entries(serviceHeaders || {})) {
    const key = name.toLowerCase();
    if (!HOP_BY_HOP.has(key) && key !== "host" && key !== "cookie" && key !== "content-length") output.set(name, String(value));
  }
  if (cookieHeader) output.set("Cookie", cookieHeader);
  return output;
}

/* ----------------------------- Services ----------------------------- */
// Services are intentionally registered in one file to preserve the five-file package limit.
// A service provides preprocess(), ops and optional postprocess().
const SERVICE_REGISTRY = {
  jsonplaceholder: {
    description: "Sample read-only JSON API service",
    baseUrl: "https://jsonplaceholder.typicode.com",
    methods: ["GET", "HEAD"],
    ops: {
      listPosts: () => ({ url: "/posts", method: "GET" }),
      getPost: ({ params }) => {
        const id = String(params?.id ?? "");
        if (!/^\d{1,6}$/.test(id)) throw new ProxyError("INVALID_SERVICE_PARAMS", "getPost requires a numeric id", 400);
        return { url: `/posts/${id}`, method: "GET" };
      }
    },
    preprocess({ op, params }) {
      const handler = this.ops[op];
      if (!handler) throw new ProxyError("UNKNOWN_SERVICE_OPERATION", `Unknown jsonplaceholder operation: ${op}`, 404);
      return handler({ params });
    }
  }
};

async function resolveService(payload, request) {
  const serviceName = String(payload.service || "");
  const service = SERVICE_REGISTRY[serviceName];
  if (!service) throw new ProxyError("UNKNOWN_SERVICE", `Unknown service: ${serviceName}`, 404);
  const op = String(payload.op || "");
  const params = payload.params && typeof payload.params === "object" ? payload.params : {};
  const descriptor = await service.preprocess({ op, params, request, payload });
  const resolvedMethod = String(descriptor.method || "GET").toUpperCase();
  if (Array.isArray(service.methods) && !service.methods.includes(resolvedMethod)) {
    throw new ProxyError("SERVICE_METHOD_NOT_ALLOWED", `Method ${resolvedMethod} is not enabled for service ${serviceName}`, 405);
  }
  const target = new URL(descriptor.url, service.baseUrl);
  return {
    url: target.href,
    method: resolvedMethod,
    headers: payload.headers || request.headers,
    serviceHeaders: descriptor.headers || {},
    body: descriptor.body ?? payloadBody(payload),
    jsonBody: (descriptor.body !== undefined && descriptor.body !== null && typeof descriptor.body === "object" && !(descriptor.body instanceof Uint8Array)) || (payload.body !== null && typeof payload.body === "object" && payload.bodyBase64 === undefined),
    service,
    serviceName,
    op,
    params
  };
}

/* ----------------------------- Upstream fetch ----------------------------- */
class ProxyError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.name = "ProxyError";
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}
function redirectMethod(status, method) {
  if (status === 303 && method !== "HEAD") return "GET";
  if ((status === 301 || status === 302) && method === "POST") return "GET";
  return method;
}
function responseHeadersFromUpstream(upstream, finalUrl, cookieLines, includeProxyHeaders) {
  const headers = new Headers();
  for (const [name, value] of upstream.headers) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || key === "set-cookie" || (includeProxyHeaders && key.startsWith("access-control-"))) continue;
    if (key === "content-length") continue;
    headers.append(name, value);
  }
  if (includeProxyHeaders) {
    if (upstream.headers.get("location")) headers.set("Location", upstream.headers.get("location"));
    headers.set("X-Final-URL", finalUrl);
    headers.set("X-Final-Status", String(upstream.status));
    if (cookieLines.length) headers.set("X-Proxy-Set-Cookie-JSON", JSON.stringify(cookieLines));
  }
  return headers;
}
function limitedStream(body, maxBytes, abortController, clearTimer) {
  if (!body) return null;
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { clearTimer(); controller.close(); return; }
        total += value.byteLength;
        if (total > maxBytes) {
          abortController.abort("response size limit exceeded");
          await reader.cancel("response size limit exceeded");
          clearTimer();
          controller.error(new Error("Response size limit exceeded"));
          return;
        }
        controller.enqueue(value);
      } catch (error) { clearTimer(); controller.error(error); }
    },
    async cancel(reason) { clearTimer(); abortController.abort(reason); try { await reader.cancel(reason); } catch { /* noop */ } }
  });
}
async function performUpstream({ url, method, headers, body, redirectMode, sessionId, mode, config, env, requestId, timeoutMs, service }) {
  let current = validateTarget(url, config);
  let currentMethod = method.toUpperCase();
  if (!["GET", "POST", "OPTIONS", "HEAD", "PUT", "PATCH", "DELETE"].includes(currentMethod)) throw new ProxyError("METHOD_NOT_ALLOWED", "Unsupported HTTP method", 405);
  const redirectLimit = config.maxRedirects;
  let redirects = 0;
  const allCookieLines = [];
  let upstream;
  let timer;
  const controller = new AbortController();
  const clearTimer = () => { if (timer) clearTimeout(timer); timer = null; };
  timer = setTimeout(() => controller.abort("upstream timeout"), timeoutMs);
  let requestHeaders = new Headers(headers);
  let requestBody = body;
  const sessionOrigin = () => `${current.protocol}//${current.host}`;
  try {
    while (true) {
      const originKey = sessionOrigin();
      if (mode === "session" && sessionId) {
        const jarCookie = await getSessionCookies(env, sessionId, originKey, current);
        if (jarCookie) requestHeaders.set("Cookie", jarCookie);
        else requestHeaders.delete("Cookie");
      } else requestHeaders.delete("Cookie");
      const fetchHeaders = new Headers(requestHeaders);
      for (const name of HOP_BY_HOP) fetchHeaders.delete(name);
      fetchHeaders.delete("host");
      fetchHeaders.delete("content-length");
      upstream = await fetch(current.href, {
        method: currentMethod,
        headers: fetchHeaders,
        body: ["GET", "HEAD"].includes(currentMethod) ? undefined : requestBody,
        redirect: "manual",
        signal: controller.signal
      });
      const cookies = splitSetCookieHeaders(upstream.headers);
      if (cookies.length) {
        allCookieLines.push(...cookies);
        if (mode === "session" && sessionId) await saveSetCookies(env, sessionId, originKey, current, cookies, config.sessionTtlSeconds);
      }
      const location = upstream.headers.get("location");
      const isRedirect = upstream.status >= 300 && upstream.status < 400;
      if (!isRedirect || redirectMode === "manual") break;
      if (redirectMode === "error") {
        try { await upstream.body?.cancel("redirect rejected"); } catch { /* noop */ }
        throw new ProxyError("UPSTREAM_REDIRECT", "Destination returned a 3xx response and redirect mode is error", 502, { upstreamStatus: upstream.status, location });
      }
      if (redirectMode !== "follow") throw new ProxyError("INVALID_REDIRECT_MODE", "redirect must be manual, follow or error", 400);
      if (!location) break;
      if (redirects >= redirectLimit) {
        try { await upstream.body?.cancel("redirect limit reached"); } catch { /* noop */ }
        throw new ProxyError("TOO_MANY_REDIRECTS", "Maximum redirect count exceeded", 502, { maxRedirects: redirectLimit });
      }
      try { await upstream.body?.cancel("following redirect"); } catch { /* noop */ }
      const next = validateTarget(new URL(location, current).href, config);
      if (next.origin !== current.origin) {
        for (const name of [...requestHeaders.keys()]) {
          if (name === "authorization" || name === "cookie" || name === "x-api-key" || /(?:token|secret|api-key)$/i.test(name)) {
            requestHeaders.delete(name);
          }
        }
      }
      currentMethod = redirectMethod(upstream.status, currentMethod);
      if (currentMethod === "GET" || currentMethod === "HEAD") requestBody = undefined;
      current = next;
      redirects++;
    }
    const contentLength = Number(upstream.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > config.maxResponseBytes) {
      clearTimer();
      try { await upstream.body?.cancel("response too large"); } catch { /* noop */ }
      throw new ProxyError("RESPONSE_TOO_LARGE", "Upstream response exceeds configured size limit", 502, { maxResponseBytes: config.maxResponseBytes });
    }
    const includeProxyHeaders = mode !== "passthrough";
    const headersOut = responseHeadersFromUpstream(upstream, current.href, allCookieLines, includeProxyHeaders);
    headersOut.set("X-Request-ID", requestId);
    if (upstream.headers.has("retry-after")) headersOut.set("Retry-After", upstream.headers.get("retry-after"));
    let responseBody = null;
    if (currentMethod !== "HEAD" && upstream.status !== 204 && upstream.status !== 304 && upstream.body) {
      responseBody = limitedStream(upstream.body, config.maxResponseBytes, controller, clearTimer);
    } else clearTimer();
    let result = new Response(responseBody, { status: upstream.status, statusText: upstream.statusText, headers: headersOut });
    if (service?.postprocess) result = await service.postprocess({ response: result, finalUrl: current.href, redirects, requestId });
    return { response: result, finalUrl: current.href, redirects, upstreamStatus: upstream.status, cookieLines: allCookieLines };
  } catch (error) {
    clearTimer();
    if (error instanceof ProxyError) throw error;
    if (controller.signal.aborted) throw new ProxyError("UPSTREAM_TIMEOUT", "Upstream request timed out or exceeded a streaming limit", 504, { timeoutMs });
    throw new ProxyError("UPSTREAM_FETCH_FAILED", "Could not fetch the upstream destination", 502, { cause: error?.message || "network error" });
  }
}

/* ----------------------------- Routing and handlers ----------------------------- */
function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}
function authenticate(request, env) {
  if (!env.API_KEY) return;
  // Proxy authentication is deliberately isolated from upstream Authorization headers.
  const supplied = request.headers.get("X-API-Key") || "";
  if (!constantTimeEqual(supplied, env.API_KEY)) throw new ProxyError("UNAUTHORIZED", "A valid X-API-Key is required", 401);
}
function readSessionId(request, payload = {}) {
  const id = String(payload.sessionId || request.headers.get("X-Proxy-Session") || "");
  if (!id) return "";
  if (!/^[a-f0-9]{64}$/.test(id)) throw new ProxyError("INVALID_SESSION_ID", "Session ID format is invalid", 400);
  return id;
}
function parsePathTarget(pathname, prefix) {
  const suffix = pathname.slice(prefix.length);
  if (!suffix) return "";
  try { return decodeURIComponent(suffix); } catch { throw new ProxyError("INVALID_URL_ENCODING", "Target URL path is not valid URL encoding", 400); }
}
function normalizeMode(value, fallback = "cors") {
  const mode = String(value || fallback).toLowerCase();
  if (!["passthrough", "cors", "session", "service"].includes(mode)) throw new ProxyError("INVALID_MODE", "mode must be passthrough, cors, session or service", 400);
  return mode;
}
async function makeCacheKey(request, targetUrl, mode, headers) {
  const origin = normalizeOrigin(request.headers.get("Origin"));
  const varyHeaders = JSON.stringify(Array.from(headers.entries()).sort(([a], [b]) => a.localeCompare(b)));
  const input = `${mode}\n${targetUrl}\n${varyHeaders}\n${origin}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return new Request(`${new URL(request.url).origin}/__munitos_cache/${hex}`);
}
function cacheableResponse(response, cookieLines) {
  if (response.status !== 200 || cookieLines.length) return false;
  const control = (response.headers.get("cache-control") || "").toLowerCase();
  return !control.includes("no-store") && !control.includes("no-cache") && !control.includes("private") && !response.headers.has("set-cookie") && response.headers.get("vary") !== "*";
}

async function executeProxy(request, env, config, descriptor, requestId, ctx) {
  authenticate(request, env);
  const mode = normalizeMode(descriptor.mode, "cors");
  const sessionId = mode === "session" ? readSessionId(request, descriptor) : "";
  if (mode === "session" && !sessionId) throw new ProxyError("SESSION_REQUIRED", "Session mode requires sessionId or X-Proxy-Session", 400);
  if (mode === "session") {
    const sessionState = await stateCall(env, `session:${sessionId}`, { op: "session_check" });
    if (!sessionState.exists) throw new ProxyError("SESSION_NOT_FOUND", "Create a session with POST /api/session first", 404);
  }
  const method = String(descriptor.method || request.method || "GET").toUpperCase();
  const target = validateTarget(descriptor.url, config);
  const headers = buildUpstreamHeaders(descriptor.headers || request.headers, config, descriptor.serviceHeaders || {});
  await checkRateLimits(env, config, request, sessionId);
  const cacheTtl = numberFrom(descriptor.cacheTtl, 0, 0, 3600);
  const cacheEnabled = cacheTtl > 0 && method === "GET" && mode !== "session" && !headers.has("authorization") && !headers.has("cookie") && typeof caches !== "undefined" && caches.default;
  const cacheKey = cacheEnabled ? await makeCacheKey(request, target.href, mode, headers) : null;
  if (cacheKey) {
    try {
      const cached = await caches.default.match(cacheKey);
      if (cached) {
        const cachedHeaders = new Headers(cached.headers);
        cachedHeaders.set("X-Request-ID", requestId);
        cachedHeaders.set("X-Proxy-Cache", "HIT");
        return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: cachedHeaders });
      }
    } catch (error) { safeLog(config, { event: "cache_read_error", requestId, message: error.message }); }
  }
  if (descriptor.jsonBody && !headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
  if (descriptor.body === undefined && !["GET", "HEAD"].includes(method) && descriptor.useIncomingBody) {
    const raw = await readLimited(request, config.maxRequestBytes);
    descriptor.body = raw.length ? raw : undefined;
  }
  const timeoutMs = numberFrom(descriptor.timeoutMs, config.timeoutMs, 100, 120000);
  const result = await performUpstream({
    url: target.href, method, headers, body: descriptor.body, redirectMode: descriptor.redirect || "follow",
    sessionId, mode, config, env, requestId, timeoutMs, service: descriptor.service
  });
  let response = mode === "passthrough" ? result.response : withCors(result.response, request, config);
  if (cacheKey) {
    const cacheHeaders = new Headers(response.headers);
    cacheHeaders.set("X-Proxy-Cache", "MISS");
    response = new Response(response.body, { status: response.status, statusText: response.statusText, headers: cacheHeaders });
  }
  safeLog(config, { event: "proxy_complete", requestId, method, mode, targetHost: target.hostname, status: response.status, redirects: result.redirects });
  if (cacheKey && cacheableResponse(response, result.cookieLines)) {
    const cachedHeaders = new Headers(response.headers);
    cachedHeaders.set("Cache-Control", `public, max-age=${cacheTtl}`);
    const cacheResponse = new Response(response.clone().body, { status: response.status, statusText: response.statusText, headers: cachedHeaders });
    const put = caches.default.put(cacheKey, cacheResponse);
    if (ctx?.waitUntil) ctx.waitUntil(put.catch((error) => safeLog(config, { event: "cache_write_error", requestId, message: error.message })));
    else await put.catch((error) => safeLog(config, { event: "cache_write_error", requestId, message: error.message }));
  }
  return response;
}

async function handleEnvelope(request, env, config, requestId, ctx) {
  authenticate(request, env);
  if (request.method !== "POST") return errorResponse("METHOD_NOT_ALLOWED", "Use POST /api/proxy", 405, { allow: "POST, OPTIONS" });
  const payload = await parseEnvelope(request, config);
  let descriptor;
  const mode = normalizeMode(payload.mode, payload.service ? "service" : "cors");
  if (mode === "service" || payload.service) {
    const serviceDescriptor = await resolveService(payload, request);
    descriptor = { ...serviceDescriptor, mode: "service", sessionId: payload.sessionId, redirect: payload.redirect, timeoutMs: payload.timeoutMs, cacheTtl: payload.cacheTtl };
  } else {
    if (!payload.url) throw new ProxyError("URL_REQUIRED", "Envelope requires an absolute url", 400);
    descriptor = {
      url: String(payload.url), method: String(payload.method || "GET"), headers: payload.headers || {},
      body: payloadBody(payload), jsonBody: payload.body !== null && typeof payload.body === "object" && payload.bodyBase64 === undefined,
      mode, sessionId: payload.sessionId, redirect: payload.redirect,
      timeoutMs: payload.timeoutMs, cacheTtl: payload.cacheTtl
    };
  }
  return executeProxy(request, env, config, descriptor, requestId, ctx);
}

async function handlePathProxy(request, env, config, requestId, prefix, mode, ctx) {
  authenticate(request, env);
  const target = parsePathTarget(new URL(request.url).pathname, prefix) || new URL(request.url).searchParams.get("url");
  if (!target) throw new ProxyError("URL_REQUIRED", `Use ${prefix}<absolute-url>`, 400);
  const body = ["GET", "HEAD"].includes(request.method) ? undefined : await readLimited(request, config.maxRequestBytes);
  return executeProxy(request, env, config, {
    url: target,
    method: request.method,
    headers: request.headers,
    body: body?.length ? body : undefined,
    useIncomingBody: false,
    mode,
    sessionId: request.headers.get("X-Proxy-Session"),
    redirect: new URL(request.url).searchParams.get("redirect") || "follow",
    cacheTtl: new URL(request.url).searchParams.get("cacheTtl")
  }, requestId, ctx);
}

async function handleServicePath(request, env, config, requestId, ctx) {
  authenticate(request, env);
  const url = new URL(request.url);
  const [, , serviceName, op] = url.pathname.split("/");
  if (!serviceName || !op) throw new ProxyError("SERVICE_PATH_REQUIRED", "Use /s/<service>/<operation>", 400);
  const params = Object.fromEntries(url.searchParams.entries());
  for (const [key, value] of Object.entries(params)) if (key.startsWith("_") || key === "api_key") delete params[key];
  const payload = { service: serviceName, op, params };
  if (!["GET", "HEAD"].includes(request.method)) {
    const bytes = await readLimited(request, config.maxRequestBytes);
    if (bytes.length) payload.body = new TextDecoder().decode(bytes);
  }
  const serviceDescriptor = await resolveService(payload, request);
  return executeProxy(request, env, config, {
    ...serviceDescriptor, mode: "service", sessionId: request.headers.get("X-Proxy-Session"),
    redirect: url.searchParams.get("redirect") || "follow",
    cacheTtl: url.searchParams.get("cacheTtl")
  }, requestId, ctx);
}

function sdkResponse(request) {
  const base = new URL(request.url).origin;
  const script = `(() => {
  const BASE = ${JSON.stringify(base)};
  const proxyOrigin = new URL(BASE).origin;
  const state = { sessionId: null, installed: false, fetch: null, xhrOpen: null, xhrSetHeader: null };
  const route = (url) => BASE + (state.sessionId ? "/session/" : "/cors/") + encodeURIComponent(url);
  const shouldProxy = (url) => {
    try {
      const target = new URL(url, location.href);
      return target.origin !== location.origin && target.origin !== proxyOrigin;
    } catch { return false; }
  };
  async function send(input, init) {
    const request = input instanceof Request ? new Request(input, init) : null;
    const source = request ? request.url : String(input);
    if (!shouldProxy(source)) return (state.fetch || window.fetch).call(window, input, init);
    const target = new URL(source, location.href);
    const method = (request ? request.method : (init && init.method) || "GET").toUpperCase();
    const headers = new Headers(request ? request.headers : (init && init.headers) || {});
    if (state.sessionId) headers.set("X-Proxy-Session", state.sessionId);
    const body = ["GET", "HEAD"].includes(method) ? undefined : (request ? request.body : (init && init.body));
    const options = {
      method,
      headers,
      body,
      mode: "cors",
      credentials: "omit",
      redirect: "follow",
      cache: request ? request.cache : (init && init.cache),
      referrerPolicy: request ? request.referrerPolicy : (init && init.referrerPolicy),
      integrity: request ? request.integrity : (init && init.integrity),
      keepalive: request ? request.keepalive : (init && init.keepalive),
      signal: request ? request.signal : (init && init.signal)
    };
    if (body && typeof ReadableStream !== "undefined" && body instanceof ReadableStream) options.duplex = "half";
    return (state.fetch || window.fetch).call(window, new Request(route(target.href), options));
  }
  function install() {
    if (state.installed) return api;
    state.fetch = window.fetch;
    window.fetch = function(input, init) { return send(input, init); };
    window.fetch.__munitosWrapped = true;
    const proto = XMLHttpRequest.prototype;
    state.xhrOpen = proto.open;
    state.xhrSetHeader = proto.setRequestHeader;
    proto.open = function(method, url, ...rest) {
      if (!shouldProxy(url)) return state.xhrOpen.call(this, method, url, ...rest);
      const target = new URL(url, location.href);
      const result = state.xhrOpen.call(this, method, route(target.href), ...rest);
      if (state.sessionId) state.xhrSetHeader.call(this, "X-Proxy-Session", state.sessionId);
      return result;
    };
    proto.open.__munitosWrapped = true;
    state.installed = true;
    return api;
  }
  function restore() {
    if (!state.installed) return api;
    window.fetch = state.fetch;
    const proto = XMLHttpRequest.prototype;
    proto.open = state.xhrOpen;
    if (proto.setRequestHeader === state.xhrSetHeader) proto.setRequestHeader = state.xhrSetHeader;
    state.fetch = state.xhrOpen = state.xhrSetHeader = null;
    state.installed = false;
    return api;
  }
  const api = {
    version: "${VERSION}",
    setSession(id) { state.sessionId = id || null; return api; },
    getSession() { return state.sessionId; },
    request(url, init) { return send(url, init); },
    install,
    restore
  };
  window.MUNITOS_CORS = api;
  install();
})();`;
  return new Response(script, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" } });
}

async function handleMetrics(request, env) {
  authenticate(request, env);
  if (!env.API_KEY) throw new ProxyError("METRICS_DISABLED", "Set the API_KEY secret to enable private metrics", 404);
  if (request.method !== "GET") throw new ProxyError("METHOD_NOT_ALLOWED", "Use GET /api/metrics", 405);
  const stats = await stateCall(env, "rate:central", { op: "stats_get" });
  return json({ ok: true, requests: stats.total || 0, origins: stats.origins || {}, timestamp: new Date().toISOString() });
}

async function handleSession(request, env, config, requestId) {
  authenticate(request, env);
  const url = new URL(request.url);
  if (url.pathname === "/api/session") {
    if (request.method !== "POST") return errorResponse("METHOD_NOT_ALLOWED", "Use POST /api/session to create a session", 405);
    await checkRateLimits(env, config, request, "");
    const id = newSessionId();
    await stateCall(env, `session:${id}`, { op: "session_create", ttlSeconds: config.sessionTtlSeconds });
    return withCors(json({ ok: true, sessionId: id, expiresIn: config.sessionTtlSeconds }, 201), request, config);
  }
  const match = url.pathname.match(/^\/api\/session\/([a-f0-9]{64})(?:\/cookies)?$/);
  if (!match) throw new ProxyError("SESSION_NOT_FOUND", "Session endpoint not found", 404);
  const id = match[1];
  const isCookies = url.pathname.endsWith("/cookies");
  if (request.method === "DELETE" && !isCookies) {
    await stateCall(env, `session:${id}`, { op: "session_delete" });
    return withCors(json({ ok: true, deleted: true }), request, config);
  }
  if (request.method === "GET") {
    const origin = url.searchParams.get("origin");
    const result = await stateCall(env, `session:${id}`, { op: "session_inspect", origin });
    if (!result.exists) throw new ProxyError("SESSION_NOT_FOUND", "Session does not exist or has expired", 404);
    const includeValues = url.searchParams.get("includeValues") === "true" && Boolean(env.API_KEY);
    const cookieResult = isCookies ? result.cookies : undefined;
    const safeCookies = Array.isArray(cookieResult) ? cookieResult.map((cookie) => {
      const item = { name: cookie.name, domain: cookie.domain, hostOnly: cookie.hostOnly, path: cookie.path, secure: cookie.secure, httpOnly: cookie.httpOnly, expiresAt: cookie.expiresAt };
      if (includeValues) item.value = cookie.value;
      return item;
    }) : undefined;
    return withCors(json({ ok: true, session: { createdAt: result.createdAt, expiresAt: result.expiresAt }, ...(isCookies ? { cookies: safeCookies || [] } : {}) }), request, config);
  }
  if (request.method === "DELETE" && isCookies) {
    const origin = url.searchParams.get("origin");
    await stateCall(env, `session:${id}`, { op: "cookies_delete", origin });
    return withCors(json({ ok: true, cookiesDeleted: true, origin: origin || "all" }), request, config);
  }
  return errorResponse("METHOD_NOT_ALLOWED", "Unsupported session operation", 405);
}

function preflight(request, config) {
  return new Response(null, { status: 204, headers: corsHeaders(request, config) });
}
async function handleWebSocket(request, env, config, ctx) {
  authenticate(request, env);
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return errorResponse("WEBSOCKET_REQUIRED", "Upgrade: websocket is required", 426);
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  let closed = false;
  server.addEventListener("message", (event) => {
    const work = (async () => {
      let items;
      if (String(event.data).length > 65536) { server.send(JSON.stringify({ ok: false, error: "message_too_large" })); return; }
      try { items = JSON.parse(String(event.data)); } catch { server.send(JSON.stringify({ ok: false, error: "invalid_json" })); return; }
      if (!Array.isArray(items)) items = [items];
      if (items.length > 5) { server.send(JSON.stringify({ ok: false, error: "batch_limit_5" })); return; }
      for (const item of items) {
        try {
          const pseudoRequest = new Request("https://ws.internal/api/proxy", { method: "POST", headers: { "content-type": "application/json", "CF-Connecting-IP": request.headers.get("CF-Connecting-IP") || "unknown", "Origin": request.headers.get("Origin") || "" } });
          const id = makeRequestId();
          const payload = { ...item, mode: item.mode || "cors" };
          const target = payload.service ? await resolveService(payload, pseudoRequest) : { url: payload.url, method: payload.method, headers: payload.headers || {}, body: payloadBody(payload), mode: payload.mode, sessionId: payload.sessionId, redirect: payload.redirect };
          const wsConfig = { ...config, maxResponseBytes: Math.min(config.maxResponseBytes, 256 * 1024) };
          const response = await executeProxy(pseudoRequest, env, wsConfig, target, id);
          const body = await response.arrayBuffer();
          server.send(JSON.stringify({ ok: true, requestId: id, status: response.status, headers: Object.fromEntries(response.headers), bodyBase64: bytesToBase64(new Uint8Array(body)) }));
        } catch (error) { server.send(JSON.stringify({ ok: false, error: error.code || "proxy_error", message: error.message })); }
      }
    })();
    // Event listeners cannot await; keep each message task alive in the runtime.
    if (ctx?.waitUntil) ctx.waitUntil(work);
    else work.catch(() => { if (!closed) server.send(JSON.stringify({ ok: false, error: "internal_error" })); });
  });
  server.addEventListener("close", () => { closed = true; });
  server.addEventListener("error", () => { closed = true; });
  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request, env, ctx) {
    const config = getConfig(env);
    const requestId = makeRequestId();
    const url = new URL(request.url);
    const loggedPath = url.pathname.startsWith("/fwd/") || url.pathname.startsWith("/cors/") || url.pathname.startsWith("/session/")
      ? `${url.pathname.split("/").slice(0, 2).join("/")}/[target]`
      : url.pathname;
    safeLog(config, { event: "request", requestId, method: request.method, path: loggedPath, headers: redactHeaders(request.headers) });
    try {
      if (config.configError) throw new ProxyError("CONFIG_INVALID", config.configError, 500);
      if (request.method === "OPTIONS" && request.headers.has("Access-Control-Request-Method")) return preflight(request, config);
      let response;
      if (url.pathname === "/health") response = json({ ok: true, service: "MUNITOS CORS Gateway", version: VERSION, durableState: Boolean(env.STATE), services: Object.keys(SERVICE_REGISTRY) });
      else if (url.pathname === "/sdk.js") response = sdkResponse(request);
      else if (url.pathname === "/api/metrics") response = await handleMetrics(request, env);
      else if (url.pathname === "/api/proxy") response = await handleEnvelope(request, env, config, requestId, ctx);
      else if (url.pathname === "/api/session" || url.pathname.startsWith("/api/session/")) response = await handleSession(request, env, config, requestId);
      else if (url.pathname === "/ws/batch") response = await handleWebSocket(request, env, config, ctx);
      else if (url.pathname.startsWith("/fwd/")) response = await handlePathProxy(request, env, config, requestId, "/fwd/", "passthrough", ctx);
      else if (url.pathname.startsWith("/cors/")) response = await handlePathProxy(request, env, config, requestId, "/cors/", "cors", ctx);
      else if (url.pathname.startsWith("/session/")) response = await handlePathProxy(request, env, config, requestId, "/session/", "session", ctx);
      else if (url.pathname.startsWith("/s/")) response = await handleServicePath(request, env, config, requestId, ctx);
      else response = json({
        name: "MUNITOS CORS Gateway", version: VERSION,
        endpoints: { health: "/health", envelope: "POST /api/proxy", forward: "/fwd/<absolute-url>", cors: "/cors/<absolute-url>", session: "/session/<absolute-url>", service: "/s/<service>/<operation>", sessions: "/api/session", websocket: "/ws/batch", sdk: "/sdk.js", metrics: "/api/metrics" },
        services: Object.keys(SERVICE_REGISTRY)
      });
      if (response.status !== 101) {
        const headers = new Headers(response.headers);
        headers.set("X-Request-ID", requestId);
        response = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        if (["/", "/health", "/sdk.js", "/api/metrics"].includes(url.pathname)) response = withCors(response, request, config);
      }
      return response;
    } catch (error) {
      const known = error instanceof ProxyError;
      const status = known ? error.status : 500;
      const code = known ? error.code : "INTERNAL_ERROR";
      const message = known ? error.message : "Unexpected proxy error";
      safeLog(config, { event: "error", requestId, code, status, message, errorType: known ? undefined : (error?.name || "Error") });
      const headers = new Headers({ "X-Request-ID": requestId });
      if (error?.extra?.retryAfter) headers.set("Retry-After", String(error.extra.retryAfter));
      let response = errorResponse(code, message, status, error?.extra || {});
      response = new Response(response.body, { status: response.status, headers: mergeHeaders(response.headers, headers) });
      if (!url.pathname.startsWith("/fwd/")) response = withCors(response, request, config);
      return response;
    }
  }
};

/* ----------------------------- Durable Object ----------------------------- */
export class StateStore {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(request) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    let data;
    try { data = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
    const now = Date.now();
    try {
      let result;
      switch (data.op) {
        case "rate_multi": {
          const windowMs = Math.max(1000, Number(data.windowSeconds || 60) * 1000);
          result = await this.ctx.storage.transaction(async (txn) => {
            const key = "proxy_state";
            const state = await txn.get(key) || { buckets: {}, stats: { total: 0, origins: {} } };
            const buckets = state.buckets || {};
            for (const [bucketKey, value] of Object.entries(buckets)) {
              if (!value || now - value.windowStart > windowMs * 2) delete buckets[bucketKey];
            }
            let denial = null;
            for (const check of data.checks || []) {
              const windowStart = Math.floor(now / windowMs) * windowMs;
              const previous = buckets[check.key];
              const current = previous && previous.windowStart === windowStart ? previous.count + 1 : 1;
              buckets[check.key] = { windowStart, count: current };
              const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
              if (current > Number(check.limit || 1) && !denial) denial = { bucket: check.label, retryAfter };
              if (check.label === "origin") {
                const keyName = check.key.slice("origin:".length);
                const old = state.stats.origins[keyName] || { requests: 0, lastSeen: now };
                state.stats.origins[keyName] = { requests: old.requests + 1, lastSeen: now };
              }
            }
            state.stats.total = (state.stats.total || 0) + 1;
            const originEntries = Object.entries(state.stats.origins || {}).sort((a, b) => b[1].lastSeen - a[1].lastSeen).slice(0, 100);
            state.stats.origins = Object.fromEntries(originEntries);
            state.buckets = buckets;
            await txn.put(key, state);
            return denial ? { allowed: false, ...denial } : { allowed: true };
          });
          break;
        }
        case "stats_get": {
          const state = await this.ctx.storage.get("proxy_state") || { stats: { total: 0, origins: {} } };
          result = state.stats || { total: 0, origins: {} };
          break;
        }
        case "rate": {
          const windowMs = Math.max(1000, Number(data.windowSeconds || 60) * 1000);
          result = await this.ctx.storage.transaction(async (txn) => {
            const key = `rate:${data.bucket}`;
            const windowStart = Math.floor(now / windowMs) * windowMs;
            const previous = await txn.get(key);
            const current = previous && previous.windowStart === windowStart ? previous.count + 1 : 1;
            await txn.put(key, { windowStart, count: current });
            const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
            return { allowed: current <= Number(data.limit || 1), remaining: Math.max(0, Number(data.limit || 1) - current), retryAfter };
          });
          break;
        }
        case "session_create": {
          const ttlMs = Math.max(60000, Number(data.ttlSeconds || 604800) * 1000);
          await this.ctx.storage.put("session", { createdAt: now, expiresAt: now + ttlMs });
          if (this.ctx.storage.setAlarm) await this.ctx.storage.setAlarm(now + ttlMs);
          result = { exists: true, createdAt: now, expiresAt: now + ttlMs };
          break;
        }
        case "session_check": {
          const session = await this.ctx.storage.get("session");
          result = Boolean(session && session.expiresAt > now) ? { exists: true, ...session } : { exists: false };
          break;
        }
        case "session_inspect": {
          const session = await this.ctx.storage.get("session");
          if (!session || session.expiresAt <= now) { result = { exists: false }; break; }
          let cookies = [];
          if (data.origin) cookies = await this.ctx.storage.get(`cookies:${data.origin}`) || [];
          else {
            const list = await this.ctx.storage.list({ prefix: "cookies:" });
            for (const [, value] of list) cookies.push(...value);
          }
          result = { exists: true, ...session, cookies };
          break;
        }
        case "session_delete":
          await this.ctx.storage.deleteAll();
          if (this.ctx.storage.deleteAlarm) await this.ctx.storage.deleteAlarm();
          result = { deleted: true };
          break;
        case "cookies_get": {
          const session = await this.ctx.storage.get("session");
          if (!session || session.expiresAt <= now) { result = { cookies: [] }; break; }
          let cookies = await this.ctx.storage.get(`cookies:${data.origin}`) || [];
          cookies = cookies.filter((cookie) => cookie.expiresAt === null || cookie.expiresAt > now);
          result = { cookies };
          break;
        }
        case "cookies_set": {
          const session = await this.ctx.storage.get("session");
          if (!session || session.expiresAt <= now) throw new Error("Session expired");
          const key = `cookies:${data.origin}`;
          const cookies = await this.ctx.storage.get(key) || [];
          for (const incoming of data.cookies || []) {
            const index = cookies.findIndex((cookie) => cookie.name === incoming.name && cookie.domain === incoming.domain && cookie.path === incoming.path);
            if (incoming.delete) { if (index >= 0) cookies.splice(index, 1); }
            else if (index >= 0) cookies[index] = incoming;
            else cookies.push(incoming);
          }
          await this.ctx.storage.put(key, cookies);
          result = { saved: (data.cookies || []).length };
          break;
        }
        case "cookies_delete": {
          if (data.origin) await this.ctx.storage.delete(`cookies:${data.origin}`);
          else {
            const list = await this.ctx.storage.list({ prefix: "cookies:" });
            for (const key of list.keys()) await this.ctx.storage.delete(key);
          }
          result = { deleted: true };
          break;
        }
        default: return new Response(JSON.stringify({ error: "Unknown state operation" }), { status: 400, headers: { "content-type": "application/json" } });
      }
      return Response.json(result);
    } catch (error) {
      return Response.json({ error: error.message || "State error" }, { status: 500 });
    }
  }
  async alarm() {
    const session = await this.ctx.storage.get("session");
    if (session && session.expiresAt <= Date.now()) await this.ctx.storage.deleteAll();
  }
}

export {
  parseConfigYAML, getConfig, validateTarget, parseSetCookie, cookieApplies,
  splitSetCookieHeaders, buildUpstreamHeaders, performUpstream, SERVICE_REGISTRY
};
