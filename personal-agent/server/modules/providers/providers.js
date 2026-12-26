import { openAiReasoningEfforts, providerTimeout } from '../../../shared/providers.js';
import { field, httpUrl, InputError, jsonObject } from '@wifree/shared/validation.js';

const formats = ['openai', 'anthropic', 'gemini', 'custom'];
const methods = ['POST', 'GET', 'PUT', 'PATCH', 'DELETE'];
const template = /{{\s*(model|apiKey|prompt|system|messages|temperature)\s*}}/g;
const exactTemplate = /^{{\s*(model|apiKey|prompt|system|messages|temperature)\s*}}$/;
const maxResponseBytes = 2 * 1024 * 1024;

function endpointFor(value, variables) {
  const match = /^(https?:\/\/[^/?#]+)(.*)$/i.exec(value);
  if (!match || /[{}\\]/.test(match[1])) {
    throw new InputError('API 地址应以固定的 HTTP 或 HTTPS 主机开头。');
  }
  const path = match[2].replace(template, (_, key) => encodeURIComponent(templateText(variables[key])));
  return httpUrl(match[1] + path, 'API 地址').toString();
}

function normalizeHeaders(input) {
  if (typeof input === 'string' && input.length > 16_000) {
    throw new InputError('请求头不能超过 16000 个字符。');
  }
  const entries = Object.entries(jsonObject(input, '请求头'));
  if (entries.length > 30) throw new InputError('最多支持 30 个自定义请求头。');
  const normalized = new Headers();
  try {
    for (const [name, value] of entries) {
      if (typeof value !== 'string') throw new Error();
      normalized.set(name, value);
    }
  } catch {
    throw new InputError('请求头的名称和值应为有效的 HTTP 文本。');
  }
  return Object.fromEntries(normalized);
}

export function normalizeProvider(input, previous) {
  const name = field(input.name, '连接名称', 80, { required: true });
  const format = input.format;
  if (!formats.includes(format)) throw new InputError('请选择接口格式。');
  const endpoint = field(input.endpoint, 'API 地址', 3500, { required: true });
  const model = field(input.model, '模型 ID', 180, { required: format !== 'custom' });
  const { defaultSeconds, minSeconds, maxSeconds } = providerTimeout;
  const timeoutSeconds = input.timeoutSeconds ?? previous?.timeoutSeconds ?? defaultSeconds;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < minSeconds || timeoutSeconds > maxSeconds) {
    throw new InputError(`请求超时应为 ${minSeconds} 到 ${maxSeconds} 秒之间的整数。`);
  }
  const reasoningEffort = format === 'openai' ? input.reasoningEffort ?? previous?.reasoningEffort ?? '' : '';
  if (reasoningEffort !== '' && !openAiReasoningEfforts.includes(reasoningEffort)) {
    throw new InputError('请选择有效的推理强度。');
  }
  const entered = field(input.apiKey, 'API 密钥', 8000);
  const preview = { model, apiKey: '', prompt: '', system: '', messages: [], temperature: 0.7 };
  const destination = new URL(endpointFor(endpoint, preview));
  const canReuse = previous?.apiKey && previous.format === format
    && new URL(endpointFor(previous.endpoint, preview)).origin === destination.origin;
  const apiKey = input.clearKey === true ? '' : entered || (canReuse ? previous.apiKey : '');
  const headers = normalizeHeaders(input.headers);
  const method = format === 'custom' ? input.method : 'POST';
  if (!methods.includes(method)) throw new InputError('请选择 HTTP 方法。');
  const body = format === 'custom' && method !== 'GET'
    ? field(input.body, 'JSON 请求体', 60_000, { trim: false })
    : '';
  if (body.trim()) {
    try {
      JSON.parse(body);
    } catch {
      throw new InputError('请求体应为有效的 JSON，模板变量需要放在引号内。');
    }
  }
  const responsePath = format === 'custom' ? field(input.responsePath, '响应路径', 250) : '';
  if (responsePath && !/^\$?\.?(?:[\w-]+|\[\d+\])(?:\.[\w-]+|\[\d+\])*$/.test(responsePath)) {
    throw new InputError('响应路径应类似 data.text 或 choices[0].message.content。');
  }
  return { name, format, endpoint, model, timeoutSeconds, reasoningEffort, apiKey, headers, method, body, responsePath };
}

function templateText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function substitute(value, variables) {
  if (Array.isArray(value)) return value.map((item) => substitute(item, variables));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, variables)]));
  }
  if (typeof value !== 'string') return value;
  const match = exactTemplate.exec(value);
  if (match) return variables[match[1]];
  return value.replace(template, (_, key) => templateText(variables[key]));
}

// 消息 content 可为文本，或 [{type:'text',text},{type:'image',dataUrl}]（视觉识别）。
function imageParts(content) {
  if (!Array.isArray(content)) return null;
  const text = content.filter((p) => p?.type === 'text').map((p) => p.text).join('\n');
  const images = content.filter((p) => p?.type === 'image' && typeof p.dataUrl === 'string');
  return images.length ? { text, images } : null;
}
function openAiContent(content) {
  const parts = imageParts(content);
  if (!parts) return content;
  return [{ type: 'text', text: parts.text },
    ...parts.images.map((p) => ({ type: 'image_url', image_url: { url: p.dataUrl } }))];
}
function anthropicContent(content) {
  const parts = imageParts(content);
  if (!parts) return content;
  return [...parts.images.map((p) => {
    const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(p.dataUrl);
    return { type: 'image', source: { type: 'base64', media_type: m?.[1] ?? 'image/jpeg', data: m?.[2] ?? '' } };
  }), { type: 'text', text: parts.text }];
}
function geminiParts(content) {
  const parts = imageParts(content);
  if (!parts) return [{ text: content }];
  return [{ text: parts.text }, ...parts.images.map((p) => {
    const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(p.dataUrl);
    return { inlineData: { mimeType: m?.[1] ?? 'image/jpeg', data: m?.[2] ?? '' } };
  })];
}
function buildRequest(provider, context, timeoutSeconds) {
  const { apiKey, model, format } = provider;
  const { system, messages, temperature } = context;
  const variables = { apiKey, model, system, messages, temperature, prompt: Array.isArray(messages.at(-1).content) ? messages.at(-1).content.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : messages.at(-1).content };
  const url = endpointFor(provider.endpoint, variables);
  let body;
  const headers = new Headers({ 'content-type': 'application/json' });
  if (format === 'openai') {
    if (apiKey) headers.set('Authorization', 'Bearer ' + apiKey);
    const mapped = messages.map((m) => ({ ...m, content: openAiContent(m.content) }));
    const chat = system ? [{ role: 'system', content: system }, ...mapped] : mapped;
    body = { model, messages: chat, stream: false };
    if (provider.reasoningEffort) body.reasoning_effort = provider.reasoningEffort;
  } else if (format === 'anthropic') {
    if (apiKey) headers.set('x-api-key', apiKey);
    headers.set('anthropic-version', '2023-06-01');
    body = { model, messages: messages.map((m) => ({ ...m, content: anthropicContent(m.content) })), max_tokens: 4096 };
    if (system) body.system = system;
  } else if (format === 'gemini') {
    if (apiKey) headers.set('x-goog-api-key', apiKey);
    body = {
      contents: messages.map(({ role, content }) => ({
        role: role === 'assistant' ? 'model' : 'user',
        parts: geminiParts(content),
      })),
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (temperature != null) body.generationConfig = { temperature };
  } else {
    if (apiKey) headers.set('Authorization', 'Bearer ' + apiKey);
    if (provider.body.trim()) body = substitute(JSON.parse(provider.body), variables);
  }
  if (['openai', 'anthropic'].includes(format) && temperature != null) body.temperature = temperature;
  for (const [name, value] of Object.entries(provider.headers)) {
    headers.set(name, value.replace(template, (_, key) => templateText(variables[key])));
  }
  return {
    url,
    options: {
      method: provider.method,
      headers,
      body: provider.method === 'GET' || body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    },
  };
}

export async function readResponse(response, maxBytes = maxResponseBytes) {
  if (!response.body) return '';
  const decoder = new TextDecoder();
  const pieces = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new InputError('服务返回的内容过长。', 502);
    pieces.push(decoder.decode(chunk, { stream: true }));
  }
  pieces.push(decoder.decode());
  return pieces.join('');
}

function valueAt(object, path) {
  const segments = path.replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  return segments.reduce((value, key) => {
    if (value == null || !Object.hasOwn(value, key)) return undefined;
    return value[key];
  }, object);
}

function extractResult(raw, provider) {
  let response;
  try {
    response = JSON.parse(raw);
  } catch {
    if (provider.format === 'custom' && !provider.responsePath && raw.trim()) return raw;
    throw new InputError('服务响应不是有效的 JSON，请检查接口格式。', 502);
  }
  let result;
  if (provider.format === 'custom') {
    result = provider.responsePath ? valueAt(response, provider.responsePath) : response;
  } else if (provider.format === 'openai') {
    const choice = response?.choices?.[0];
    result = choice?.message?.content ?? choice?.text;
    if (Array.isArray(result)) result = result.map((part) => part?.text ?? '').join('\n');
  } else if (provider.format === 'anthropic') {
    result = Array.isArray(response?.content)
      ? response.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
      : undefined;
  } else {
    const parts = response?.candidates?.[0]?.content?.parts;
    result = Array.isArray(parts) ? parts.filter((part) => part && !part.thought).map((part) => part.text ?? '').join('\n') : undefined;
  }
  if (result == null || (typeof result === 'string' && !result.trim())) {
    throw new InputError(provider.responsePath ? '响应中找不到指定路径的内容。' : '模型响应中没有文本内容。', 502);
  }
  return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
}

export async function callProvider(provider, context, request = fetch) {
  const timeoutSeconds = provider.timeoutSeconds ?? providerTimeout.defaultSeconds;
  try {
    const { url, options } = buildRequest(provider, context, timeoutSeconds);
    const response = await request(url, options);
    if (!response.ok) {
      await response.body?.cancel();
      const tip = {
        401: '请检查 API 密钥。',
        403: '请检查密钥和模型访问权限。',
        404: '请检查 API 地址和模型 ID。',
        429: '请检查额度或稍后重试。',
      }[response.status] ?? '请检查连接配置或服务状态。';
      throw new InputError('模型服务返回 HTTP ' + response.status + '。' + tip, 502);
    }
    return extractResult(await readResponse(response), provider);
  } catch (error) {
    if (error instanceof InputError) throw error;
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      throw new InputError(`模型响应超时（${timeoutSeconds} 秒）。请重试，或在 API 连接中调整超时。`, 504);
    }
    throw new InputError('无法连接到模型服务，请检查地址、请求头和网络。', 502);
  }
}
