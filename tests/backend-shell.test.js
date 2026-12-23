import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { readGatewayConfig, readMonitorConfig } from '../backend-shell/config.js';
import { createGatewayHandler } from '../backend-shell/gateway.js';
import { createMonitor, createMonitorHandler } from '../backend-shell/monitor.js';

const token = 'a'.repeat(64);
const exchangeKey = 'b'.repeat(64);
const credentials = { authorization: `Bearer ${token}`, 'x-agent-desk-exchange-key': exchangeKey };
const healthPath = '/api/tasks/health';
const ip = '192.0.2.10';
const otherIp = '192.0.2.11';
const adminToken = 'monitor-secret42';
const adminHeaders = { 'x-admin-token': adminToken };

class TestResponse extends EventEmitter {
  writeHead(status, headers) {
    this.headersSent = true;
    this.statusCode = status;
    this.headers = headers;
  }

  end(body) {
    this.body = body;
  }

  json() {
    return JSON.parse(this.body);
  }
}

async function call(handler, {
  path = '/api/tasks', method = 'GET', headers = {}, chunks = [], remoteAddress = ip, headersDistinct,
} = {}) {
  const request = Object.assign(Readable.from(chunks.map((chunk) => Buffer.from(chunk))), {
    url: path, method, headers, headersDistinct, socket: { remoteAddress },
  });
  const response = new TestResponse();
  await handler(request, response);
  return response;
}

function upstreamReply(status = 200, headers = { 'content-type': 'application/json' }) {
  return { status, headers, body: Buffer.from('{"ok":true}') };
}

function gatewayFixture({ request = async () => upstreamReply(), ...options } = {}) {
  const forwarded = [];
  const logs = [];
  const handler = createGatewayHandler({
    logger: (line) => logs.push(line),
    request(target, params) {
      forwarded.push({ target, ...params });
      return request(target, params);
    },
    ...options,
  });
  return { call: (input) => call(handler, input), forwarded, logs };
}

test('shell config uses loopback defaults and accepts argv, not shell command strings', () => {
  const gateway = readGatewayConfig({});
  const monitor = readMonitorConfig({});
  assert.deepEqual([gateway.host, gateway.port, gateway.upstream], ['127.0.0.1', 4181, 'http://127.0.0.1:4180']);
  assert.deepEqual([gateway.maxBodyBytes, gateway.upstreamTimeoutMs, gateway.ipRateLimit, gateway.tokenRateLimit],
    [256 * 1024, 10_000, 120, 240]);
  assert.deepEqual([monitor.host, monitor.port, monitor.probeIntervalMs, monitor.probeTimeoutMs],
    ['127.0.0.1', 4182, 15_000, 3_000]);
  assert.equal(monitor.restartCommand, undefined);
  const argv = ['docker', 'compose', 'restart', 'shared-backend'];
  assert.deepEqual(readMonitorConfig({ WIFREE_SHELL_RESTART_COMMAND: JSON.stringify(argv) }).restartCommand, argv);
  assert.throws(() => readMonitorConfig({ WIFREE_SHELL_RESTART_COMMAND: 'docker compose restart shared-backend' }),
    /WIFREE_SHELL_RESTART_COMMAND/);
  assert.throws(() => readMonitorConfig({ WIFREE_SHELL_RESTART_COMMAND: '["docker",1]' }), /WIFREE_SHELL_RESTART_COMMAND/);
  assert.throws(() => readGatewayConfig({ WIFREE_SHELL_GATEWAY_PORT: '65536' }), /WIFREE_SHELL_GATEWAY_PORT/);
});

test('gateway forwards anonymous health and sanitizes hop-by-hop and forwarding headers', async () => {
  const gateway = gatewayFixture({
    request: async () => upstreamReply(200, {
      connection: 'x-hop', 'x-hop': 'hidden', 'cache-control': 'public', 'x-frame-options': 'DENY',
    }),
  });
  const path = `${healthPath}?ping=1`;
  const reply = await gateway.call({
    path,
    headers: {
      connection: 'Keep-Alive, X-Hop', 'keep-alive': 'timeout=2', 'transfer-encoding': 'chunked',
      te: 'trailers', trailer: 'X-Trailer', upgrade: 'websocket', 'proxy-authorization': 'secret',
      'proxy-authenticate': 'Basic', 'proxy-connection': 'keep-alive', host: 'client.test', 'x-hop': 'remove',
      forwarded: 'for=spoofed', 'x-forwarded-for': otherIp, 'x-forwarded-proto': 'https', accept: 'application/json',
    },
  });
  assert.equal(reply.statusCode, 200);
  assert.deepEqual(reply.json(), { ok: true });
  assert.deepEqual(reply.headers, {
    'x-frame-options': 'DENY', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  });
  assert.equal(gateway.forwarded.length, 1);
  assert.equal(gateway.forwarded[0].target.origin, 'http://127.0.0.1:4180');
  assert.equal(gateway.forwarded[0].path, path);
  assert.deepEqual(gateway.forwarded[0].headers, {
    accept: 'application/json', 'x-forwarded-for': ip, 'x-forwarded-proto': 'http',
  });
});

test('gateway restricts paths and accepts only methods used by the shared backend', async () => {
  const gateway = gatewayFixture();
  for (const path of ['/', '/api', '/api/../private', '/api/%2e%2e/private', '//foreign.test/api/tasks']) {
    assert.equal((await gateway.call({ path })).statusCode, 404, path);
  }
  for (const method of ['PUT', 'HEAD', 'OPTIONS', 'TRACE']) {
    const response = await gateway.call({ method });
    assert.equal(response.statusCode, 405, method);
    assert.equal(response.headers.allow, 'GET, POST, PATCH, DELETE');
  }
  assert.equal(gateway.forwarded.length, 0);
  assert.equal((await gateway.call({ method: 'PATCH', headers: credentials })).statusCode, 200);
  assert.equal((await gateway.call({ method: 'DELETE', headers: credentials })).statusCode, 200);
});

test('gateway rejects missing, malformed and duplicate credentials before contacting upstream', async () => {
  const gateway = gatewayFixture();
  for (const headers of [
    {}, { authorization: credentials.authorization }, { 'x-agent-desk-exchange-key': exchangeKey },
    { ...credentials, authorization: `bearer ${token}` }, { ...credentials, authorization: `Bearer ${token.toUpperCase()}` },
    { ...credentials, 'x-agent-desk-exchange-key': 'b'.repeat(63) }, { ...credentials, connection: 'authorization' },
  ]) {
    const response = await gateway.call({ headers });
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  const headersDistinct = { authorization: [credentials.authorization, credentials.authorization] };
  assert.equal((await gateway.call({ headers: credentials, headersDistinct })).statusCode, 401);
  assert.equal((await gateway.call({ path: healthPath, method: 'POST' })).statusCode, 401);
  assert.equal(gateway.forwarded.length, 0);
});

test('gateway checks the configured exchange key without changing valid requests or business responses', async () => {
  const gateway = gatewayFixture({ exchangeKey, request: async () => upstreamReply(409) });
  const wrongKey = { ...credentials, 'x-agent-desk-exchange-key': 'c'.repeat(64) };
  assert.equal((await gateway.call({ headers: wrongKey })).statusCode, 401);
  assert.equal(gateway.forwarded.length, 0);

  const path = '/api/tasks?keyword=%E4%B8%AD+%26';
  const body = '{ "title": "示例" }';
  const response = await gateway.call({
    method: 'POST', path, headers: { ...credentials, 'content-type': 'application/json', 'lock-token': 'lock' }, chunks: [body],
  });
  assert.equal(response.statusCode, 409);
  assert.equal(gateway.forwarded[0].method, 'POST');
  assert.equal(gateway.forwarded[0].path, path);
  assert.equal(gateway.forwarded[0].body.toString(), body);
  assert.equal(gateway.forwarded[0].headers['content-length'], String(Buffer.byteLength(body)));
  assert.equal(gateway.forwarded[0].headers.authorization, credentials.authorization);
  assert.equal(gateway.forwarded[0].headers['x-agent-desk-exchange-key'], exchangeKey);
  assert.equal(gateway.forwarded[0].headers['lock-token'], 'lock');
});

test('gateway limits the socket IP independently of spoofed X-Forwarded-For values', async () => {
  let time = 0;
  const gateway = gatewayFixture({ now: () => time, ipRateLimit: 1 });
  assert.equal((await gateway.call({ path: healthPath, headers: { 'x-forwarded-for': '198.51.100.10' } })).statusCode, 200);
  const response = await gateway.call({ path: healthPath, headers: { 'x-forwarded-for': '198.51.100.11' } });
  assert.equal(response.statusCode, 429);
  assert.equal(response.headers['retry-after'], '60');
  assert.equal((await gateway.call({ path: healthPath, remoteAddress: otherIp })).statusCode, 200);
  time = 59_500;
  assert.equal((await gateway.call({ path: healthPath })).headers['retry-after'], '1');
  time = 60_000;
  assert.equal((await gateway.call({ path: healthPath })).statusCode, 200);
  assert.equal(gateway.forwarded.length, 3);
});

test('gateway limits repeated use of a Bearer token across different IPs', async () => {
  const gateway = gatewayFixture({ tokenRateLimit: 1, now: () => 0 });
  assert.equal((await gateway.call({ headers: credentials })).statusCode, 200);
  const limited = await gateway.call({ headers: credentials, remoteAddress: otherIp });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '60');
  const otherToken = { ...credentials, authorization: `Bearer ${'c'.repeat(64)}` };
  assert.equal((await gateway.call({ headers: otherToken, remoteAddress: otherIp })).statusCode, 200);
  assert.equal(gateway.forwarded.length, 2);
});

test('gateway rejects oversized declared and chunked bodies before forwarding', async () => {
  const gateway = gatewayFixture({ maxBodyBytes: 4 });
  const declared = await gateway.call({ method: 'POST', headers: { ...credentials, 'content-length': '5' } });
  assert.equal(declared.statusCode, 413);
  assert.equal(declared.headers.connection, 'close');
  const headers = { ...credentials, 'transfer-encoding': 'chunked' };
  assert.equal((await gateway.call({ method: 'POST', headers, chunks: ['123', '45'] })).statusCode, 413);
  assert.equal(gateway.forwarded.length, 0);
  assert.equal((await gateway.call({ method: 'POST', headers, chunks: ['12', '34'] })).statusCode, 200);
  assert.equal(gateway.forwarded[0].body.toString(), '1234');
  assert.equal(gateway.forwarded[0].headers['content-length'], '4');
  assert.equal(gateway.forwarded[0].headers['transfer-encoding'], undefined);
});

test('gateway returns 504 for upstream timeouts and 502 for connection failures', async () => {
  const stalled = gatewayFixture({ upstreamTimeoutMs: 10, request: () => new Promise(() => {}) });
  assert.equal((await stalled.call({ path: healthPath })).statusCode, 504);
  assert.equal(stalled.forwarded[0].signal.aborted, true);

  const offline = gatewayFixture({
    request: async () => { throw Object.assign(new Error('upstream details'), { code: 'ECONNREFUSED' }); },
  });
  const response = await offline.call({ path: healthPath });
  assert.equal(response.statusCode, 502);
  assert.ok(!response.body.includes('upstream details'));
  assert.ok(!offline.logs.join('').includes('upstream details'));
});

test('gateway audit logs hash tokens and omit queries, credentials and payloads', async () => {
  let time = 0;
  const gateway = gatewayFixture({ now: () => time, request: async () => {
    time += 7;
    return { status: 202, headers: {}, body: Buffer.from('private-response') };
  } });
  await gateway.call({ method: 'POST', path: '/api/tasks?secret=private-query', headers: credentials, chunks: ['private-request'] });
  await gateway.call({ path: `/api/tasks/${token}/${exchangeKey}`, headers: credentials });
  await gateway.call({ path: healthPath });
  const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 12);
  assert.deepEqual(JSON.parse(gateway.logs[0]), {
    time: new Date(0).toISOString(), method: 'POST', path: '/api/tasks', status: 202, durationMs: 7, ip, tokenHash,
  });
  assert.equal(JSON.parse(gateway.logs[1]).path, '/api/tasks/[redacted]/[redacted]');
  assert.equal(JSON.parse(gateway.logs[2]).tokenHash, null);
  for (const secret of [token, exchangeKey, 'private-query', 'private-request', 'private-response', 'Authorization', 'exchange-key']) {
    assert.ok(!gateway.logs.join('\n').includes(secret));
  }
});

test('gateway bans consecutive authentication failures within a rolling window, then expires the ban', async () => {
  let time = 0;
  const gateway = gatewayFixture({ now: () => time, authFailureThreshold: 3, authFailureWindowMs: 1000, authBanMs: 2000 });
  for (const instant of [0, 700, 1100]) {
    time = instant;
    assert.equal((await gateway.call()).statusCode, 401);
  }
  assert.equal((await gateway.call({ path: healthPath })).statusCode, 200);
  time = 1300;
  assert.equal((await gateway.call()).statusCode, 403);
  assert.equal((await gateway.call({ headers: credentials })).statusCode, 403);
  assert.equal((await gateway.call({ path: healthPath })).statusCode, 403);
  assert.equal((await gateway.call({ headers: credentials, remoteAddress: otherIp })).statusCode, 200);
  assert.equal(gateway.forwarded.length, 2);
  time = 3300;
  assert.equal((await gateway.call({ headers: credentials })).statusCode, 200);
  assert.equal((await gateway.call()).statusCode, 401);
});

test('gateway counts upstream 401 responses and clears the failure streak on successful auth', async () => {
  let status = 401;
  const gateway = gatewayFixture({ authFailureThreshold: 2, request: async () => upstreamReply(status) });
  assert.equal((await gateway.call({ headers: credentials })).statusCode, 401);
  status = 200;
  assert.equal((await gateway.call({ headers: credentials })).statusCode, 200);
  status = 401;
  assert.equal((await gateway.call({ headers: credentials })).statusCode, 401);
  status = 404;
  assert.equal((await gateway.call({ path: '/api/nonexistent', headers: credentials })).statusCode, 404);
  status = 401;
  assert.equal((await gateway.call({ headers: credentials })).statusCode, 403);
});

test('gateway does not ban on upstream 401 when the exchange key already verified locally', async () => {
  // 正常客户端轮询旧条目拿到资源级 401，不该累积成 IP 封禁连带正常流量。
  const gateway = gatewayFixture({
    exchangeKey, authFailureThreshold: 2, request: async () => upstreamReply(401),
  });
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await gateway.call({ headers: credentials })).statusCode, 401);
  }
  assert.equal(gateway.forwarded.length, 5);
});

test('monitor exposes status and independent liveness across down and up transitions', async () => {
  let time = 0;
  const logs = [];
  const results = [503, null, 204];
  const monitor = createMonitor({
    now: () => time, logger: (line) => logs.push(JSON.parse(line)), restartThreshold: 2,
    fetch: async (url, options) => {
      assert.equal(String(url), 'http://127.0.0.1:4180/api/tasks/health');
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'manual');
      time += 12;
      const status = results.shift();
      if (status === null) throw new Error('health probe failed');
      return new Response(null, { status });
    },
  });
  const handler = createMonitorHandler(monitor);
  assert.equal((await call(handler, { path: '/status' })).json().status, 'unknown');
  await monitor.probe();
  assert.deepEqual((await call(handler, { path: '/healthz' })).json(), { ok: true });
  assert.equal((await call(handler, { path: '/healthz' })).statusCode, 200);
  await monitor.probe();
  const down = (await call(handler, { path: '/status' })).json();
  assert.equal(down.status, 'down');
  assert.equal(down.lastProbeError, 'unreachable');
  assert.equal(down.consecutiveFailures, 2);
  assert.equal(down.lastLatencyMs, 12);
  assert.equal(down.lastFailureAt, new Date(24).toISOString());
  assert.equal(down.restartCount, 0);
  assert.deepEqual(down.pools, { total: null, note: 'pool metrics pending' });

  await monitor.probe();
  const up = (await call(handler, { path: '/status' })).json();
  assert.equal(up.status, 'up');
  assert.equal(up.lastHttpStatus, 204);
  assert.equal(up.lastSuccessAt, new Date(36).toISOString());
  assert.equal(up.lastFailureAt, down.lastFailureAt);
  assert.equal(up.consecutiveFailures, 0);
  assert.deepEqual(up.probes, { total: 3, successes: 1, failures: 2 });
  assert.deepEqual(logs.map(({ event }) => event), ['probe_status', 'restart_skipped', 'probe_status']);
  assert.deepEqual(logs.filter(({ event }) => event === 'probe_status').map(({ status }) => status), ['down', 'up']);
});

test('monitor serves a self-contained dashboard and applies security headers on all routes', async () => {
  const handler = createMonitorHandler(createMonitor());
  const expectedHeaders = {
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
    'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  };
  for (const [path, method, status] of [
    ['/', 'GET', 200], ['/status', 'GET', 200], ['/healthz', 'GET', 200],
    ['/actions/restart', 'POST', 403], ['/actions/restart', 'GET', 405], ['/missing', 'GET', 404],
  ]) {
    const response = await call(handler, { path, method });
    assert.equal(response.statusCode, status);
    for (const [name, value] of Object.entries(expectedHeaders)) assert.equal(response.headers[name], value, path);
    if (status === 405) assert.equal(response.headers.allow, 'POST');
  }

  const page = await call(handler, { path: '/' });
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  const html = page.body.toString();
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /type="password"/);
  assert.match(html, /WIFREE_SHELL_ADMIN_TOKEN/);
  assert.match(html, /待接入分池统计/);
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc\s*=|<link\b/i);
  const [, script] = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.match(script, /fetch\('\/status'/);
  assert.match(script, /setInterval\(refreshStatus, 5000\)/);
  assert.match(script, /sessionStorage\.setItem/);
  assert.match(script, /\.textContent\s*=/);
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|localStorage/);
});

test('monitor status adds uptime, host and port, controls, events and restart summary', async () => {
  let time = 10;
  const monitor = createMonitor({ upstream: 'https://[::1]', now: () => time });
  const handler = createMonitorHandler(monitor);
  time = 510;
  const status = (await call(handler, { path: '/status' })).json();
  assert.equal(status.uptimeMs, 500);
  assert.equal(status.upstream, '[::1]:443');
  assert.equal(status.autoRestartPaused, false);
  assert.equal(status.adminActionsEnabled, false);
  assert.deepEqual(status.events, []);
  assert.deepEqual(status.restart, {
    configured: false, cooldownRemainingMs: 0, windowCount: 0, windowLimit: 3, circuitOpen: false,
  });
});

test('monitor actions require a configured token of at least 16 characters and a single matching header', async () => {
  for (const value of [undefined, adminToken.slice(1)]) {
    const monitor = createMonitor(readMonitorConfig({ WIFREE_SHELL_ADMIN_TOKEN: value }));
    const handler = createMonitorHandler(monitor);
    assert.equal((await call(handler, { path: '/status' })).json().adminActionsEnabled, false);
    for (const action of ['restart', 'pause', 'resume']) {
      const response = await call(handler, { path: `/actions/${action}`, method: 'POST', headers: adminHeaders });
      assert.equal(response.statusCode, 403);
    }
  }

  const monitor = createMonitor(readMonitorConfig({ WIFREE_SHELL_ADMIN_TOKEN: adminToken }));
  const handler = createMonitorHandler(monitor);
  assert.equal((await call(handler, { path: '/status' })).json().adminActionsEnabled, true);
  const request = { path: '/actions/restart', method: 'POST' };
  for (const input of [
    {}, { headers: { 'x-admin-token': adminToken.slice(1) } }, { headers: { 'x-admin-token': 'x'.repeat(16) } },
    { path: `${request.path}?x-admin-token=${adminToken}` },
    { headers: adminHeaders, headersDistinct: { 'x-admin-token': [adminToken, adminToken] } },
  ]) {
    const response = await call(handler, { ...request, ...input });
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers['x-frame-options'], 'DENY');
    assert.ok(!response.body.includes(adminToken));
  }
  const missingCommand = await call(handler, { ...request, headers: adminHeaders });
  assert.equal(missingCommand.statusCode, 409);
  assert.equal(missingCommand.json().reason, 'not_configured');
});

test('monitor manual restart uses the injected executor and shares concurrency and cooldown, even when the circuit is open', async () => {
  let time = 0;
  const logs = [];
  const attempts = [];
  const restartCommand = ['fake-restart', 'private-restart-argument'];
  const { promise: manualCompletion, reject: failManual } = Promise.withResolvers();
  const monitor = createMonitor({
    adminToken, restartCommand, restartThreshold: 1, restartCooldownMs: 50, restartLimit: 1,
    now: () => time, logger: (line) => logs.push(line), fetch: async () => new Response(null, { status: 503 }),
    restart(command, options) {
      attempts.push({ command, options });
      return attempts.length === 1 ? Promise.resolve() : manualCompletion;
    },
  });
  const handler = createMonitorHandler(monitor);
  const manualRestart = () => call(handler, { path: '/actions/restart', method: 'POST', headers: adminHeaders });
  const getStatus = async () => (await call(handler, { path: '/status' })).json();

  await monitor.probe();
  assert.equal((await getStatus()).restart.circuitOpen, true);
  time = 49;
  assert.equal((await getStatus()).restart.cooldownRemainingMs, 1);
  const coolingDown = await manualRestart();
  assert.equal(coolingDown.statusCode, 409);
  assert.equal(coolingDown.json().reason, 'cooldown');

  await call(handler, { path: '/actions/pause', method: 'POST', headers: adminHeaders });
  time = 50;
  assert.equal((await manualRestart()).statusCode, 202);
  assert.deepEqual(attempts, Array.from({ length: 2 }, () => ({ command: restartCommand, options: { timeoutMs: 30_000 } })));
  const running = await getStatus();
  assert.equal(running.restartInProgress, true);
  assert.deepEqual(running.restart, {
    configured: true, cooldownRemainingMs: 50, windowCount: 2, windowLimit: 1, circuitOpen: true,
  });

  time = 100;
  const overlapping = await manualRestart();
  assert.equal(overlapping.statusCode, 409);
  assert.equal(overlapping.json().reason, 'in_progress');
  assert.equal(attempts.length, 2);
  failManual(new Error('private-command-output'));
  await assert.rejects(manualCompletion);

  const finished = await getStatus();
  assert.equal(finished.restartInProgress, false);
  assert.equal(finished.events.filter(({ type }) => type === 'circuit_open').length, 1);
  assert.deepEqual(finished.events.filter(({ details }) => details.manual === true), [
    { time: new Date(50).toISOString(), type: 'restart_started', details: { attempt: 2, manual: true } },
    { time: new Date(100).toISOString(), type: 'restart_failed', details: { attempt: 2, manual: true } },
  ]);
  for (const secret of [adminToken, 'private-restart-argument', 'private-command-output']) {
    assert.ok(!JSON.stringify(finished).includes(secret));
    assert.ok(!logs.join('').includes(secret));
  }
});

test('monitor keeps probing while auto-restart is paused and can restart on a failed probe after resuming', async () => {
  let attempts = 0;
  const monitor = createMonitor({
    adminToken, restartThreshold: 2, restartCommand: ['fake-restart'], logger: () => {},
    fetch: async () => new Response(null, { status: 503 }), restart: async () => { attempts += 1; },
  });
  const handler = createMonitorHandler(monitor);
  const action = (name) => call(handler, { path: `/actions/${name}`, method: 'POST', headers: adminHeaders });
  assert.deepEqual((await action('pause')).json(), { ok: true, autoRestartPaused: true });
  await action('pause');
  for (let check = 0; check < 3; check += 1) await monitor.probe();

  const paused = (await call(handler, { path: '/status' })).json();
  assert.equal(paused.autoRestartPaused, true);
  assert.equal(paused.status, 'down');
  assert.equal(paused.consecutiveFailures, 3);
  assert.equal(attempts, 0);
  assert.deepEqual((await action('resume')).json(), { ok: true, autoRestartPaused: false });
  assert.equal(attempts, 0);
  await monitor.probe();

  const resumed = (await call(handler, { path: '/status' })).json();
  assert.equal(resumed.autoRestartPaused, false);
  assert.equal(attempts, 1);
  assert.deepEqual(resumed.events.map(({ type }) => type), [
    'auto_restart_paused', 'probe_status', 'auto_restart_resumed', 'restart_started', 'restart_succeeded',
  ]);
});

test('monitor retains only the most recent 100 in-memory events', async () => {
  let time = 0;
  const monitor = createMonitor({
    now: () => time, logger: () => {}, fetch: async () => new Response(null, { status: time % 2 ? 503 : 200 }),
  });
  for (let check = 1; check <= 105; check += 1) {
    time = check;
    await monitor.probe();
  }
  const { events } = (await call(createMonitorHandler(monitor), { path: '/status' })).json();
  assert.equal(events.length, 100);
  assert.deepEqual(events[0], {
    time: new Date(6).toISOString(), type: 'probe_status',
    details: { status: 'up', previousStatus: 'down', latencyMs: 0, reason: null },
  });
  assert.equal(events.at(-1).time, new Date(105).toISOString());
});

test('monitor does not overlap probes and records a timeout for a stalled fetch', async () => {
  let signal;
  const monitor = createMonitor({
    probeTimeoutMs: 10, logger: () => {},
    fetch: (_url, options) => {
      signal = options.signal;
      return new Promise(() => {});
    },
  });
  const pending = monitor.probe();
  assert.equal(monitor.probe(), pending);
  await pending;
  const status = await monitor.getStatus();
  assert.equal(status.status, 'down');
  assert.equal(status.lastProbeError, 'timeout');
  assert.equal(status.probes.total, 1);
  assert.equal(signal.aborted, true);
});

test('monitor enforces restart threshold, cooldown, rolling circuit limit and recovery reset', async () => {
  let time = 0;
  let healthy = false;
  const logs = [];
  const attempts = [];
  const restartCommand = ['fake-restart', 'shared backend; literal argument'];
  const monitor = createMonitor({
    restartCommand, restartThreshold: 2, restartCooldownMs: 50, restartWindowMs: 200, restartLimit: 3,
    now: () => time, logger: (line) => logs.push(line),
    fetch: async () => new Response(null, { status: healthy ? 200 : 503 }),
    restart: async (command, options) => {
      attempts.push({ time, command, options });
      if (attempts.length === 2) throw new Error('private restart output');
    },
  });
  async function probeAt(instant) {
    time = instant;
    await monitor.probe();
    return monitor.getStatus();
  }
  assert.equal((await probeAt(0)).restartCount, 0);
  assert.equal((await probeAt(20)).restartCount, 1);
  assert.equal((await probeAt(40)).restartCount, 1);
  assert.equal((await probeAt(230)).restartsInWindow, 1);
  assert.equal((await probeAt(280)).circuitOpen, false);
  const opened = await probeAt(330);
  assert.equal(opened.circuitOpen, true);
  assert.equal(opened.restartsInWindow, 3);
  assert.equal((await probeAt(700)).circuitOpen, true);
  assert.equal(attempts.length, 4);

  healthy = true;
  const recovered = await probeAt(701);
  assert.equal(recovered.circuitOpen, false);
  assert.equal(recovered.restartsInWindow, 0);
  assert.equal(recovered.consecutiveFailures, 0);
  healthy = false;
  assert.equal((await probeAt(702)).restartCount, 4);
  assert.equal((await probeAt(703)).restartCount, 5);
  assert.deepEqual(attempts.map((attempt) => attempt.time), [20, 230, 280, 330, 703]);
  assert.deepEqual(attempts[0].command, restartCommand);
  assert.deepEqual(attempts[0].options, { timeoutMs: 30_000 });
  const events = logs.map((line) => JSON.parse(line).event);
  assert.ok(events.includes('restart_started'));
  assert.ok(events.includes('restart_failed'));
  assert.ok(events.includes('circuit_open'));
  assert.ok(events.includes('circuit_closed'));
  assert.ok(!logs.join('').includes('private restart output'));
});

test('monitor keeps probing without overlapping restarts while a restart is in progress', async () => {
  let healthy = false;
  let time = 0;
  let finishRestart;
  let restarts = 0;
  const { promise: restarted, resolve: onRestart } = Promise.withResolvers();
  const monitor = createMonitor({
    restartThreshold: 1, restartCooldownMs: 10, restartCommand: ['fake-restart'],
    now: () => time, fetch: async () => new Response(null, { status: healthy ? 200 : 503 }),
    logger(line) {
      if (JSON.parse(line).event === 'restart_succeeded') onRestart();
    },
    restart: () => {
      restarts += 1;
      return new Promise((resolve) => { finishRestart = resolve; });
    },
  });
  await monitor.probe();
  assert.equal((await monitor.getStatus()).restartInProgress, true);
  time = 50;
  await monitor.probe();
  assert.equal(restarts, 1);
  healthy = true;
  await monitor.probe();
  assert.equal((await monitor.getStatus()).status, 'up');
  finishRestart();
  await restarted;
  assert.equal((await monitor.getStatus()).restartInProgress, false);
});

test('monitor posts status and circuit transitions even if an alert times out', async () => {
  let healthy = false;
  let timedOutSignal;
  const alerts = [];
  const logs = [];
  const { promise: failedAlert, resolve: onFailedAlert } = Promise.withResolvers();
  const monitor = createMonitor({
    restartThreshold: 1, restartLimit: 1, restartCommand: ['fake-restart'], restart: async () => {},
    alertWebhook: 'https://alert.test/notify?secret=private-webhook', alertTimeoutMs: 10,
    logger(line) {
      logs.push(line);
      if (JSON.parse(line).event === 'alert_failed') onFailedAlert();
    },
    fetch: async (url, options) => {
      if (url.pathname === healthPath) return new Response(null, { status: healthy ? 200 : 503 });
      assert.equal(url.pathname, '/notify');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['content-type'], 'application/json');
      const payload = JSON.parse(options.body);
      alerts.push([payload.event, payload.status]);
      if (payload.event === 'probe_status' && payload.status === 'down') {
        timedOutSignal = options.signal;
        return new Promise(() => {});
      }
      return new Response(null, { status: 204 });
    },
  });
  await monitor.probe();
  assert.equal((await monitor.getStatus()).circuitOpen, true);
  healthy = true;
  await monitor.probe();
  assert.equal((await monitor.getStatus()).status, 'up');
  await failedAlert;
  assert.equal(timedOutSignal.aborted, true);
  assert.deepEqual(alerts, [['probe_status', 'down'], ['circuit_open', 'down'], ['probe_status', 'up'], ['circuit_closed', 'up']]);
  assert.ok(!logs.join('').includes('private-webhook'));
  const { events } = (await call(createMonitorHandler(monitor), { path: '/status' })).json();
  assert.deepEqual(events.filter(({ type }) => type === 'alert_succeeded').map(({ details }) => details.alertEvent).sort(),
    ['circuit_closed', 'circuit_open', 'probe_status']);
  assert.deepEqual(events.filter(({ type }) => type === 'alert_failed').map(({ details }) => details), [{ alertEvent: 'probe_status' }]);
  assert.ok(events.some(({ type }) => type === 'circuit_closed'));
  assert.ok(!JSON.stringify(events).includes('https://alert.test/notify?secret=private-webhook'));
});

test('monitor status accepts an injected pool provider and falls back on provider failure', async () => {
  let fail = false;
  const monitor = createMonitor({ poolStatsProvider: async () => {
    if (fail) throw new Error('metrics unavailable');
    return { total: 3 };
  } });
  const handler = createMonitorHandler(monitor);
  assert.deepEqual((await call(handler, { path: '/status' })).json().pools, { total: 3 });
  fail = true;
  assert.deepEqual((await call(handler, { path: '/status' })).json().pools, { total: null, note: 'pool metrics pending' });
});
