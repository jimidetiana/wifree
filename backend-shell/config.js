const upstream = 'http://127.0.0.1:4180';
const maxTimerMs = 2_147_483_647;

export const healthPath = '/api/tasks/health';

export const gatewayDefaults = Object.freeze({
  host: '127.0.0.1',
  port: 4181,
  upstream,
  maxBodyBytes: 256 * 1024,
  upstreamTimeoutMs: 10_000,
  ipRateLimit: 120,
  tokenRateLimit: 240,
  authFailureWindowMs: 300_000,
  authFailureThreshold: 20,
  authBanMs: 600_000,
});

export const monitorDefaults = Object.freeze({
  host: '127.0.0.1',
  port: 4182,
  upstream,
  probeIntervalMs: 15_000,
  probeTimeoutMs: 3_000,
  restartThreshold: 3,
  restartCooldownMs: 60_000,
  restartWindowMs: 600_000,
  restartLimit: 3,
  restartTimeoutMs: 30_000,
  alertTimeoutMs: 3_000,
});

function positiveInteger(env, name, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const value = env[name];
  if (!value) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new Error(`${name} must be an integer from 1 to ${maximum}.`);
  }
  return number;
}

function parseRestartCommand(value) {
  if (!value) return undefined;
  let command;
  try { command = JSON.parse(value); } catch {}
  if (!Array.isArray(command) || typeof command[0] !== 'string' || !command[0].trim() ||
      command.some((argument) => typeof argument !== 'string' || argument.includes('\0'))) {
    throw new Error('WIFREE_SHELL_RESTART_COMMAND must be a JSON array with an executable and string arguments.');
  }
  return command;
}

export function parseHttpUrl(value, name, originOnly = false) {
  let url;
  try { url = new URL(value); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
      (originOnly && (url.pathname !== '/' || url.search))) {
    throw new Error(`${name} must be an HTTP(S) ${originOnly ? 'origin' : 'URL'} without credentials or fragments.`);
  }
  return url;
}

export function readGatewayConfig(env) {
  const number = (name, fallback, maximum) => positiveInteger(env, name, fallback, maximum);
  return {
    host: env.WIFREE_SHELL_GATEWAY_HOST || gatewayDefaults.host,
    port: number('WIFREE_SHELL_GATEWAY_PORT', gatewayDefaults.port, 65_535),
    upstream: env.WIFREE_SHELL_UPSTREAM || upstream,
    maxBodyBytes: number('WIFREE_SHELL_MAX_BODY_BYTES', gatewayDefaults.maxBodyBytes),
    upstreamTimeoutMs: number('WIFREE_SHELL_UPSTREAM_TIMEOUT_MS', gatewayDefaults.upstreamTimeoutMs, maxTimerMs),
    ipRateLimit: number('WIFREE_SHELL_IP_RATE_LIMIT', gatewayDefaults.ipRateLimit),
    tokenRateLimit: number('WIFREE_SHELL_TOKEN_RATE_LIMIT', gatewayDefaults.tokenRateLimit),
    authFailureWindowMs: number('WIFREE_SHELL_AUTH_FAILURE_WINDOW_MS', gatewayDefaults.authFailureWindowMs, maxTimerMs),
    authFailureThreshold: number('WIFREE_SHELL_AUTH_FAILURE_THRESHOLD', gatewayDefaults.authFailureThreshold),
    authBanMs: number('WIFREE_SHELL_AUTH_BAN_MS', gatewayDefaults.authBanMs, maxTimerMs),
    exchangeKey: env.AGENT_DESK_EXCHANGE_KEY || undefined,
  };
}

export function readMonitorConfig(env) {
  const number = (name, fallback, maximum) => positiveInteger(env, name, fallback, maximum);
  return {
    host: env.WIFREE_SHELL_MONITOR_HOST || monitorDefaults.host,
    port: number('WIFREE_SHELL_MONITOR_PORT', monitorDefaults.port, 65_535),
    upstream: env.WIFREE_SHELL_UPSTREAM || upstream,
    probeIntervalMs: number('WIFREE_SHELL_PROBE_INTERVAL_MS', monitorDefaults.probeIntervalMs, maxTimerMs),
    probeTimeoutMs: number('WIFREE_SHELL_PROBE_TIMEOUT_MS', monitorDefaults.probeTimeoutMs, maxTimerMs),
    restartThreshold: number('WIFREE_SHELL_RESTART_THRESHOLD', monitorDefaults.restartThreshold),
    restartCooldownMs: number('WIFREE_SHELL_RESTART_COOLDOWN_MS', monitorDefaults.restartCooldownMs, maxTimerMs),
    restartWindowMs: number('WIFREE_SHELL_RESTART_WINDOW_MS', monitorDefaults.restartWindowMs, maxTimerMs),
    restartLimit: number('WIFREE_SHELL_RESTART_LIMIT', monitorDefaults.restartLimit),
    restartTimeoutMs: number('WIFREE_SHELL_RESTART_TIMEOUT_MS', monitorDefaults.restartTimeoutMs, maxTimerMs),
    restartCommand: parseRestartCommand(env.WIFREE_SHELL_RESTART_COMMAND),
    adminToken: env.WIFREE_SHELL_ADMIN_TOKEN || undefined,
    alertWebhook: env.WIFREE_SHELL_ALERT_WEBHOOK || undefined,
    alertTimeoutMs: number('WIFREE_SHELL_ALERT_TIMEOUT_MS', monitorDefaults.alertTimeoutMs, maxTimerMs),
  };
}
