import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { publicPublication } from './personal-item.js';
import { publicGridMeters } from './spacetime.js';
import { field, InputError } from './validation.js';

export const poolVersion = '1.0.0';
const startedAt = Date.now();

const maxTimestamp = 8_640_000_000_000_000;
const defaultLeaseSeconds = 300;
const lockTokenPattern = /^[\w-]{32}$/;
const mutationErrors = {
  expired: ['任务已到期。', 410],
  invalidExpiry: ['请设置有效的未来到期时间。', 400],
  invalidLease: ['请缩短锁定时长。', 400],
  missing: ['任务不存在。', 404],
  busy: ['任务已经锁定。', 409],
  noLock: ['任务当前没有有效锁。', 409],
  wrongToken: ['锁凭证无效。', 403],
};

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function taskIdForRequest(requestId) {
  return digest(requestId);
}

function sameDigest(first, second) {
  return timingSafeEqual(Buffer.from(first, 'hex'), Buffer.from(second, 'hex'));
}

function validLockToken(value) {
  return typeof value === 'string' && lockTokenPattern.test(value);
}

function positiveDuration(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0 || value * 1000 > maxTimestamp) {
    throw new InputError(label + '应为正整数秒。');
  }
  return value * 1000;
}

function expiry(input) {
  const { expiresAt, ttlSeconds } = input;
  if ((expiresAt == null) === (ttlSeconds == null)) {
    throw new InputError('请填写 ttlSeconds 或 expiresAt 其中一项。');
  }
  if (ttlSeconds != null) return [0, positiveDuration(ttlSeconds, '任务有效期')];
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || expiresAt > maxTimestamp) {
    throw new InputError('expiresAt 应为 Unix 毫秒时间戳。');
  }
  return [expiresAt, 0];
}

function viewTask(task, now) {
  const { id, requestId, title, content, publicationJson, publisher } = task;
  const expiresAt = Number(task.expiresAt);
  const lockedUntil = Number(task.lockedUntil);
  return {
    id, requestId, title, content, expiresAt,
    createdAt: Number(task.createdAt),
    lockedUntil: lockedUntil > now ? lockedUntil : null,
    ...(publicationJson ? { publication: publicPublication(JSON.parse(publicationJson)) } : {}),
    ...(publisher ? { publisher } : {}),
  };
}

function listOptions(query) {
  const keyword = field(query.get('q'), '关键词', 200).toLowerCase();
  const size = query.get('limit') ?? '20';
  if (!/^[1-9]\d?$|^100$/.test(size)) throw new InputError('每页任务数应为 1 到 100。');
  const cursor = query.get('cursor');
  if (cursor == null) return { keyword, limit: Number(size), after: null };
  const match = /^(\d{1,16})\.([a-f0-9]{64})$/.exec(cursor);
  if (!match || Number(match[1]) > maxTimestamp) throw new InputError('分页游标无效。');
  return { keyword, limit: Number(size), after: { createdAt: Number(match[1]), id: match[2] } };
}

export class Tasks {
  constructor(store) {
    this.store = store;
  }

  async health() {
    await this.store.ping();
    return { ok: true, storage: 'redis', version: poolVersion, startedAt, gridMeters: publicGridMeters };
  }

  async submit(input, publication, publisher) {
    const requestId = field(input.requestId, '请求编号', 128, { required: true });
    const title = field(input.title, '任务标题', 160, { required: true });
    const content = field(input.content, '任务内容', 40_000, { required: true });
    const id = taskIdForRequest(publisher ? JSON.stringify([publisher.id, requestId]) : requestId);
    const [expiresAt, duration] = expiry(input);
    const publicationJson = publication ? JSON.stringify(publication) : undefined;
    const { code, value, now } = await this.#update('submit', id, [
      JSON.stringify({ id, requestId, title, content, publicationJson, publisher }), String(expiresAt), String(duration),
    ]);
    return { task: viewTask(JSON.parse(value), now), created: code === 'created' };
  }

  async find(id, lockToken) {
    const { task, now } = await this.store.find(id);
    if (task && (Number(task.expiresAt) > now || (
      Number(task.lockedUntil) > now && validLockToken(lockToken)
      && sameDigest(digest(lockToken), task.lockTokenHash)
    ))) return viewTask(task, now);
    throw new InputError('任务不存在或已到期。', 404);
  }

  async publicationStatus(id, knownPublication = false) {
    const { task, now } = await this.store.find(id);
    if (task && (task.publicationJson || knownPublication)) {
      const { expiresAt, lockedUntil } = viewTask(task, now);
      if (expiresAt > now || lockedUntil) {
        return { publicationId: id, exists: true, status: lockedUntil ? 'locked' : 'active', expiresAt, lockedUntil };
      }
    }
    return { publicationId: id, exists: false, status: 'missing', expiresAt: null, lockedUntil: null };
  }

  async list(query, include = () => true) {
    const { keyword, limit, after } = listOptions(query);
    const { tasks, now } = await this.store.list();
    const matches = tasks.filter((task) => Number(task.expiresAt) > now && include(task) && (
      task.title.toLowerCase().includes(keyword) || task.content.toLowerCase().includes(keyword)
    )).map((task) => viewTask(task, now)).filter((task) => !after || (
      task.createdAt < after.createdAt || (task.createdAt === after.createdAt && task.id > after.id)
    ));
    matches.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    const items = matches.slice(0, limit);
    const last = items.at(-1);
    const nextCursor = matches.length > limit ? last.createdAt + '.' + last.id : null;
    return { items, nextCursor, hasMore: nextCursor != null };
  }

  async lock(id, input) {
    const duration = positiveDuration(input.leaseSeconds ?? defaultLeaseSeconds, '锁定时长');
    const lockToken = randomBytes(24).toString('base64url');
    const { value } = await this.#update('lock', id, [digest(lockToken), String(duration)]);
    return { id, lockToken, lockedUntil: Number(value) };
  }

  async unlock(id, lockToken) {
    if (!validLockToken(lockToken)) throw new InputError('请提供有效的 Lock-Token 请求头。');
    await this.#update('unlock', id, [digest(lockToken)]);
    return { ok: true };
  }

  async #update(operation, id, args) {
    const result = await this.store.update(operation, id, args);
    const error = mutationErrors[result.code];
    if (error) throw new InputError(...error);
    return result;
  }
}

export function taskRoutes({ service, token, authenticate }) {
  const credential = authenticate ? null : digest(token);
  function tokenAuthorization(headers) {
    const value = headers.authorization;
    const match = typeof value === 'string' && /^Bearer ([^\s]+)$/i.exec(value);
    if (!match || !sameDigest(digest(match[1]), credential)) {
      throw new InputError('请提供有效的任务 API 令牌。', 401);
    }
  }
  const authorize = authenticate ?? tokenAuthorization;
  const route = (method, pattern, action, status = 200) => [method, pattern, action, status, authorize];
  const task = /^\/api\/tasks\/([a-f0-9]{64})$/;
  const lock = /^\/api\/tasks\/([a-f0-9]{64})\/lock$/;
  return [
    ['GET', /^\/api\/tasks\/health$/, () => service.health()],
    route('POST', /^\/api\/tasks$/, (_, body, { actor }) => service.submit(body, undefined, actor), (result) => result.created ? 201 : 200),
    route('GET', /^\/api\/tasks$/, (_, _body, { query }) => service.list(query)),
    route('GET', task, (id, _, { headers }) => service.find(id, headers['lock-token'])),
    route('POST', lock, (id, body) => service.lock(id, body)),
    route('DELETE', lock, (id, _, { headers }) => service.unlock(id, headers['lock-token'])),
  ];
}
