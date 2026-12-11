import { createHash, timingSafeEqual } from 'node:crypto';
import { exchangeMessageLimit } from '@wifree/shared/exchange.js';
import { publicationIdPattern } from '@wifree/shared/personal.js';
import { tokenPattern } from '@wifree/shared/credentials.js';
import { exchangeRoutes } from '@wifree/shared/exchange-routes.js';
import { createRoutedServer } from '@wifree/shared/http.js';
import { normalizePersonalItem, requirePublication } from '@wifree/shared/personal-item.js';
import { taskRoutes } from '@wifree/shared/tasks.js';
import { field, InputError, jsonObject } from '@wifree/shared/validation.js';

function peerAuthorization(key) {
  if (!tokenPattern.test(key)) throw new Error('共享需求后台密钥应为 64 位小写十六进制字符。');
  const expected = Buffer.from(key, 'hex');
  return (headers) => {
    const key = headers['x-agent-desk-exchange-key'];
    const token = /^Bearer ([a-f0-9]{64})$/.exec(headers.authorization)?.[1];
    if (!token || !tokenPattern.test(key) || !timingSafeEqual(expected, Buffer.from(key, 'hex'))) {
      throw new InputError('共享需求后台凭据无效。', 401);
    }
    let name;
    try {
      name = decodeURIComponent(headers['x-agent-desk-client-name'] ?? '');
    } catch {
      throw new InputError('客户端名称格式无效。');
    }
    const id = createHash('sha256').update(token).digest('hex');
    return { id, name: field(name, '客户端名称', 60) || '客户端 ' + id.slice(0, 8) };
  };
}

function publicationIdOf(value) {
  const id = field(value, '发布 ID', 64, { required: true }).toLowerCase();
  if (!publicationIdPattern.test(id)) throw new InputError('发布 ID 应为 64 位十六进制字符。');
  return id;
}

function messageCursor(query) {
  const value = query.get('after') ?? '0';
  const after = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(after)) throw new InputError('消息游标无效。');
  return after;
}

function publisherPublication(task) {
  return Boolean(task.publisher && task.publicationJson);
}

function serviceFor(store, tasks, actor) {
  function contact(id) {
    const result = store.contact(id, actor.id);
    if (!result) throw new InputError('对接请求不存在。', 404);
    return result;
  }

  return {
    session() {
      return { enabled: true, self: actor };
    },
    publications(query) {
      return tasks.list(query, publisherPublication);
    },
    contacts() {
      return store.contacts(actor.id);
    },
    contact,
    async invite(body) {
      const publicationId = publicationIdOf(body.publicationId);
      const message = field(body.message, '联系留言', exchangeMessageLimit, { required: true });
      const existing = store.existingContact(publicationId, actor.id);
      if (existing) return { created: false, contact: existing };
      const task = await tasks.find(publicationId);
      if (!task.publisher || !task.publication) throw new InputError('发布不存在或已到期。', 404);
      if (task.publisher.id === actor.id) throw new InputError('请从另一个客户端发起联系。', 409);
      return store.invite(task, actor, message);
    },
    accept(id) {
      const current = contact(id);
      if (current.publisher.id !== actor.id) throw new InputError('只有发布者可以同意联系。', 403);
      return store.accept(id, actor.id);
    },
    messages(id, query) {
      contact(id);
      const after = messageCursor(query);
      const rows = store.messages(id, after, 101);
      const items = rows.slice(0, 100);
      return { items, nextAfter: items.at(-1)?.id ?? after, hasMore: rows.length > items.length };
    },
    send(id, body) {
      const current = contact(id);
      if (current.acceptedAt == null) throw new InputError('发布者同意后可以发送消息。', 409);
      const message = field(body.message, '消息', exchangeMessageLimit, { required: true });
      const clientMessageId = field(body.clientMessageId, '消息编号', 64, { required: true });
      const result = store.send(id, actor.id, clientMessageId, message);
      if (result.message.message !== message) throw new InputError('该消息编号已用于另一条消息。', 409);
      return result;
    },
  };
}

function publish(tasks, body, actor) {
  const { kind, id, item } = jsonObject(body.publication, '发布内容');
  requirePublication(kind);
  const localId = field(id, '条目编号', 64, { required: true });
  const fields = jsonObject(item, '条目内容');
  normalizePersonalItem(kind, fields);
  return tasks.submit(jsonObject(body.input, '任务内容'), { kind, id: localId, item: fields }, actor);
}

export function createExchangeServer(store, tasks, key) {
  const authenticate = peerAuthorization(key);
  return createRoutedServer([
    ...taskRoutes({ service: tasks, authenticate }),
    ...exchangeRoutes((actor) => serviceFor(store, tasks, actor), authenticate),
    ['POST', /^\/api\/exchange\/publications$/, (_, body, { actor }) => publish(tasks, body, actor),
      (result) => result.created ? 201 : 200, authenticate],
    ['GET', /^\/api\/exchange\/publications\/([a-f0-9]{64})\/status$/, (id) => tasks.publicationStatus(id), 200, authenticate],
  ]);
}
