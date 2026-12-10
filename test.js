import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker, { StateStore, parseConfigYAML, getConfig, validateTarget, parseSetCookie, cookieApplies, splitSetCookieHeaders, buildUpstreamHeaders, SERVICE_REGISTRY } from './index.js';

class MemoryStorage {
  constructor() { this.data = new Map(); this.alarmAt = null; }
  async get(key) { return this.data.get(key); }
  async put(key, value) { this.data.set(key, structuredClone(value)); }
  async delete(key) { return this.data.delete(key); }
  async deleteAll() { this.data.clear(); }
  async list({ prefix = '' } = {}) {
    return new Map([...this.data.entries()].filter(([key]) => String(key).startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]));
  }
  async transaction(fn) { return fn(this); }
  async setAlarm(at) { this.alarmAt = at; }
  async deleteAlarm() { this.alarmAt = null; }
}

class MemoryNamespace {
  constructor() { this.objects = new Map(); }
  idFromName(name) { return String(name); }
  get(id) {
    const name = String(id);
    if (!this.objects.has(name)) {
      const storage = new MemoryStorage();
      const object = new StateStore({ storage }, {});
      this.objects.set(name, { fetch: (url, init) => object.fetch(new Request(url, init)), object, storage });
    }
    return this.objects.get(name);
  }
}

const CONFIG = `timeout_ms: 15000
max_request_bytes: 1048576
max_response_bytes: 1048576
max_redirects: 3
session_ttl_seconds: 3600
rate_limit:
  session_per_minute: 10
  origin_per_minute: 20
  global_per_minute: 100
target_allowlist:
  - api.example.net
target_blocklist: []
cors:
  origins:
    - https://app.example.test
  allow_methods:
    - GET
    - POST
    - OPTIONS
    - HEAD
    - PUT
    - PATCH
    - DELETE
  allow_headers:
    - Content-Type
    - Authorization
    - X-Proxy-Session
    - X-API-Key
    - X-Upstream-API-Key
  expose_headers:
    - Location
    - X-Proxy-Set-Cookie-JSON
    - X-Final-URL
    - X-Final-Status
  max_age: 600
  credentials: false
forward_headers:
  - accept
  - accept-language
  - content-type
  - authorization
  - user-agent
log: false
`;

function makeEnv(overrides = {}) {
  return { STATE: new MemoryNamespace(), CONFIG_YAML: CONFIG, ...overrides };
}

function makeRequest(path, { method = 'GET', headers = {}, body } = {}) {
  return new Request(`https://proxy.example.test${path}`, { method, headers, body });
}

test('YAML config parser handles nested maps and lists', () => {
  const parsed = parseConfigYAML(CONFIG);
  assert.equal(parsed.timeout_ms, 15000);
  assert.equal(parsed.rate_limit.session_per_minute, 10);
  assert.deepEqual(parsed.target_allowlist, ['api.example.net']);
  assert.equal(getConfig({ CONFIG_YAML: CONFIG }).maxRedirects, 3);
});

test('target guard rejects private IPs and applies allowlist', () => {
  const config = getConfig({ CONFIG_YAML: CONFIG });
  assert.throws(() => validateTarget('http://127.0.0.1/admin', { ...config, allowlist: ['*'] }), /Private or reserved/);
  assert.throws(() => validateTarget('https://not-allowed.net/', config), /not allowlisted/);
  assert.equal(validateTarget('https://api.example.net/v1', config).hostname, 'api.example.net');
});

test('cookie parser applies path, domain, expiry and secure attributes', () => {
  const cookie = parseSetCookie('sid=abc; Path=/account; Domain=example.net; Secure; HttpOnly; Max-Age=120', new URL('https://api.example.net/account/login'));
  assert.equal(cookie.name, 'sid');
  assert.equal(cookie.domain, 'example.net');
  assert.equal(cookie.hostOnly, false);
  assert.equal(cookie.path, '/account');
  assert.equal(cookie.secure, true);
  assert.equal(cookie.httpOnly, true);
  assert.ok(cookie.expiresAt > Date.now());
});

test('health and CORS preflight endpoints respond', async () => {
  const env = makeEnv();
  const health = await worker.fetch(makeRequest('/health'), env, {});
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const options = await worker.fetch(makeRequest('/api/proxy', { method: 'OPTIONS', headers: { Origin: 'https://app.example.test', 'Access-Control-Request-Method': 'POST' } }), env, {});
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), 'https://app.example.test');
  assert.match(options.headers.get('access-control-allow-methods'), /POST/);
});

test('JSON envelope forwards allowed headers and raw JSON body', async () => {
  const env = makeEnv({ API_KEY: 'proxy-secret' });
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response('{"saved":true}', { status: 201, headers: { 'content-type': 'application/json' } });
  };
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-Key': 'proxy-secret', Origin: 'https://app.example.test', 'CF-Connecting-IP': '192.0.2.77' },
      body: JSON.stringify({
        url: 'https://api.example.net/items', method: 'POST', mode: 'cors',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer upstream-token' },
        body: { title: 'sample' }
      })
    }), env, {});
    assert.equal(response.status, 201);
    await response.text();
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://app.example.test');
    assert.equal(captured.url, 'https://api.example.net/items');
    assert.equal(captured.init.method, 'POST');
    assert.equal(captured.init.headers.get('authorization'), 'Bearer upstream-token');
    assert.equal(captured.init.headers.get('x-api-key'), null, 'proxy API key must never be sent upstream');
    assert.equal(captured.init.headers.get('content-type'), 'application/json');
    assert.equal(await new Response(captured.init.body).text(), '{"title":"sample"}');
  } finally { globalThis.fetch = originalFetch; }
});

test('session mode stores Set-Cookie and sends it on the next request', async () => {
  const env = makeEnv();
  const create = await worker.fetch(makeRequest('/api/session', { method: 'POST', headers: { Origin: 'https://app.example.test' } }), env, {});
  assert.equal(create.status, 201);
  const { sessionId } = await create.json();
  const originalFetch = globalThis.fetch;
  const observedCookies = [];
  let call = 0;
  globalThis.fetch = async (_url, init) => {
    observedCookies.push(init.headers.get('cookie'));
    call++;
    if (call === 1) return new Response('first', { headers: { 'set-cookie': 'sid=abc123; Path=/; HttpOnly; Secure; Max-Age=120' } });
    return new Response('second');
  };
  try {
    for (let i = 0; i < 2; i++) {
      const response = await worker.fetch(makeRequest('/api/proxy', {
        method: 'POST', headers: { 'content-type': 'application/json', Origin: 'https://app.example.test', 'CF-Connecting-IP': '192.0.2.10' },
        body: JSON.stringify({ url: 'https://api.example.net/private', mode: 'session', sessionId })
      }), env, {});
      assert.equal(response.status, 200);
      await response.text();
    }
    assert.equal(observedCookies[0], null);
    assert.equal(observedCookies[1], 'sid=abc123');
  } finally { globalThis.fetch = originalFetch; }
});

test('manual redirect returns Location; follow mode follows within the limit', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (url) => {
    requests++;
    if (String(url).endsWith('/start')) return new Response(null, { status: 302, headers: { Location: 'https://api.example.net/final' } });
    return new Response('done', { status: 200 });
  };
  try {
    const manual = await worker.fetch(makeRequest('/api/proxy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://api.example.net/start', redirect: 'manual' }) }), env, {});
    assert.equal(manual.status, 302);
    await manual.text();
    assert.equal(manual.headers.get('location'), 'https://api.example.net/final');
    const followed = await worker.fetch(makeRequest('/api/proxy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://api.example.net/start', redirect: 'follow' }) }), env, {});
    assert.equal(followed.status, 200);
    assert.equal(await followed.text(), 'done');
    assert.equal(requests, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test('SSRF guard blocks localhost before network access', async () => {
  const env = makeEnv({ CONFIG_YAML: CONFIG.replace('  - api.example.net', '  - "*"') });
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return new Response('should not run'); };
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://localhost:8787/admin' }) }), env, {});
    assert.equal(response.status, 403);
    assert.equal(called, false);
  } finally { globalThis.fetch = originalFetch; }
});

test('per-client rate limit returns 429 and Retry-After', async () => {
  const rateConfig = CONFIG.replace('session_per_minute: 10', 'session_per_minute: 1');
  const env = makeEnv({ CONFIG_YAML: rateConfig });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('ok');
  try {
    const req = () => makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '192.0.2.44', Origin: 'https://app.example.test' },
      body: JSON.stringify({ url: 'https://api.example.net/rate' })
    });
    const first = await worker.fetch(req(), env, {});
    assert.equal(first.status, 200);
    await first.text();
    const limited = await worker.fetch(req(), env, {});
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('path-based CORS endpoint forwards an encoded target URL', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  let requested = '';
  globalThis.fetch = async (url) => { requested = String(url); return new Response('path-ok'); };
  try {
    const target = 'https://api.example.net/v1/items';
    const response = await worker.fetch(makeRequest(`/cors/${encodeURIComponent(target)}`, { headers: { Origin: 'https://app.example.test', 'CF-Connecting-IP': '192.0.2.55' } }), env, {});
    assert.equal(response.status, 200);
    assert.equal(requested, target);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://app.example.test');
    assert.equal(await response.text(), 'path-ok');
  } finally { globalThis.fetch = originalFetch; }
});

test('service registry resolves a named operation and applies service mode', async () => {
  const env = makeEnv({ CONFIG_YAML: CONFIG.replace('  - api.example.net', '  - api.example.net\n  - jsonplaceholder.typicode.com') });
  const originalFetch = globalThis.fetch;
  let requested = '';
  globalThis.fetch = async (url) => { requested = String(url); return new Response('{"id":7}', { headers: { 'content-type': 'application/json' } }); };
  try {
    const response = await worker.fetch(makeRequest('/s/jsonplaceholder/getPost?id=7', { headers: { Origin: 'https://app.example.test' } }), env, {});
    assert.equal(response.status, 200);
    assert.equal(requested, 'https://jsonplaceholder.typicode.com/posts/7');
    assert.equal((await response.json()).id, 7);
    assert.equal(response.headers.get('x-final-status'), '200');
  } finally { globalThis.fetch = originalFetch; }
});

test('redirect error mode rejects every 3xx response, even without Location', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 304 });
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://api.example.net/cache', redirect: 'error' }) }), env, {});
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'UPSTREAM_REDIRECT');
  } finally { globalThis.fetch = originalFetch; }
});


test('header policy forwards only configured headers and blocks hop-by-hop and proxy secrets', () => {
  const config = getConfig({ CONFIG_YAML: CONFIG.replace('  - user-agent', '  - user-agent\n  - referer\n  - x-requested-with') });
  const headers = buildUpstreamHeaders({
    Accept: 'application/json',
    'Accept-Language': 'fa-IR',
    'Content-Type': 'application/json',
    'User-Agent': 'MUNITOS-Test/1',
    Referer: 'https://app.example.test/',
    'X-Requested-With': 'fetch',
    Authorization: 'Bearer upstream',
    'X-API-Key': 'proxy-secret',
    'X-Upstream-API-Key': 'upstream-key',
    Host: 'attacker.invalid',
    Connection: 'keep-alive',
    Cookie: 'browser=must-not-forward',
    Origin: 'https://app.example.test'
  }, config);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('accept-language'), 'fa-IR');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('user-agent'), 'MUNITOS-Test/1');
  assert.equal(headers.get('referer'), 'https://app.example.test/');
  assert.equal(headers.get('x-requested-with'), 'fetch');
  assert.equal(headers.get('authorization'), 'Bearer upstream');
  assert.equal(headers.get('x-api-key'), 'upstream-key');
  assert.equal(headers.get('host'), null);
  assert.equal(headers.get('connection'), null);
  assert.equal(headers.get('cookie'), null);
  assert.equal(headers.get('origin'), null);
});

test('JSON body automatically receives JSON Content-Type and bodyBase64 stays binary', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (_url, init) => {
    seen.push({ headers: init.headers, body: init.body });
    return new Response('ok');
  };
  try {
    const jsonResponse = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/json', method: 'POST', body: { hello: 'world' } })
    }), env, {});
    assert.equal(jsonResponse.status, 200);
    await jsonResponse.text();
    assert.equal(seen[0].headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(await new Response(seen[0].body).text(), '{"hello":"world"}');

    const bytes = Uint8Array.from([0, 1, 2, 255]);
    const encoded = Buffer.from(bytes).toString('base64');
    const binaryResponse = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/binary', method: 'POST', bodyBase64: encoded, headers: { 'Content-Type': 'application/octet-stream' } })
    }), env, {});
    assert.equal(binaryResponse.status, 200);
    await binaryResponse.text();
    assert.deepEqual(new Uint8Array(await new Response(seen[1].body).arrayBuffer()), bytes);
    assert.equal(seen[1].headers.get('content-type'), 'application/octet-stream');
  } finally { globalThis.fetch = originalFetch; }
});

test('path OPTIONS is forwarded upstream while browser preflight is answered locally', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  let capturedMethod = '';
  globalThis.fetch = async (_url, init) => { capturedMethod = init.method; return new Response(null, { status: 204 }); };
  try {
    const actualOptions = await worker.fetch(makeRequest(`/cors/${encodeURIComponent('https://api.example.net/options')}`, { method: 'OPTIONS' }), env, {});
    assert.equal(actualOptions.status, 204);
    assert.equal(capturedMethod, 'OPTIONS');

    const preflight = await worker.fetch(makeRequest('/cors/https%3A%2F%2Fapi.example.net%2Foptions', {
      method: 'OPTIONS', headers: { Origin: 'https://app.example.test', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,authorization' }
    }), env, {});
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/i);
    assert.equal(capturedMethod, 'OPTIONS', 'preflight must not hit upstream');
  } finally { globalThis.fetch = originalFetch; }
});

test('passthrough returns upstream headers without adding CORS or proxy metadata', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('plain', { headers: { 'x-upstream-marker': 'yes' } });
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: 'https://app.example.test' },
      body: JSON.stringify({ url: 'https://api.example.net/plain', mode: 'passthrough' })
    }), env, {});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-upstream-marker'), 'yes');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('x-final-url'), null);
    await response.text();
  } finally { globalThis.fetch = originalFetch; }
});

test('cors mode exposes final URL, final status, Location and Set-Cookie JSON', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('redirect body', {
    status: 302,
    headers: { Location: 'https://api.example.net/next', 'Set-Cookie': 'sid=one; Path=/; Secure' }
  });
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: 'https://app.example.test' },
      body: JSON.stringify({ url: 'https://api.example.net/start', redirect: 'manual' })
    }), env, {});
    assert.equal(response.status, 302);
    await response.text();
    assert.equal(response.headers.get('location'), 'https://api.example.net/next');
    assert.equal(response.headers.get('x-final-url'), 'https://api.example.net/start');
    assert.equal(response.headers.get('x-final-status'), '302');
    const setCookies = JSON.parse(response.headers.get('x-proxy-set-cookie-json'));
    assert.ok(setCookies.some((line) => line.startsWith('sid=one')));
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('access-control-expose-headers').includes('Location'), true);
  } finally { globalThis.fetch = originalFetch; }
});

test('cookie matching respects Domain, Path, Secure and expiry', () => {
  const now = Date.now();
  const target = new URL('https://api.example.net/account/profile');
  const secure = parseSetCookie('sid=x; Domain=example.net; Path=/account; Secure; Max-Age=30', target, now);
  assert.equal(cookieApplies(secure, new URL('https://sub.example.net/account/view'), now + 1000), true);
  assert.equal(cookieApplies(secure, new URL('https://api.example.net/public'), now + 1000), false);
  assert.equal(cookieApplies(secure, new URL('http://api.example.net/account/view'), now + 1000), false);
  assert.equal(cookieApplies(secure, new URL('https://example.org/account/view'), now + 1000), false);
  assert.equal(cookieApplies(secure, target, now + 31000), false);

  const mismatch = parseSetCookie('bad=x; Domain=evil.example', target, now);
  assert.equal(mismatch, null);
  const deleted = parseSetCookie('sid=; Max-Age=0', target, now);
  assert.equal(deleted.delete, true);
});

test('Set-Cookie splitter keeps Expires commas and separates multiple cookies', () => {
  const headers = new Headers();
  headers.append('Set-Cookie', 'a=1; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Path=/');
  headers.append('Set-Cookie', 'b=2; Path=/');
  const lines = splitSetCookieHeaders(headers);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /Expires=Wed, 21 Oct 2030/);
  assert.match(lines[1], /^b=2/);
});

test('session management API creates, inspects, deletes cookies and deletes a session', async () => {
  const env = makeEnv();
  const create = await worker.fetch(makeRequest('/api/session', { method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.90' } }), env, {});
  assert.equal(create.status, 201);
  const { sessionId } = await create.json();
  const inspect = await worker.fetch(makeRequest(`/api/session/${sessionId}`), env, {});
  assert.equal(inspect.status, 200);
  assert.ok((await inspect.json()).session.expiresAt > Date.now());
  const deleteCookies = await worker.fetch(makeRequest(`/api/session/${sessionId}/cookies`, { method: 'DELETE' }), env, {});
  assert.equal(deleteCookies.status, 200);
  const deleted = await worker.fetch(makeRequest(`/api/session/${sessionId}`, { method: 'DELETE' }), env, {});
  assert.equal(deleted.status, 200);
  const gone = await worker.fetch(makeRequest(`/api/session/${sessionId}`), env, {});
  assert.equal(gone.status, 404);
});

test('session cookie jar isolates cookies by upstream origin', async () => {
  const env = makeEnv({ CONFIG_YAML: CONFIG.replace('  - api.example.net', '  - api.example.net\n  - other.example.net') });
  const create = await worker.fetch(makeRequest('/api/session', { method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.91' } }), env, {});
  const { sessionId } = await create.json();
  const originalFetch = globalThis.fetch;
  const observed = [];
  globalThis.fetch = async (url, init) => {
    observed.push({ url: String(url), cookie: init.headers.get('cookie') });
    if (String(url).endsWith('/set')) return new Response('ok', { headers: { 'Set-Cookie': 'sid=api; Path=/; Secure' } });
    return new Response('ok');
  };
  try {
    for (const target of ['https://api.example.net/set', 'https://api.example.net/read', 'https://other.example.net/read']) {
      const response = await worker.fetch(makeRequest('/api/proxy', {
        method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '192.0.2.92' },
        body: JSON.stringify({ url: target, mode: 'session', sessionId })
      }), env, {});
      assert.equal(response.status, 200);
      await response.text();
    }
    assert.equal(observed[0].cookie, null);
    assert.equal(observed[1].cookie, 'sid=api');
    assert.equal(observed[2].cookie, null);
  } finally { globalThis.fetch = originalFetch; }
});

test('session, origin and global rate-limit buckets are independently enforced', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('ok');
  try {
    const perOriginEnv = makeEnv({ CONFIG_YAML: CONFIG.replace('origin_per_minute: 20', 'origin_per_minute: 1') });
    const requestWith = (ip, origin) => makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip, Origin: origin },
      body: JSON.stringify({ url: 'https://api.example.net/rate' })
    });
    const first = await worker.fetch(requestWith('192.0.2.1', 'https://app.example.test'), perOriginEnv, {});
    assert.equal(first.status, 200); await first.text();
    const sameOrigin = await worker.fetch(requestWith('192.0.2.2', 'https://app.example.test'), perOriginEnv, {});
    assert.equal(sameOrigin.status, 429);
    assert.equal((await sameOrigin.json()).error.bucket, 'origin');

    const globalEnv = makeEnv({ CONFIG_YAML: CONFIG.replace('global_per_minute: 100', 'global_per_minute: 1') });
    const firstGlobal = await worker.fetch(requestWith('192.0.2.3', 'https://one.example.test'), globalEnv, {});
    assert.equal(firstGlobal.status, 200); await firstGlobal.text();
    const secondGlobal = await worker.fetch(requestWith('192.0.2.4', 'https://two.example.test'), globalEnv, {});
    assert.equal(secondGlobal.status, 429);
    assert.equal((await secondGlobal.json()).error.bucket, 'global');
  } finally { globalThis.fetch = originalFetch; }
});

test('API key protects proxy routes and private metrics', async () => {
  const env = makeEnv({ API_KEY: 'test-secret' });
  const denied = await worker.fetch(makeRequest('/api/proxy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://api.example.net/x' })
  }), env, {});
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error.code, 'UNAUTHORIZED');

  const metrics = await worker.fetch(makeRequest('/api/metrics', { headers: { 'X-API-Key': 'test-secret' } }), env, {});
  assert.equal(metrics.status, 200);
  assert.equal((await metrics.json()).ok, true);
});

test('CORS credentials reflect a specific allowed origin and reject wildcard configuration', async () => {
  const credentialsConfig = CONFIG.replace('    - https://app.example.test', '    - https://app.example.test').replace('credentials: false', 'credentials: true');
  const env = makeEnv({ CONFIG_YAML: credentialsConfig });
  const response = await worker.fetch(makeRequest('/health', { headers: { Origin: 'https://app.example.test' } }), env, {});
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://app.example.test');
  assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
  assert.match(response.headers.get('vary'), /Origin/);

  const invalidEnv = makeEnv({ CONFIG_YAML: credentialsConfig.replace('    - https://app.example.test', "    - '*'") });
  const invalid = await worker.fetch(makeRequest('/health'), invalidEnv, {});
  assert.equal(invalid.status, 500);
  assert.equal((await invalid.json()).error.code, 'CONFIG_INVALID');
});

test('request body and response size limits return clear errors', async () => {
  const smallConfig = CONFIG.replace('max_request_bytes: 1048576', 'max_request_bytes: 1024').replace('max_response_bytes: 1048576', 'max_response_bytes: 1024');
  const env = makeEnv({ CONFIG_YAML: smallConfig });
  const tooLargeRequest = await worker.fetch(makeRequest('/api/proxy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://api.example.net/x', body: 'x'.repeat(1500) })
  }), env, {});
  assert.equal(tooLargeRequest.status, 413);
  assert.equal((await tooLargeRequest.json()).error.code, 'REQUEST_TOO_LARGE');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array(1500), { status: 200 });
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/large' })
    }), env, {});
    await assert.rejects(() => response.arrayBuffer(), /response size limit exceeded/i);
  } finally { globalThis.fetch = originalFetch; }
});

test('upstream timeout produces HTTP 504 and Retry-After is preserved from the destination', async () => {
  const timeoutEnv = makeEnv({ CONFIG_YAML: CONFIG.replace('timeout_ms: 15000', 'timeout_ms: 100') });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/slow' })
    }), timeoutEnv, {});
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error.code, 'UPSTREAM_TIMEOUT');
  } finally { globalThis.fetch = originalFetch; }

  const retryEnv = makeEnv();
  globalThis.fetch = async () => new Response('slow down', { status: 429, headers: { 'Retry-After': '37' } });
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/limited' })
    }), retryEnv, {});
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '37');
    await response.text();
  } finally { globalThis.fetch = originalFetch; }
});

test('redirect limit and cross-origin credential stripping are enforced', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  const observed = [];
  globalThis.fetch = async (url, init) => {
    observed.push({ url: String(url), headers: init.headers });
    if (String(url).endsWith('/start')) return new Response(null, { status: 302, headers: { Location: 'https://api.example.net/second' } });
    if (String(url).endsWith('/second')) return new Response(null, { status: 302, headers: { Location: 'https://api.example.net/third' } });
    return new Response('final');
  };
  try {
    const followed = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/start', redirect: 'follow' })
    }), env, {});
    assert.equal(followed.status, 200);
    await followed.text();
    assert.equal(observed.length, 3);
  } finally { globalThis.fetch = originalFetch; }

  const crossEnv = makeEnv({ CONFIG_YAML: CONFIG.replace('  - api.example.net', '  - api.example.net\n  - other.example.net') });
  const crossObserved = [];
  globalThis.fetch = async (url, init) => {
    crossObserved.push({ url: String(url), headers: init.headers });
    if (String(url).endsWith('/start')) return new Response(null, { status: 302, headers: { Location: 'https://other.example.net/final' } });
    return new Response('ok');
  };
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/start', redirect: 'follow', headers: { Authorization: 'Bearer secret', 'X-Upstream-API-Key': 'private' } })
    }), crossEnv, {});
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(crossObserved[1].headers.get('authorization'), null);
    assert.equal(crossObserved[1].headers.get('x-api-key'), null);
  } finally { globalThis.fetch = originalFetch; }
});

test('cache stores eligible GET responses, reports HIT and refreshes request ID', async () => {
  const originalFetch = globalThis.fetch;
  const previousCaches = globalThis.caches;
  const values = new Map();
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: { default: {
      async match(key) { const response = values.get(key.url); return response ? response.clone() : undefined; },
      async put(key, response) {
        const bytes = await response.arrayBuffer();
        values.set(key.url, new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers }));
      }
    } }
  });
  let upstreamCalls = 0;
  globalThis.fetch = async () => { upstreamCalls++; return new Response('cached-result', { headers: { 'cache-control': 'public, max-age=60' } }); };
  try {
    const env = makeEnv();
    const request = () => makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: 'https://app.example.test' },
      body: JSON.stringify({ url: 'https://api.example.net/cacheable', cacheTtl: 30 })
    });
    const first = await worker.fetch(request(), env, {});
    assert.equal(first.headers.get('x-proxy-cache'), 'MISS');
    const firstId = first.headers.get('x-request-id');
    assert.equal(await first.text(), 'cached-result');
    const second = await worker.fetch(request(), env, {});
    assert.equal(second.headers.get('x-proxy-cache'), 'HIT');
    assert.notEqual(second.headers.get('x-request-id'), firstId);
    assert.equal(await second.text(), 'cached-result');
    assert.equal(upstreamCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousCaches === undefined) delete globalThis.caches;
    else Object.defineProperty(globalThis, 'caches', { configurable: true, value: previousCaches });
  }
});

test('custom Service Registry entry supports preprocess, service headers and postprocess', async () => {
  const env = makeEnv({ CONFIG_YAML: CONFIG.replace('  - api.example.net', '  - api.example.net\n  - services.example.net') });
  const originalFetch = globalThis.fetch;
  SERVICE_REGISTRY.testService = {
    baseUrl: 'https://services.example.net',
    methods: ['POST'],
    ops: { submit: true },
    preprocess({ params }) {
      return { url: `/submit?id=${encodeURIComponent(params.id)}`, method: 'POST', headers: { 'X-Service-Mode': 'active' }, body: { item: params.id } };
    },
    async postprocess({ response }) {
      const headers = new Headers(response.headers);
      headers.set('X-Processed-By', 'test-service');
      return new Response(response.body, { status: response.status, headers });
    }
  };
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response('{"accepted":true}', { headers: { 'content-type': 'application/json' } });
  };
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer service-client' },
      body: JSON.stringify({ service: 'testService', op: 'submit', params: { id: '42' }, headers: { Authorization: 'Bearer upstream-client' } })
    }), env, {});
    assert.equal(response.status, 200);
    assert.equal(captured.url, 'https://services.example.net/submit?id=42');
    assert.equal(captured.init.method, 'POST');
    assert.equal(captured.init.headers.get('x-service-mode'), 'active');
    assert.equal(captured.init.headers.get('authorization'), 'Bearer upstream-client');
    assert.equal(response.headers.get('x-processed-by'), 'test-service');
    assert.equal((await response.json()).accepted, true);
  } finally {
    delete SERVICE_REGISTRY.testService;
    globalThis.fetch = originalFetch;
  }
});

test('SDK automatically proxies strings and Request objects, supports sessions and restores originals', async () => {
  const sdkResponse = await worker.fetch(makeRequest('/sdk.js'), makeEnv(), {});
  assert.equal(sdkResponse.status, 200);
  const source = await sdkResponse.text();
  const calls = [];
  const originalFetch = async (request) => { calls.push(request); return new Response('sdk-ok'); };
  class FakeXHR {
    constructor() { this.headers = {}; this.openArgs = null; }
    open(...args) { this.openArgs = args; }
    setRequestHeader(name, value) { this.headers[name] = value; }
  }
  const fakeWindow = { fetch: originalFetch };
  const context = {
    window: fakeWindow,
    location: { href: 'https://app.example.test/page' },
    XMLHttpRequest: FakeXHR,
    Request, Headers, URL, ReadableStream, Response
  };
  vm.runInNewContext(source, context);
  assert.equal(typeof fakeWindow.MUNITOS_CORS.install, 'function');
  assert.equal(typeof fakeWindow.MUNITOS_CORS.restore, 'function');

  await fakeWindow.fetch('https://api.example.net/a');
  assert.equal(new URL(calls[0].url).pathname.startsWith('/cors/'), true);

  const request = new Request('https://api.example.net/b', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'request-body' });
  await fakeWindow.fetch(request);
  assert.equal(new URL(calls[1].url).pathname.startsWith('/cors/'), true);
  assert.equal(calls[1].method, 'POST');
  assert.equal(await calls[1].text(), 'request-body');

  fakeWindow.MUNITOS_CORS.setSession('a'.repeat(64));
  await fakeWindow.fetch('https://api.example.net/c');
  assert.equal(calls[2].headers.get('x-proxy-session'), 'a'.repeat(64));
  assert.equal(new URL(calls[2].url).pathname.startsWith('/session/'), true);

  const xhr = new FakeXHR();
  xhr.open('GET', 'https://api.example.net/xhr');
  assert.equal(new URL(xhr.openArgs[1]).pathname.startsWith('/session/'), true);
  assert.equal(xhr.headers['X-Proxy-Session'], 'a'.repeat(64));

  fakeWindow.MUNITOS_CORS.restore();
  assert.equal(fakeWindow.fetch, originalFetch);
  const xhrAfterRestore = new FakeXHR();
  xhrAfterRestore.open('GET', 'https://api.example.net/not-proxied');
  assert.equal(xhrAfterRestore.openArgs[1], 'https://api.example.net/not-proxied');
});

test('service paths forward allowed request headers and reject invalid service operations', async () => {
  const env = makeEnv({ CONFIG_YAML: CONFIG.replace('  - api.example.net', '  - api.example.net\n  - jsonplaceholder.typicode.com') });
  const originalFetch = globalThis.fetch;
  let forwarded;
  globalThis.fetch = async (_url, init) => { forwarded = init.headers; return new Response('ok'); };
  try {
    const response = await worker.fetch(makeRequest('/s/jsonplaceholder/getPost?id=9', {
      headers: { Authorization: 'Bearer svc', Accept: 'application/json' }
    }), env, {});
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(forwarded.get('authorization'), 'Bearer svc');
    assert.equal(forwarded.get('accept'), 'application/json');

    const missing = await worker.fetch(makeRequest('/s/jsonplaceholder/noSuchOperation'), env, {});
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'UNKNOWN_SERVICE_OPERATION');
  } finally { globalThis.fetch = originalFetch; }
});

test('health lists endpoint entry points and service names', async () => {
  const response = await worker.fetch(makeRequest('/'), makeEnv(), {});
  const payload = await response.json();
  assert.equal(payload.name, 'MUNITOS CORS Gateway');
  assert.equal(payload.endpoints.envelope, 'POST /api/proxy');
  assert.equal(payload.endpoints.sdk, '/sdk.js');
  assert.ok(payload.services.includes('jsonplaceholder'));
});


test('per-session limiter keys by session token rather than client IP', async () => {
  const config = CONFIG.replace('session_per_minute: 10', 'session_per_minute: 1').replace('origin_per_minute: 20', 'origin_per_minute: 100');
  const env = makeEnv({ CONFIG_YAML: config });
  const create = await worker.fetch(makeRequest('/api/session', {
    method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.111' }
  }), env, {});
  assert.equal(create.status, 201);
  const { sessionId } = await create.json();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('ok');
  try {
    const request = (ip) => makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify({ url: 'https://api.example.net/session-limit', mode: 'session', sessionId })
    });
    const first = await worker.fetch(request('192.0.2.112'), env, {});
    assert.equal(first.status, 200); await first.text();
    const second = await worker.fetch(request('192.0.2.113'), env, {});
    assert.equal(second.status, 429);
    const error = await second.json();
    assert.equal(error.error.bucket, 'session');
    assert.ok(error.error.retryAfter >= 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('redirect maximum is enforced and blocked destinations cannot be reached through redirects', async () => {
  const env = makeEnv({ CONFIG_YAML: CONFIG.replace('max_redirects: 3', 'max_redirects: 1') });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).endsWith('/start')
    ? new Response(null, { status: 302, headers: { Location: 'https://api.example.net/second' } })
    : new Response(null, { status: 302, headers: { Location: 'https://api.example.net/third' } });
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/start', redirect: 'follow' })
    }), env, {});
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'TOO_MANY_REDIRECTS');
  } finally { globalThis.fetch = originalFetch; }

  const allowlisted = makeEnv();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/admin' } });
  };
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/start', redirect: 'follow' })
    }), allowlisted, {});
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'PRIVATE_TARGET_BLOCKED');
    assert.equal(calls, 1, 'redirect destination must be rejected before the next fetch');
  } finally { globalThis.fetch = originalFetch; }
});

test('target blocklist takes precedence over allowlist and blocks private address ranges', () => {
  const config = getConfig({ CONFIG_YAML: CONFIG });
  assert.throws(() => validateTarget('https://api.example.net/x', { ...config, blocklist: ['api.example.net'] }), /blocklisted/);
  const privateTargets = [
    'http://10.1.2.3/', 'http://172.20.1.5/', 'http://192.168.1.1/',
    'http://169.254.169.254/', 'http://[::1]/', 'http://[fc00::1]/',
    'http://metadata.google.internal/'
  ];
  for (const target of privateTargets) {
    assert.throws(() => validateTarget(target, { ...config, allowlist: ['*'] }), /blocked|private|local|metadata/i, target);
  }
});

test('HEAD, PUT, PATCH and DELETE are passed through with the requested method', async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  const methods = [];
  globalThis.fetch = async (_url, init) => {
    methods.push(init.method);
    return new Response(init.method === 'HEAD' ? null : init.method, { status: 200 });
  };
  try {
    for (const method of ['HEAD', 'PUT', 'PATCH', 'DELETE']) {
      const response = await worker.fetch(makeRequest('/api/proxy', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://api.example.net/methods', method, body: method === 'HEAD' ? undefined : 'payload' })
      }), env, {});
      assert.equal(response.status, 200);
      await response.text();
    }
    assert.deepEqual(methods, ['HEAD', 'PUT', 'PATCH', 'DELETE']);
  } finally { globalThis.fetch = originalFetch; }
});

test('declared Content-Length over the response limit is rejected before streaming', async () => {
  const env = makeEnv({ CONFIG_YAML: CONFIG.replace('max_response_bytes: 1048576', 'max_response_bytes: 1024') });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('too large', { headers: { 'Content-Length': '4096' } });
  try {
    const response = await worker.fetch(makeRequest('/api/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.net/large-content-length' })
    }), env, {});
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'RESPONSE_TOO_LARGE');
  } finally { globalThis.fetch = originalFetch; }
});

test('invalid YAML config fails visibly instead of silently falling back to defaults', async () => {
  const env = makeEnv({ CONFIG_YAML: 'log: false\ncors:\n  credentials: true\n    - malformed' });
  const response = await worker.fetch(makeRequest('/health'), env, {});
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error.code, 'CONFIG_INVALID');
});

test('WebSocket endpoint rejects non-WebSocket requests with a clear 426 response', async () => {
  const response = await worker.fetch(makeRequest('/ws/batch'), makeEnv(), {});
  assert.equal(response.status, 426);
  assert.equal((await response.json()).error.code, 'WEBSOCKET_REQUIRED');
});


test('structured logs redact secrets and do not expose raw stack traces', async () => {
  const env = makeEnv({ CONFIG_YAML: CONFIG.replace('log: false', 'log: true') });
  const originalLog = console.log;
  const lines = [];
  console.log = (line) => lines.push(String(line));
  try {
    const response = await worker.fetch(makeRequest('/health', { headers: {
      Authorization: 'Bearer authorization-secret',
      Cookie: 'sid=cookie-secret',
      'X-API-Key': 'proxy-key-secret',
      'X-Upstream-Api-Key': 'upstream-key-secret',
      'X-Custom-Token': 'custom-token-secret'
    } }), env, {});
    assert.equal(response.status, 200);
    await response.text();
    const output = lines.join('\n');
    assert.match(output, /\[REDACTED\]/);
    for (const secret of ['authorization-secret', 'cookie-secret', 'proxy-key-secret', 'upstream-key-secret', 'custom-token-secret']) {
      assert.equal(output.includes(secret), false, `log leaked ${secret}`);
    }
  } finally { console.log = originalLog; }
});
