// 邮箱发件队列（pool-outbox.jsonl）只读查看。
// 路径只来自服务端配置/环境变量，绝不接受请求参数指定，避免目录穿越。
// 队列只代表「待发」，真实 SMTP 未接，界面与 API 都不假装已发送。
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const maxBytes = 2 * 1024 * 1024;
const maxItems = 200;

// 与 pool-plugin/reconcile.js 的 defaultOutboxPath 保持同一默认值与同一环境变量。
export function defaultOutboxPath(env = process.env) {
  return env.WIFREE_WATCH_OUTBOX || join(homedir(), '.wifree', 'pool-outbox.jsonl');
}

function readTail(path, size) {
  const length = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(length);
  const descriptor = openSync(path, 'r');
  try {
    readSync(descriptor, buffer, 0, length, Math.max(0, size - length));
  } finally {
    closeSync(descriptor);
  }
  return buffer.toString('utf8');
}

function pick(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  // 队列文件可能被手工编辑；时间仅供显示，解析不了就置空，避免前端渲染崩溃。
  const createdAt = typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt))
    ? item.createdAt
    : null;
  return {
    kind: typeof item.kind === 'string' ? item.kind : 'email',
    status: typeof item.status === 'string' ? item.status : 'queued',
    to: typeof item.to === 'string' ? item.to : '',
    subject: typeof item.subject === 'string' ? item.subject : '',
    body: typeof item.body === 'string' ? item.body : '',
    note: typeof item.note === 'string' ? item.note : '',
    createdAt,
  };
}

export function readOutbox(path) {
  const resolved = path ? resolve(path) : '';
  if (!resolved) {
    return { exists: false, path: '', items: [], truncated: false, note: '未配置发件队列路径。' };
  }
  let metadata;
  try {
    metadata = statSync(resolved);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { exists: false, path: resolved, items: [], truncated: false };
    }
    throw error;
  }
  if (!metadata.isFile()) {
    return { exists: false, path: resolved, items: [], truncated: false, note: '发件队列路径不是普通文件。' };
  }
  const text = metadata.size > maxBytes ? readTail(resolved, metadata.size) : readFileSync(resolved, 'utf8');
  const items = [];
  let malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const item = pick(JSON.parse(line));
      if (item) items.push(item);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  const truncated = metadata.size > maxBytes || items.length > maxItems;
  return {
    exists: true,
    path: resolved,
    items: items.slice(-maxItems).reverse(),
    truncated,
    ...(malformed ? { malformed } : {}),
  };
}
