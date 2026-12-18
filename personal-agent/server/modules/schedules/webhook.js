import { readResponse } from '../providers/index.js';
import { field, httpUrl, InputError } from '@wifree/shared/validation.js';

const channels = ['generic', 'wecom', 'feishu', 'telegram'];

export function normalizeWebhook(input, previous) {
  const channel = input.channel;
  if (!channels.includes(channel)) throw new InputError('请选择消息渠道。');
  const enabled = input.enabled === true;
  const entered = field(input.url, 'Webhook 地址', 5000);
  const savedUrl = previous?.channel === channel ? previous.url : '';
  const url = input.clearUrl ? '' : entered || savedUrl || '';
  const chatId = channel === 'telegram' ? field(input.chatId, 'Chat ID', 180, { required: enabled }) : '';
  if (enabled && !url) throw new InputError('请填写 Webhook 地址。');
  if (url) httpUrl(url, 'Webhook 地址');
  return { channel, enabled, url, chatId };
}

export async function sendWebhook(settings, notification, request = fetch) {
  if (!settings.enabled || !settings.url) throw new InputError('请先启用并保存 Webhook 设置。');
  const { title, message, runId, status } = notification;
  const text = title + '\n\n' + (message.length > 1600 ? message.slice(0, 1600) + '…' : message);
  const payload = {
    generic: { title, message, runId, status },
    wecom: { msgtype: 'text', text: { content: text } },
    feishu: { msg_type: 'text', content: { text } },
    telegram: { chat_id: settings.chatId, text },
  }[settings.channel];
  try {
    const response = await request(settings.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new InputError('Webhook 返回 HTTP ' + response.status + '。', 502);
    }
    const raw = await readResponse(response, 64 * 1024);
    if (settings.channel === 'generic') return;
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new InputError('消息渠道未返回有效的发送状态。', 502);
    }
    const rejected = settings.channel === 'telegram' && data?.ok !== true
      || settings.channel === 'wecom' && Number(data?.errcode ?? NaN) !== 0
      || settings.channel === 'feishu' && Number(data?.code ?? data?.StatusCode ?? NaN) !== 0;
    if (rejected) throw new InputError('消息渠道拒绝了请求，请检查机器人配置。', 502);
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('无法发送 Webhook，请检查地址和网络。', 502);
  }
}
