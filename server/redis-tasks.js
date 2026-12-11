import { createHash } from 'node:crypto';
import { createClient } from '@redis/client';
import { InputError } from './validation.js';

const mutateTask = `
local key = KEYS[1]
local operation = ARGV[1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local raw = redis.call('GET', key)
local task = raw and cjson.decode(raw)
local maxTimestamp = 8640000000000000

local function millis(value)
  return string.format('%.0f', value)
end

local function save(untilAt)
  local json = cjson.encode(task)
  redis.call('SET', key, json, 'PXAT', millis(untilAt))
  return json
end

if operation == 'submit' then
  local incoming = cjson.decode(ARGV[2])
  if task then
    if tonumber(task.expiresAt) <= now then return {'expired'} end
    if incoming.publicationJson and not task.publicationJson
      and incoming.title == task.title and incoming.content == task.content then
      task.publicationJson = incoming.publicationJson
      raw = save(math.max(tonumber(task.expiresAt), tonumber(task.lockedUntil) or 0))
    end
    return {'exists', raw, millis(now)}
  end
  local expiresAt = tonumber(ARGV[3])
  if expiresAt == 0 then expiresAt = now + tonumber(ARGV[4]) end
  if expiresAt <= now or expiresAt > maxTimestamp then return {'invalidExpiry'} end
  task = incoming
  task.createdAt = millis(now)
  task.expiresAt = millis(expiresAt)
  return {'created', save(expiresAt), millis(now)}
end

if not task then return {'missing'} end
local expiresAt = tonumber(task.expiresAt)
local lockedUntil = tonumber(task.lockedUntil) or 0

if operation == 'lock' then
  if expiresAt <= now then return {'expired'} end
  if lockedUntil > now then return {'busy'} end
  lockedUntil = now + tonumber(ARGV[3])
  if lockedUntil > maxTimestamp then return {'invalidLease'} end
  task.lockedUntil = millis(lockedUntil)
  task.lockTokenHash = ARGV[2]
  save(math.max(expiresAt, lockedUntil))
  return {'locked', millis(lockedUntil)}
end

if operation == 'unlock' then
  if lockedUntil <= now then return {'noLock'} end
  if task.lockTokenHash ~= ARGV[2] then return {'wrongToken'} end
  if expiresAt <= now then
    redis.call('DEL', key)
  else
    task.lockedUntil = nil
    task.lockTokenHash = nil
    save(expiresAt)
  end
  return {'released'}
end

return redis.error_reply('Unknown task operation')
`;

function offline() {
  return new InputError('任务存储暂不可用，请检查本机 Redis 服务。', 503);
}

export function createTaskRedis(url = process.env.AGENT_DESK_REDIS_URL || 'redis://127.0.0.1:6380') {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: { connectTimeout: 1000, reconnectStrategy: (attempt) => Math.min(250 * (attempt + 1), 3000) },
  });
  client.on('error', () => {});
  return client;
}

export function createRedisTaskStore(client, namespace) {
  const prefix = 'agent-desk:tasks:v1:' + createHash('sha256').update(namespace).digest('hex') + ':';

  async function available(action) {
    if (!client.isReady) throw offline();
    try {
      return await action();
    } catch (error) {
      if (!client.isReady) throw offline();
      throw error;
    }
  }

  async function time() {
    const [seconds, microseconds] = await client.sendCommand(['TIME']);
    return Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
  }

  return {
    ping() {
      return available(() => client.ping());
    },
    find(id) {
      return available(async () => {
        const [value, now] = await Promise.all([client.get(prefix + id), time()]);
        return { task: value == null ? null : JSON.parse(value), now };
      });
    },
    list() {
      return available(async () => {
        const tasks = new Map();
        for await (const keys of client.scanIterator({ MATCH: prefix + '*', COUNT: 100 })) {
          if (keys.length === 0) continue;
          for (const value of await client.mGet(keys)) {
            if (value == null) continue;
            const task = JSON.parse(value);
            tasks.set(task.id, task);
          }
        }
        return { tasks: [...tasks.values()], now: await time() };
      });
    },
    async update(operation, id, args) {
      const [code, value, timestamp] = await available(() => client.eval(mutateTask, {
        keys: [prefix + id],
        arguments: [operation, ...args],
      }));
      return { code, value, now: Number(timestamp) };
    },
  };
}
