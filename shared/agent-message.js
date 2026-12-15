// WiFree 智能体地址消息：Ed25519 签名 JSON，工作站 /agent 端点与插件共用。
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { field, InputError, jsonObject } from './validation.js';

export const agentMessageTypes = ['invite', 'negotiate', 'confirm', 'payment-link', 'complete', 'message'];

export function generateAgentIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

export function publicKeyFromPrivate(privateKeyBase64) {
  const key = createPrivateKey({ key: Buffer.from(privateKeyBase64, 'base64'), type: 'pkcs8', format: 'der' });
  return createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function normalizeAgentMessage(input, { now = Date.now(), maxSkewMs = 10 * 60_000 } = {}) {
  const body = jsonObject(input, '智能体消息');
  if (body.protocolVersion !== 2) throw new InputError('智能体消息 protocolVersion 应为 2。');
  if (!agentMessageTypes.includes(body.type)) {
    throw new InputError('智能体消息类型应为 ' + agentMessageTypes.join('、') + '。');
  }
  const sender = jsonObject(body.sender, '发送方');
  const content = body.content;
  if (typeof content !== 'string' && (!content || typeof content !== 'object' || Array.isArray(content))) {
    throw new InputError('智能体消息 content 应为字符串或对象。');
  }
  if (JSON.stringify(content).length > 16_384) throw new InputError('智能体消息内容不能超过 16KB。', 413);
  const createdAt = body.createdAt;
  if (!Number.isSafeInteger(createdAt) || Math.abs(now - createdAt) > maxSkewMs) {
    throw new InputError('智能体消息时间无效或已过期，请重新发送。', 401);
  }
  const publicationId = field(body.publicationId, '发布编号', 64);
  return {
    protocolVersion: 2,
    id: field(body.id, '消息编号', 64, { required: true }),
    type: body.type,
    // 可选字段：缺省时不要补空字符串，否则签名规范化会与发送方不一致。
    ...(publicationId ? { publicationId } : {}),
    sender: {
      name: field(sender.name, '发送方名称', 60, { required: true }),
      publicKey: field(sender.publicKey, '发送方公钥', 200, { required: true }),
    },
    content,
    createdAt,
    signature: field(body.signature, '消息签名', 200, { required: true }),
  };
}

export function signAgentMessage({ type, publicationId, content, senderName, privateKey, id = randomUUID(), createdAt = Date.now() }) {
  const message = {
    protocolVersion: 2, id, type,
    ...(publicationId ? { publicationId } : {}),
    sender: { name: senderName, publicKey: publicKeyFromPrivate(privateKey) },
    content, createdAt,
  };
  const key = createPrivateKey({ key: Buffer.from(privateKey, 'base64'), type: 'pkcs8', format: 'der' });
  message.signature = sign(null, Buffer.from(canonical(message)), key).toString('base64');
  return normalizeAgentMessage(message, { now: createdAt });
}

export function verifyAgentMessage(input, options) {
  const message = normalizeAgentMessage(input, options);
  const { signature, ...unsigned } = message;
  let ok = false;
  try {
    const key = createPublicKey({ key: Buffer.from(message.sender.publicKey, 'base64'), type: 'spki', format: 'der' });
    ok = verify(null, Buffer.from(canonical(unsigned)), key, Buffer.from(signature, 'base64'));
  } catch { ok = false; }
  if (!ok) throw new InputError('智能体消息签名验证失败，已拒收。', 401);
  return message;
}
