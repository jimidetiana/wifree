export const exchangeMessageLimit = 4000;

const commands = new Set(['查找发布', '发起联系', '查看对接', '同意联系', '发送对接消息']);

export function exchangeCommand(text) {
  const [name] = text.trim().split(/\s+/u, 1);
  if (commands.has(name)) return { name, args: text.trim().slice(name.length).trim() };
  return null;
}
