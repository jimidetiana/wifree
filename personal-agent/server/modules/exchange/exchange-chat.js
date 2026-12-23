import { exchangeCommand } from '@wifree/shared/exchange.js';
import { InputError } from '@wifree/shared/validation.js';

function commandArguments(args, usage) {
  const match = /^(\S+)\s+([\s\S]+)$/u.exec(args);
  if (!match) throw new InputError('用法 ' + usage);
  return [match[1], match[2]];
}

function contactLine(contact) {
  const status = contact.protocolVersion === 2
    ? ({ pending: '待发布者选定', selected: '已选定', expired: '已失效' }[contact.status] ?? contact.status)
    : contact.acceptedAt == null ? '待发布者同意' : '已同意';
  return [contact.title, contact.requester.name + ' → ' + contact.publisher.name, status, contact.id].join(' · ');
}

export async function runExchangeCommand(exchange, prompt, runId) {
  const command = exchangeCommand(prompt);
  if (!command) return null;
  const { name, args } = command;
  if (name === '查找发布') {
    const { items } = await exchange.publications(new URLSearchParams({ q: args, limit: '10' }));
    return { output: items.map((item) => [item.title, item.publisher.name, '发布 ID ' + item.id].join(' · ')).join('\n')
      || '没有找到符合条件的共享发布。' };
  }
  if (name === '发起联系') {
    const [publicationId, message] = commandArguments(args, '发起联系 <发布 ID> <留言>');
    const { created, contact } = await exchange.invite({ publicationId, message });
    const receipt = created ? '定向联系已发给 ' + contact.publisher.name + '，等待发布者选定。' : '已有联系请求。';
    return { output: receipt + '\n对接 ID ' + contact.id };
  }
  if (name === '查看对接') {
    const contacts = args ? [await exchange.contact(args)] : await exchange.contacts();
    const summary = contacts.slice(0, 10).map(contactLine).join('\n');
    if (!args) return { output: summary || '暂无联系请求。' };
    const [contact] = contacts;
    const { items } = await exchange.messages(args, new URLSearchParams());
    const lines = items.map(({ senderId, message }) =>
      (senderId === contact.publisher.id ? contact.publisher.name : contact.requester.name) + ' · ' + message);
    return { output: [summary, contact.requester.name + ' · ' + contact.message, ...lines].join('\n') };
  }
  if (name === '同意联系') {
    if (!args) throw new InputError('用法 同意联系 <对接 ID>');
    const contact = await exchange.accept(args);
    return { output: '已选定 ' + contact.requester.name + '，联系方式已互换。\n对接 ID ' + contact.id };
  }
  const [id, message] = commandArguments(args, '发送对接消息 <对接 ID> <消息>');
  await exchange.send(id, { message, clientMessageId: runId });
  return { output: '消息已发送。\n对接 ID ' + id };
}
