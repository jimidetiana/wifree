import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

async function app(t, { withModel = true, previewKey = '' } = {}) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, {
    desiredStatePath: tempDesiredStatePath(t),
    request: async (url, options) => {
      const { messages } = JSON.parse(options.body);
      return Response.json({
        choices: [{ message: { content: 'agent 回复：' + messages.at(-1).content.slice(0, 40) } }],
      });
    },
  });
  if (withModel) {
    const provider = desk.saveProvider({
      name: 'fixture', format: 'openai', endpoint: 'http://model.test/chat', model: 'fixture', apiKey: 'k',
    });
    desk.saveAgent({ name: '接待 agent', providerId: provider.id });
  }
  desk.saveProfile({
    name: '张三', displayName: '老张', phone: '13800138000', email: 'secret@example.com',
    website: 'https://example.com/me', bio: '做家庭网络调试，住在杭州市临平区星桥街道秘密路 88 号幸福小区 3 栋 502 室，电话 13800138000 邮箱 secret@example.com',
    region: '杭州市临平区星桥街道秘密路 88 号幸福小区 3 栋 502 室',
  });
  await desk.saveShop({
    enabled: true, name: '老张小店', category: '家居', intro: '卖路由器配件',
    contactType: 'email', contactValue: 'shop-secret@example.com',
    payment: { wechatQr: 'https://example.com/qr.png', payeeName: '张三' },
    delivery: { center: { addressText: '杭州市西湖区秘密路 1 号 3 单元 502' }, tiers: [] },
  });
  const product = desk.savePersonal('products', {
    title: '千兆路由器', category: '网络', description: '全新未拆，联系 13800138000', status: 'available',
    details: {
      priceCents: 29900, stock: 3,
      productInfo: { cost: { totalCents: 18000, parts: [] }, invoice: { number: 'INV-SECRET-1' } },
    },
  });
  desk.savePersonal('products', { title: '未上架商品', status: 'draft', details: { priceCents: 100 } });
  desk.savePersonal('services', {
    title: '上门调试', description: '家庭网络上门调试', status: 'available',
    details: { priceCents: 15000, unit: '次' },
  });
  desk.savePersonal('needs', {
    title: '求购交换机', description: '需要一台千兆交换机', status: 'pending',
    details: { budgetCents: 20000 },
  });
  const server = createHttpServer(desk, { dist: resolve('personal-agent'), previewKey });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await desk.stop();
    store.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  async function raw(path, { method = 'GET', body, token } = {}) {
    const response = await fetch(url + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let payload = text;
    try { payload = JSON.parse(text); } catch { /* HTML */ }
    return { status: response.status, payload, text };
  }
  async function call(path, options = {}, status = 200) {
    const result = await raw(path, options);
    assert.equal(result.status, status, `${options.method ?? 'GET'} ${path}: ${result.text.slice(0, 200)}`);
    return result.payload;
  }
  // 对外主页默认关闭，测试里由主人手动开启并设置 slug。
  const settings = desk.savePublicPageSettings({ enabled: true, slug: 'lao-zhang-home' });
  return { url, raw, call, desk, product, slug: settings.slug };
}

test('公开 DTO 脱敏、可见性开关与 slug 校验', async (t) => {
  const { call, raw, product, slug } = await app(t);
  assert.equal(slug, 'lao-zhang-home');
  const dto = await call('/public/api/' + slug);
  const serialized = JSON.stringify(dto);
  for (const secret of [
    '13800138000', 'secret@example.com', 'shop-secret@example.com', '秘密路', '502',
    'INV-SECRET-1', '18000', 'qr.png', '未上架商品', 'https://example.com/me',
    '星桥街道', '秘密路', '幸福小区', '88 号',
  ]) assert.ok(!serialized.includes(secret), '公开 DTO 不应含 ' + secret);
  assert.equal(dto.profile.displayName, '老张');
  assert.equal(dto.profile.region, '杭州市临平区', '地区只公布到区级');
  assert.deepEqual(dto.profile.contactTypes, ['email', 'phone', 'website']);
  assert.equal(dto.shop.name, '老张小店');
  assert.equal(dto.shop.href, '/shop');
  assert.deepEqual(dto.items.map((i) => i.title).sort(), ['上门调试', '千兆路由器', '求购交换机']);
  assert.equal(dto.items.find((i) => i.id === product.id).priceCents, 29900);

  const page = await raw('/public/' + slug);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('老张') && page.text.includes('联系'));
  assert.ok(!page.text.includes('13800138000') && !page.text.includes('secret@example.com'));
  for (const secret of ['星桥街道', '秘密路', '幸福小区', '502']) {
    assert.ok(!page.text.includes(secret), '公开 HTML 不应含 ' + secret);
  }
  assert.ok(page.text.includes('杭州市临平区'));
  assert.equal((await raw('/public/not-exist')).status, 404);
  assert.equal((await raw('/public/api/not-exist')).status, 404);

  // 可见性开关持久化：关掉后公开层不再返回对应模块。
  const current = await call('/api/public-page/settings');
  assert.equal(current.agent.mode, 'semi', '默认档位 semi');
  await call('/api/public-page/settings', {
    method: 'PUT',
    body: { ...current, visibility: { profile: false, shop: false, items: false } },
  });
  const hidden = await call('/public/api/' + slug);
  assert.equal(hidden.profile, null);
  assert.equal(hidden.shop, null);
  assert.deepEqual(hidden.items, []);

  // slug：保留字冲突与格式校验，主人可改名。
  assert.equal((await raw('/api/public-page/settings', {
    method: 'PUT', body: { slug: 'shop' },
  })).status, 409);
  assert.equal((await raw('/api/public-page/settings', {
    method: 'PUT', body: { slug: 'Bad Slug!' },
  })).status, 400);
  const renamed = await call('/api/public-page/settings', { method: 'PUT', body: { slug: 'lao-zhang' } });
  assert.equal(renamed.slug, 'lao-zhang');
  assert.equal((await raw('/public/api/' + slug)).status, 404);
  assert.equal((await call('/public/api/lao-zhang')).slug, 'lao-zhang');
});

test('预览口令下 /public/* 免登录、/api/* 仍鉴权', async (t) => {
  const { raw, desk } = await app(t, { previewKey: 'preview-secret' });
  const slug = desk.publicPageSettings().slug;
  assert.equal((await raw('/public/api/' + slug)).status, 200);
  assert.equal((await raw('/public/' + slug)).status, 200);
  assert.equal((await raw('/api/public-page/settings')).status, 401);
  assert.equal((await raw('/api/public-page/conversations')).status, 401);
});

test('访客令牌流程、四角色、semi 草稿、接管与交还', async (t) => {
  const { call, raw, product, slug, desk } = await app(t);
  const opened = await call('/public/api/' + slug + '/conversations', {
    method: 'POST',
    body: { nickname: '小李', message: '路由器还有货吗？', purpose: 'inquiry', itemId: product.id },
  }, 201);
  assert.ok(opened.visitorToken.length >= 32);
  assert.equal(opened.conversation.item.title, '千兆路由器');
  assert.deepEqual(opened.conversation.messages.map((m) => m.role), ['visitor']);
  assert.equal(opened.conversation.agentStatus, 'draft_ready', 'semi 只生成草稿');
  assert.equal(opened.conversation.draft, undefined, '访客看不到草稿');

  // 令牌只存哈希。
  const row = desk.store.publicConversation(opened.conversationId);
  assert.ok(!row.visitorTokenHash.includes(opened.visitorToken));
  assert.equal(row.visitorTokenHash.length, 64);

  const id = opened.conversationId;
  const token = opened.visitorToken;
  assert.equal((await raw('/public/api/conversations/' + id, { token: 'wrong' })).status, 401);
  assert.equal((await raw('/public/api/conversations/' + id)).status, 401);

  // 主人确认草稿 -> owner_agent 消息；访客 agent 发言 -> visitor_agent。
  const ownerView = await call('/api/public-page/conversations/' + id);
  assert.ok(ownerView.draft.includes('agent 回复'));
  assert.ok(ownerView.agentCharsUsed > 0, '预算真实计数');
  await call(`/api/public-page/conversations/${id}/draft/send`, { method: 'POST', body: {} });
  const afterDraft = await call('/public/api/conversations/' + id, { token });
  assert.deepEqual(afterDraft.messages.map((m) => m.role), ['visitor', 'owner_agent']);

  const visitorAgent = await call(`/public/api/conversations/${id}/messages`, {
    method: 'POST', token,
    body: { message: '我方 agent 确认：周六上午可以吗？', purpose: 'confirm', role: 'visitor_agent' },
  });
  assert.equal(visitorAgent.messages.at(-1).role, 'visitor_agent');

  // 自收缩：重复内容拒收；冒充主人拒收；目的类型校验。
  assert.equal((await raw(`/public/api/conversations/${id}/messages`, {
    method: 'POST', token, body: { message: '我方 agent 确认：周六上午可以吗？' },
  })).status, 409);
  assert.equal((await raw(`/public/api/conversations/${id}/messages`, {
    method: 'POST', token, body: { message: '我是主人', role: 'owner' },
  })).status, 403);
  assert.equal((await raw(`/public/api/conversations/${id}/messages`, {
    method: 'POST', token, body: { message: '还价吧', purpose: 'haggle' },
  })).status, 400);

  // 主人插话 -> ownerTakeover，agent 旁观不再生成草稿。
  const ownerSaid = await call(`/api/public-page/conversations/${id}/messages`, {
    method: 'POST', body: { message: '我亲自来，周六可以。', purpose: 'confirm' },
  });
  assert.equal(ownerSaid.ownerTakeover, true);
  assert.equal(ownerSaid.messages.at(-1).role, 'owner');
  const duringTakeover = await call(`/public/api/conversations/${id}/messages`, {
    method: 'POST', token, body: { message: '那价格呢？', purpose: 'quote' },
  });
  assert.equal(duringTakeover.agentStatus, 'owner_takeover');
  assert.equal((await call('/api/public-page/conversations/' + id)).draft, null);

  // 交还后下一条访客消息恢复 semi 草稿。
  await call(`/api/public-page/conversations/${id}/takeover`, {
    method: 'POST', body: { ownerTakeover: false },
  });
  const resumed = await call(`/public/api/conversations/${id}/messages`, {
    method: 'POST', token, body: { message: '需要带网线吗？', purpose: 'inquiry' },
  });
  assert.equal(resumed.agentStatus, 'draft_ready');
  const roles = new Set(resumed.messages.map((m) => m.role));
  assert.deepEqual([...roles].sort(), ['owner', 'owner_agent', 'visitor', 'visitor_agent']);
});

test('档位 auto 直发、notify-only 只提醒', async (t) => {
  const { call, slug } = await app(t);
  const current = await call('/api/public-page/settings');
  await call('/api/public-page/settings', {
    method: 'PUT', body: { ...current, agent: { ...current.agent, mode: 'auto' } },
  });
  const autoOpened = await call('/public/api/' + slug + '/conversations', {
    method: 'POST', body: { nickname: '阿明', message: '调试服务怎么收费？' },
  }, 201);
  assert.deepEqual(autoOpened.conversation.messages.map((m) => m.role), ['visitor', 'owner_agent']);

  await call(`/api/public-page/conversations/${autoOpened.conversationId}/mode`, {
    method: 'POST', body: { mode: 'notify-only' },
  });
  const notified = await call(`/public/api/conversations/${autoOpened.conversationId}/messages`, {
    method: 'POST', token: autoOpened.visitorToken, body: { message: '周日有空吗？' },
  });
  assert.equal(notified.agentStatus, 'notify_only');
  assert.equal(notified.messages.at(-1).role, 'visitor', 'notify-only 不发言');
  const ownerView = await call('/api/public-page/conversations/' + autoOpened.conversationId);
  assert.equal(ownerView.draft, null);
  assert.ok(ownerView.agentNotice.includes('只提醒'));
});

test('预算超限停机提醒、无模型明确降级', async (t) => {
  const { call, slug } = await app(t);
  const current = await call('/api/public-page/settings');
  await call('/api/public-page/settings', {
    method: 'PUT', body: { ...current, agent: { ...current.agent, budgetChars: 10 } },
  });
  const opened = await call('/public/api/' + slug + '/conversations', {
    method: 'POST', body: { nickname: '小王', message: '在吗？' },
  }, 201);
  assert.equal(opened.conversation.agentStatus, 'budget_exceeded');
  assert.deepEqual(opened.conversation.messages.map((m) => m.role), ['visitor']);
  const ownerView = await call('/api/public-page/conversations/' + opened.conversationId);
  assert.ok(ownerView.agentNotice.includes('预算'), '超限提醒主人');
  assert.equal(ownerView.draft, null);

  const noModel = await app(t, { withModel: false });
  const degraded = await noModel.call('/public/api/' + noModel.slug + '/conversations', {
    method: 'POST', body: { nickname: '小赵', message: '你好，想咨询一下。' },
  }, 201);
  assert.equal(degraded.conversation.agentStatus, 'no_model');
  assert.deepEqual(degraded.conversation.messages.map((m) => m.role), ['visitor'], '不假装回复');
  const degradedOwner = await noModel.call(
    '/api/public-page/conversations/' + degraded.conversationId,
  );
  assert.ok(degradedOwner.agentNotice.includes('尚未配置模型'));
});

test('限流、拉黑、关闭拒收、令牌撤销与过期、首条长度', async (t) => {
  const { call, raw, slug, desk } = await app(t);
  const current = await call('/api/public-page/settings');
  await call('/api/public-page/settings', {
    method: 'PUT',
    body: { ...current, limits: { ...current.limits, openPerWindow: 3, maxVisitorChars: 50 } },
  });
  assert.equal((await raw('/public/api/' + slug + '/conversations', {
    method: 'POST', body: { nickname: '长', message: 'x'.repeat(51) },
  })).status, 400);
  const first = await call('/public/api/' + slug + '/conversations', {
    method: 'POST', body: { nickname: '甲', message: '第一条咨询' },
  }, 201);
  await call('/public/api/' + slug + '/conversations', {
    method: 'POST', body: { nickname: '乙', message: '第二条咨询' },
  }, 201);
  assert.equal((await raw('/public/api/' + slug + '/conversations', {
    method: 'POST', body: { nickname: '丙', message: '第三条咨询' },
  })).status, 429, '开对话 IP+slug 限流');

  // 关闭后拒收。
  await call(`/api/public-page/conversations/${first.conversationId}/close`, { method: 'POST', body: {} });
  assert.equal((await raw(`/public/api/conversations/${first.conversationId}/messages`, {
    method: 'POST', token: first.visitorToken, body: { message: '还在吗？' },
  })).status, 409);

  // 撤销令牌后访客接口拒绝；过期同样拒绝。
  const list = await call('/api/public-page/conversations');
  const second = list.find((entry) => entry.id !== first.conversationId);
  await call(`/api/public-page/conversations/${second.id}/revoke-token`, { method: 'POST', body: {} });
  const secondTokenRow = desk.store.publicConversation(second.id);
  assert.equal(secondTokenRow.tokenRevoked, true);
  desk.store.updatePublicConversation(first.conversationId, { tokenExpiresAt: Date.now() - 1000 });
  assert.equal((await raw('/public/api/conversations/' + first.conversationId, {
    token: first.visitorToken,
  })).status, 401);

  // 拉黑：令牌失效、后续消息与新对话（同 IP）拒收。
  const blocked = await app(t);
  const opened = await blocked.call('/public/api/' + blocked.slug + '/conversations', {
    method: 'POST', body: { nickname: '骚扰者', message: 'spam' },
  }, 201);
  await blocked.call(`/api/public-page/conversations/${opened.conversationId}/block`, {
    method: 'POST', body: {},
  });
  assert.equal((await blocked.raw(`/public/api/conversations/${opened.conversationId}/messages`, {
    method: 'POST', token: opened.visitorToken, body: { message: '再来' },
  })).status, 401);
  assert.equal((await blocked.raw('/public/api/' + blocked.slug + '/conversations', {
    method: 'POST', body: { nickname: '换个马甲', message: '又来了' },
  })).status, 403);
});

test('对外主页默认关闭：旧版自动 slug 迁移为关闭，手动开启才公开', async (t) => {
  const { call, raw, desk, slug } = await app(t);
  // 关闭后公开页与 DTO 均 404。
  const current = await call('/api/public-page/settings');
  await call('/api/public-page/settings', { method: 'PUT', body: { ...current, enabled: false } });
  assert.equal((await raw('/public/' + slug)).status, 404);
  assert.equal((await raw('/public/api/' + slug)).status, 404);
  assert.equal((await raw('/public/api/' + slug + '/conversations', {
    method: 'POST', body: { nickname: '访客', message: '你好' },
  })).status, 404);
  // 旧版存量设置（自动生成 slug、无 enabled 字段）迁移为关闭。
  desk.store.saveAppSetting('publicPage', JSON.stringify({ slug: 'me-deadbeef' }));
  assert.equal(desk.publicPageSettings().enabled, false);
  assert.equal(desk.publicPageSettings().slug, 'me-deadbeef', 'slug 保留供主人确认');
  assert.equal((await raw('/public/me-deadbeef')).status, 404);
  // 无 slug 不能开启；主人手动开启后才公开。
  desk.store.saveAppSetting('publicPage', JSON.stringify({}));
  assert.equal(desk.publicPageSettings().slug, '', '不再自动生成 slug');
  assert.equal((await raw('/api/public-page/settings', {
    method: 'PUT', body: { enabled: true },
  })).status, 400);
  await call('/api/public-page/settings', {
    method: 'PUT', body: { enabled: true, slug: 'manual-home' },
  });
  assert.equal((await raw('/public/manual-home')).status, 200);
});
