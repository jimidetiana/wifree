import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callProvider, normalizeProvider, readResponse } from '../personal-agent/server/modules/providers/index.js';
import { InputError, field, httpUrl, jsonObject } from '@wifree/shared/validation.js';
import { normalizeWebhook, sendWebhook } from '../personal-agent/server/modules/schedules/index.js';

const context = {
  system: '用中文回答。',
  messages: [{ role: 'user', content: '你好 & 等等' }, { role: 'assistant', content: '嗨' }, { role: 'user', content: '现在？' }],
  temperature: 0.3,
};
const base = { name: '测试连接', model: 'sample-v1', endpoint: 'https://model.test/path', apiKey: 'fixture-api-key', method: 'POST' };

test('checks fields, JSON objects, and HTTP-only URLs', () => {
  assert.equal(field(' hello ', '名称', 12), 'hello');
  assert.equal(field(' hello ', '名称', 12, { trim: false }), ' hello ');
  assert.throws(() => field(1, '名称', 5), /文本/);
  assert.throws(() => field(null, '名称', 5, { required: true }), /填写/);
  assert.throws(() => field('六六六', '名称', 2), /不能超过/);
  assert.equal(httpUrl('https://model.test/foo').pathname, '/foo');
  for (const invalid of ['not-url', 'file:///secret', 'http://u:p@model.test', 'http://model.test/#xyz']) {
    assert.throws(() => httpUrl(invalid), InputError);
  }
  assert.deepEqual(jsonObject('', '请求头'), {});
  assert.deepEqual(jsonObject('{"test": "hello"}', '请求头'), { test: 'hello' });
  for (const invalid of ['{x', '[]', true, 'null']) assert.throws(() => jsonObject(invalid, '请求头'), InputError);
});

test('preserves a saved API key for the same origin and format, with explicit removal', () => {
  const prior = normalizeProvider({ ...base, format: 'openai' });
  assert.equal(normalizeProvider({ ...prior, apiKey: '', endpoint: 'https://model.test/new' }, prior).apiKey, base.apiKey);
  assert.equal(normalizeProvider({ ...prior, apiKey: '', endpoint: 'https://other.test/path' }, prior).apiKey, '');
  assert.equal(normalizeProvider({ ...prior, apiKey: '', endpoint: 'http://model.test/path' }, prior).apiKey, '');
  assert.equal(normalizeProvider({ ...prior, apiKey: '', format: 'anthropic' }, prior).apiKey, '');
  assert.equal(normalizeProvider({ ...prior, clearKey: true }, prior).apiKey, '');
});

test('validates provider forms and custom templates', () => {
  const custom = { ...base, format: 'custom' };
  for (const [fields, message] of [
    [{ format: 'udp' }, /接口格式/],
    [{ endpoint: 'htps://model.test' }, /HTTP/],
    [{ endpoint: 'https://{{model}}.test' }, /固定/],
    [{ method: 'CONNECT' }, /HTTP 方法/],
    [{ body: '{"model": {{model}}}' }, /请求体/],
    [{ responsePath: 'bad[*]' }, /响应路径/],
    [{ headers: '{"X-Test": 3}' }, /请求头/],
    [{ headers: '{"X-Test": "a\\nb"}' }, /请求头/],
    [{ headers: 'x'.repeat(16_001) }, /16000/],
    [{ headers: Object.fromEntries(Array.from({ length: 31 }, (_, index) => ['x-i-' + index, 'x'])) }, /30 个/],
  ]) {
    assert.throws(() => normalizeProvider({ ...custom, ...fields }), message);
  }
  assert.equal(normalizeProvider({ ...custom, method: 'GET', body: 'invalid' }).body, '');
});

test('sends OpenAI-compatible requests with context, auth and text-part replies', async () => {
  const provider = normalizeProvider({ ...base, format: 'openai', headers: { 'X-Custom': 'model-{{model}}' } });
  const output = await callProvider(provider, context, async (url, options) => {
    assert.equal(url, base.endpoint);
    assert.equal(options.headers.get('authorization'), 'Bearer ' + base.apiKey);
    assert.equal(options.headers.get('x-custom'), 'model-sample-v1');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), {
      model: base.model,
      messages: [{ role: 'system', content: context.system }, ...context.messages],
      stream: false,
      temperature: 0.3,
    });
    return Response.json({ choices: [{ message: { content: [{ text: '第一句' }, { text: '第二句' }] } }] });
  });
  assert.equal(output, '第一句\n第二句');
});

test('validates provider timeouts and OpenAI reasoning settings', () => {
  const input = { ...base, format: 'openai' };
  const provider = normalizeProvider({ ...input, timeoutSeconds: 180, reasoningEffort: 'none' });
  assert.equal(normalizeProvider(input).timeoutSeconds, 45);
  assert.equal(normalizeProvider(input, provider).timeoutSeconds, 180);
  assert.equal(normalizeProvider(input, provider).reasoningEffort, 'none');
  assert.equal(normalizeProvider({ ...input, reasoningEffort: '' }, provider).reasoningEffort, '');
  assert.equal(normalizeProvider({ ...input, format: 'anthropic' }, provider).reasoningEffort, '');
  for (const timeoutSeconds of [5, 600]) {
    assert.equal(normalizeProvider({ ...input, timeoutSeconds }).timeoutSeconds, timeoutSeconds);
  }
  for (const timeoutSeconds of [4, 601, 5.5, '180', false]) {
    assert.throws(() => normalizeProvider({ ...input, timeoutSeconds }), /请求超时/);
  }
  assert.throws(() => normalizeProvider({ ...input, reasoningEffort: 'fast' }), /推理强度/);
});

test('uses the connection timeout and reports it when the model request aborts', async (t) => {
  const provider = normalizeProvider({ ...base, format: 'openai', timeoutSeconds: 180, reasoningEffort: 'none' });
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  await assert.rejects(callProvider(provider, context, async (_, { body, signal }) => {
    assert.equal(JSON.parse(body).reasoning_effort, 'none');
    assert.equal(signal, controller.signal);
    controller.abort(new DOMException('fixture', 'TimeoutError'));
    signal.throwIfAborted();
  }), { status: 504, message: /180 秒/ });
  assert.deepEqual(timeout.mock.calls[0].arguments, [180_000]);
  delete provider.timeoutSeconds;
  await callProvider(provider, context, async () => Response.json({ choices: [{ text: 'OK' }] }));
  assert.deepEqual(timeout.mock.calls[1].arguments, [45_000]);
});

test('maps Anthropic and Gemini formats to native messages and credentials', async () => {
  const anth = normalizeProvider({ ...base, format: 'anthropic' });
  assert.equal(await callProvider(anth, context, async (_, { headers, body }) => {
    assert.equal(headers.get('x-api-key'), base.apiKey);
    assert.equal(headers.get('anthropic-version'), '2023-06-01');
    assert.equal(headers.get('authorization'), null);
    assert.deepEqual(JSON.parse(body), { model: base.model, messages: context.messages, max_tokens: 4096, system: context.system, temperature: 0.3 });
    return Response.json({ content: [{ type: 'thinking', text: 'hidden' }, { type: 'text', text: 'Anthropic' }] });
  }), 'Anthropic');
  const gemini = normalizeProvider({ ...base, format: 'gemini', endpoint: 'https://model.test/models/{{model}}:generateContent' });
  assert.equal(await callProvider(gemini, context, async (url, { headers, body }) => {
    assert.equal(url, 'https://model.test/models/sample-v1:generateContent');
    assert.equal(headers.get('x-goog-api-key'), base.apiKey);
    assert.deepEqual(JSON.parse(body), {
      contents: context.messages.map(({ role, content }) => ({ role: role === 'assistant' ? 'model' : 'user', parts: [{ text: content }] })),
      systemInstruction: { parts: [{ text: context.system }] },
      generationConfig: { temperature: 0.3 },
    });
    return Response.json({ candidates: [{ content: { parts: [null, { thought: true, text: 'hidden' }, { text: 'Gemini' }] } }] });
  }), 'Gemini');
});

test('supports custom JSON bodies, typed template values, response paths and text endpoints', async () => {
  const record = {
    ...base, format: 'custom', method: 'PATCH', responsePath: '$.data.results[0].answer',
    headers: { 'X-API-Key': '{{apiKey}}', Authorization: '' },
    body: '{"history":"{{messages}}","params":["temp={{temperature}}","{{temperature}}",true],"prompt":"{{prompt}}","role":"{{system}}"}',
  };
  const provider = normalizeProvider(record);
  assert.equal(await callProvider(provider, context, async (_, { method, body, headers }) => {
    assert.equal(method, 'PATCH');
    assert.equal(headers.get('x-api-key'), base.apiKey);
    assert.equal(headers.get('authorization'), '');
    assert.deepEqual(JSON.parse(body), {
      history: context.messages, params: ['temp=0.3', 0.3, true], prompt: '现在？', role: context.system,
    });
    return Response.json({ data: { results: [{ answer: { text: '自定义响应' } }] } });
  }), '{\n  "text": "自定义响应"\n}');
  const get = normalizeProvider({ ...record, method: 'GET', endpoint: 'https://model.test/?q={{prompt}}', responsePath: '' });
  assert.equal(await callProvider(get, context, async (url, { body, method }) => {
    assert.equal(new URL(url).searchParams.get('q'), '现在？');
    assert.equal(method, 'GET');
    assert.equal(body, undefined);
    return new Response('收到。');
  }), '收到。');
  await assert.rejects(callProvider(provider, context, async () => Response.json({ data: {} })), /指定路径/);
});

test('surfaces bounded, redacted errors for upstream failures', async () => {
  const openai = normalizeProvider({ ...base, format: 'openai' });
  for (const status of [401, 403, 404, 429, 503]) {
    await assert.rejects(callProvider(openai, context, async () => new Response(base.apiKey, { status })),
      (error) => error.status === 502 && error.message.includes('HTTP ' + status) && !error.message.includes(base.apiKey));
  }
  await assert.rejects(callProvider(openai, context, async () => new Response('invalid JSON')), /有效的 JSON/);
  await assert.rejects(callProvider(openai, context, async () => Response.json({ choices: [] })), /没有文本/);
  await assert.rejects(callProvider(openai, context, async () => { throw new Error('sensitive details'); }), /无法连接/);
  await assert.rejects(callProvider(openai, context, async () => { throw new DOMException('fixture', 'TimeoutError'); }), { status: 504 });
  await assert.rejects(readResponse(new Response('abcdef'), 5), /内容过长/);
  assert.equal(await readResponse(new Response(null, { status: 204 })), '');
});

test('validates and preserves only the selected webhook URL', () => {
  const prior = normalizeWebhook({ enabled: true, channel: 'telegram', url: 'https://hook.test/telegram', chatId: '-42' });
  assert.equal(normalizeWebhook({ ...prior, url: '' }, prior).url, prior.url);
  assert.equal(normalizeWebhook({ ...prior, channel: 'generic', enabled: false, url: '' }, prior).url, '');
  assert.equal(normalizeWebhook({ ...prior, enabled: false, clearUrl: true }, prior).url, '');
  for (const [input, message] of [
    [{ channel: 'unknown' }, /渠道/],
    [{ enabled: true, channel: 'telegram', url: prior.url }, /Chat ID/],
    [{ enabled: true, channel: 'generic' }, /Webhook 地址/],
    [{ enabled: false, channel: 'generic', url: 'http://user:pass@hook.test' }, /用户名/],
  ]) assert.throws(() => normalizeWebhook(input), message);
});

test('sends the chosen webhook payload and checks acknowledgement', async () => {
  const notification = { title: '日报 · 已完成', message: '测试内容', runId: 'run-1', status: 'succeeded' };
  const text = '日报 · 已完成\n\n测试内容';
  const cases = [
    ['generic', notification, {}],
    ['wecom', { msgtype: 'text', text: { content: text } }, { errcode: 0 }],
    ['feishu', { msg_type: 'text', content: { text } }, { code: 0 }],
    ['telegram', { chat_id: '-42', text }, { ok: true }],
  ];
  for (const [channel, expected, reply] of cases) {
    const settings = normalizeWebhook({ channel, enabled: true, url: 'https://hook.test', chatId: '-42' });
    await sendWebhook(settings, notification, async (url, options) => {
      assert.equal(url, settings.url);
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), expected);
      return Response.json(reply);
    });
  }
  const settings = { channel: 'telegram', url: 'https://hook.test', enabled: true };
  await assert.rejects(sendWebhook({ ...settings, enabled: false }, notification), /先启用/);
  await assert.rejects(sendWebhook(settings, notification, async () => new Response('', { status: 404 })), /HTTP 404/);
  await assert.rejects(sendWebhook(settings, notification, async () => new Response('unexpected text')), /发送状态/);
  await assert.rejects(sendWebhook(settings, notification, async () => Response.json({ ok: false })), /拒绝/);
  await assert.rejects(sendWebhook(settings, notification, async () => { throw new Error(); }), /无法发送/);
});

test('vision image content maps to openai/anthropic/gemini formats', async () => {
  const image = 'data:image/jpeg;base64,aGVsbG8=';
  const ctx = { messages: [{ role: 'user', content: [{ type: 'text', text: '识别' }, { type: 'image', dataUrl: image }] }], temperature: 0 };
  const bodies = {};
  const fake = (format) => async (url, options) => {
    bodies[format] = JSON.parse(options.body);
    const payload = format === 'openai' ? { choices: [{ message: { content: '{}' } }] }
      : format === 'anthropic' ? { content: [{ type: 'text', text: '{}' }] }
        : { candidates: [{ content: { parts: [{ text: '{}' }] } }] };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  for (const format of ['openai', 'anthropic', 'gemini']) {
    await callProvider(normalizeProvider({ ...base, format }), ctx, fake(format));
  }
  assert.equal(bodies.openai.messages[0].content[1].image_url.url, image);
  assert.equal(bodies.anthropic.messages[0].content[0].source.data, 'aGVsbG8=');
  assert.equal(bodies.gemini.contents[0].parts[1].inlineData.data, 'aGVsbG8=');
});
