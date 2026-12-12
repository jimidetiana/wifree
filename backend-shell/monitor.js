import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { healthPath, monitorDefaults, parseHttpUrl } from './config.js';
import { DeadlineError, logJson, replyJson, securityHeaders, withDeadline } from './http.js';

const execFileAsync = promisify(execFile);
const page = readFileSync(new URL('./monitor-ui.html', import.meta.url));
const monitorHeaders = {
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
  'x-frame-options': 'DENY',
};
const eventLimit = 100;

function tokenDigest(token) {
  return createHash('sha256').update(token).digest();
}

export async function executeRestart(command, { timeoutMs }) {
  const [file, ...args] = command;
  await execFileAsync(file, args, { shell: false, timeout: timeoutMs, killSignal: 'SIGKILL' });
}

async function fetchStatus(fetcher, url, options) {
  const response = await fetcher(url, { ...options, redirect: 'manual' });
  void response.body?.cancel().catch(() => {});
  return { ok: response.ok, status: response.status };
}

export function createMonitor(options = {}) {
  const {
    upstream, probeIntervalMs, probeTimeoutMs, restartThreshold, restartCommand,
    restartCooldownMs, restartWindowMs, restartLimit, restartTimeoutMs, alertWebhook, alertTimeoutMs, adminToken,
    now = Date.now, logger = console.log, fetch: fetcher = globalThis.fetch, restart = executeRestart, poolStatsProvider,
  } = { ...monitorDefaults, ...options };
  const probeUrl = new URL(healthPath, parseHttpUrl(upstream, 'WIFREE_SHELL_UPSTREAM', true));
  const upstreamAddress = `${probeUrl.hostname}:${probeUrl.port || (probeUrl.protocol === 'https:' ? '443' : '80')}`;
  const webhook = alertWebhook ? parseHttpUrl(alertWebhook, 'WIFREE_SHELL_ALERT_WEBHOOK') : null;
  const adminDigest = typeof adminToken === 'string' && [...adminToken].length >= 16 ? tokenDigest(adminToken) : null;
  const adminActionsEnabled = adminDigest !== null;
  const monitorStartedAt = now();
  const state = {
    status: 'unknown',
    lastCheckedAt: null,
    lastLatencyMs: null,
    lastHttpStatus: null,
    lastProbeError: null,
    consecutiveFailures: 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    probes: { total: 0, successes: 0, failures: 0 },
    restartCount: 0,
    circuitOpen: false,
    autoRestartPaused: false,
  };
  const events = [];
  let recentRestarts = [];
  let lastRestartTime = null;
  let restartInProgress = false;
  let timer;
  let inFlight;

  function emit(type, { notify = false, ...details } = {}) {
    const time = new Date(now()).toISOString();
    events.push({ time, type, details });
    if (events.length > eventLimit) events.shift();
    const payload = { time, event: type, ...details };
    logJson(logger, payload);
    if (notify && webhook) void sendAlert(payload);
  }

  async function sendAlert(payload) {
    let delivered = false;
    try {
      const result = await withDeadline(alertTimeoutMs, (signal) => fetchStatus(fetcher, webhook, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal,
      }));
      delivered = result.ok;
    } catch {}
    emit(delivered ? 'alert_succeeded' : 'alert_failed', { alertEvent: payload.event });
  }

  async function runRestart(details) {
    try {
      await restart(restartCommand, { timeoutMs: restartTimeoutMs });
      emit('restart_succeeded', details);
    } catch {
      emit('restart_failed', details);
    } finally {
      restartInProgress = false;
    }
  }

  function restartsInWindow(time) {
    return recentRestarts.filter((at) => at > time - restartWindowMs);
  }

  function cooldownRemaining(time) {
    return lastRestartTime === null ? 0 : Math.max(0, restartCooldownMs - (time - lastRestartTime));
  }

  function startRestart(time, manual) {
    if (!restartCommand) return 'not_configured';
    if (restartInProgress) return 'in_progress';
    if (cooldownRemaining(time) > 0) return 'cooldown';
    if (!manual && state.circuitOpen) return 'circuit_open';

    recentRestarts = restartsInWindow(time);
    recentRestarts.push(time);
    lastRestartTime = time;
    restartInProgress = true;
    const details = { attempt: ++state.restartCount, manual };
    emit('restart_started', details);
    if (!state.circuitOpen && recentRestarts.length >= restartLimit) {
      state.circuitOpen = true;
      emit('circuit_open', { notify: true, status: state.status, restartsInWindow: recentRestarts.length, manual });
    }
    void runRestart(details);
    return null;
  }

  function maybeRestart(time) {
    if (state.autoRestartPaused || state.consecutiveFailures < restartThreshold) return;
    const reason = startRestart(time, false);
    if (reason === 'not_configured' && state.consecutiveFailures === restartThreshold) {
      emit('restart_skipped', { reason });
    }
  }

  async function runProbe() {
    const startedAt = now();
    let result;
    let reason = null;
    try {
      result = await withDeadline(probeTimeoutMs, (signal) => fetchStatus(fetcher, probeUrl, { method: 'GET', signal }));
      if (!result.ok) reason = 'http_status';
    } catch (error) {
      reason = error instanceof DeadlineError ? 'timeout' : 'unreachable';
    }

    const time = now();
    const previousStatus = state.status;
    const closedCircuit = !reason && state.circuitOpen;
    state.status = reason ? 'down' : 'up';
    state.lastCheckedAt = new Date(time).toISOString();
    state.lastLatencyMs = Math.max(0, time - startedAt);
    state.lastHttpStatus = result?.status ?? null;
    state.lastProbeError = reason;
    state.probes.total += 1;
    if (reason) {
      state.consecutiveFailures += 1;
      state.lastFailureAt = state.lastCheckedAt;
      state.probes.failures += 1;
    } else {
      state.consecutiveFailures = 0;
      state.lastSuccessAt = state.lastCheckedAt;
      state.probes.successes += 1;
      state.circuitOpen = false;
      recentRestarts = [];
    }
    if (state.status !== previousStatus) {
      emit('probe_status', { notify: true, status: state.status, previousStatus, latencyMs: state.lastLatencyMs, reason });
    }
    if (closedCircuit) emit('circuit_closed', { notify: true, status: state.status });
    if (reason) maybeRestart(time);
  }

  function probe() {
    inFlight ??= runProbe().finally(() => { inFlight = undefined; });
    return inFlight;
  }

  async function getStatus() {
    let pools = { total: null, note: 'pool metrics pending' };
    if (poolStatsProvider) {
      try { pools = await poolStatsProvider() ?? pools; } catch {}
    }
    const time = now();
    const windowCount = restartsInWindow(time).length;
    return {
      ...state,
      probes: { ...state.probes },
      restartInProgress,
      restartsInWindow: windowCount,
      lastRestartAt: lastRestartTime === null ? null : new Date(lastRestartTime).toISOString(),
      pools,
      upstream: upstreamAddress,
      uptimeMs: Math.max(0, time - monitorStartedAt),
      adminActionsEnabled,
      events: events.map((event) => ({ ...event, details: { ...event.details } })),
      restart: {
        configured: Boolean(restartCommand),
        cooldownRemainingMs: cooldownRemaining(time),
        windowCount,
        windowLimit: restartLimit,
        circuitOpen: state.circuitOpen,
      },
    };
  }

  return {
    probe,
    getStatus,
    adminActionsEnabled,
    authorizeAdmin(token) {
      return adminActionsEnabled && typeof token === 'string' && timingSafeEqual(adminDigest, tokenDigest(token));
    },
    restartNow() {
      return startRestart(now(), true);
    },
    setAutoRestartPaused(paused) {
      if (state.autoRestartPaused === paused) return;
      state.autoRestartPaused = paused;
      emit(paused ? 'auto_restart_paused' : 'auto_restart_resumed');
    },
    start() {
      if (timer !== undefined) return;
      timer = setInterval(probe, probeIntervalMs);
      void probe();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}

export function createMonitorHandler(monitor) {
  return async (request, response) => {
    const path = request.url.split('?', 1)[0];
    const action = /^\/actions\/(restart|pause|resume)$/.exec(path)?.[1];
    const sendJson = (status, payload, headers) => replyJson(response, status, payload, { ...monitorHeaders, ...headers });
    if (!action && path !== '/' && path !== '/status' && path !== '/healthz') {
      return sendJson(404, { error: 'Not found.' });
    }

    const method = action ? 'POST' : 'GET';
    if (request.method !== method) return sendJson(405, { error: 'Method not allowed.' }, { allow: method });
    if (path === '/') {
      response.writeHead(200, { ...securityHeaders, ...monitorHeaders, 'content-type': 'text/html; charset=utf-8' });
      return response.end(page);
    }
    if (path === '/healthz') return sendJson(200, { ok: true });
    if (path === '/status') return sendJson(200, await monitor.getStatus());

    if (!monitor.adminActionsEnabled) return sendJson(403, { error: 'Admin actions are disabled.' });
    if ((request.headersDistinct?.['x-admin-token']?.length ?? 1) !== 1 ||
        !monitor.authorizeAdmin(request.headers['x-admin-token'])) {
      return sendJson(401, { error: 'Unauthorized.' });
    }
    if (action === 'restart') {
      const reason = monitor.restartNow();
      if (reason) return sendJson(409, { error: 'Restart unavailable.', reason });
      return sendJson(202, { ok: true });
    }
    const paused = action === 'pause';
    monitor.setAutoRestartPaused(paused);
    return sendJson(200, { ok: true, autoRestartPaused: paused });
  };
}
