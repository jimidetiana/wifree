import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { settingsFor, defaultDirectory, directoryRequestUrl, loadPools, chatPlan, parseReply, sendChat } from '../public/services.js';
import { cartSummary, loadShop } from '../public/shop.js';
import { demoPublicHome, demoRides, demoVideos, normalizePublicHome, normalizeRides, normalizeVideos, platformConnection, validateHangzhouRide } from '../public/features.js';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const client = readFileSync(new URL('../public/workstation.js', import.meta.url), 'utf8');
const station = 'https://desk.test/mobile';

test('五页和底部导航一一对应，仅对话默认可见，设置与个人入口齐全', () => {
  const tabs = [['chat', '对话'], ['pools', '池子'], ['shop', '店铺'], ['rides', '出行'], ['mine', '我的']];
  const sections = [...html.matchAll(/<section class="page" id="([^"]+)" aria-label="([^"]+)"( hidden)?>/g)];
  assert.deepEqual(sections.map(m => [m[1], m[2]]), tabs);
  assert.deepEqual(sections.filter(m => !m[3]).map(m => m[1]), ['chat']);
  const nav = html.match(/<nav[^>]*>(.*?)<\/nav>/s)[1];
  // 底部导航：左对话右我的固定，中间为可滑动模块条（池子/店铺/出行等由 nav.js 渲染）
  const buttons = [...nav.matchAll(/<button id="nav(Chat|Mine)" aria-controls="([^"]+)"([^>]*)><svg>.*?<\/svg>([^<]+)/g)];
  assert.deepEqual(buttons.map(m => [m[2], m[4]]), [['chat', '对话'], ['mine', '我的']]);
  assert.deepEqual(buttons.filter(m => m[3].includes('aria-current="page"')).map(m => m[2]), ['chat']);
  assert.match(nav, /id="navViewport"/);
  assert.match(nav, /id="navTrack"/);
  assert.match(html, /id="navMenu"/);
  assert.match(html, /id="navLibrary"/);
  assert.deepEqual([...html.matchAll(/data-detail="([^"]+)"/g)].map(m => m[1]),
    ['记忆', '我的需求', '我的能力', '店铺管理', '展示页', '视频', '对外主页', '开发', '设置']);
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const field of ['station', 'directory', 'message', 'code', 'share', 'map', 'track']) assert.ok(ids.includes(field));
});

test('视频和对外主页入口、演示标注、默认关闭与隐私提示存在', () => {
  for (const text of ['视频', '对外主页', '演示']) assert.ok(html.includes(text), text);
  assert.match(client, /工作站网页管理视频或扫码连接抖音/);
  assert.match(client, /暂不支持在 App 内发布视频/);
  assert.match(client, /home\.enabled \? '已开启' : '默认关闭'/);
  assert.match(client, /展示地区只到区级/);
  assert.deepEqual(demoPublicHome(), { enabled: false, slug: 'xiaohe', visibility: '仅本人可见', agentTier: '社区助手' });
  assert.equal(demoVideos().length, 2);
  assert.equal(demoRides().length, 2);
});

test('视频、平台、主页和行程接口宽容解析，并保留明确状态', () => {
  assert.deepEqual(normalizeVideos({ items: [{ name: '短片', state: '草稿', platforms: { 抖音: '待发布' } }] }), [{ title: '短片', status: '草稿', platformStatus: '抖音：待发布' }]);
  assert.equal(platformConnection({ platforms: [{ id: 'douyin', installed: false }] }), '抖音未安装');
  assert.equal(platformConnection([{ name: '抖音', connected: true }]), '抖音已连接');
  assert.equal(normalizePublicHome({ data: { isEnabled: false, publicSlug: 'abc', scope: '区级', tier: '标准' } }).enabled, false);
  assert.equal(normalizeRides({ trips: [{ origin: '西湖', destination: '滨江', time: '明日' }] })[0].from, '西湖');
  assert.throws(() => normalizeVideos({ nope: true }), /视频列表格式/);
});

test('顺风车自由一口价，无每日次数和里程计价限制', () => {
  assert.equal(validateHangzhouRide({ amount: 999, seats: 2 }), '');
  assert.equal(validateHangzhouRide({ amount: 0 }), '');
  assert.match(validateHangzhouRide({ amount: -1 }), /一口价/);
  assert.match(validateHangzhouRide({ amount: 1, seats: 8 }), /座位数/);
});

test('本地对话、我的池子、共享条目、店铺、下单和个人资料有演示标注', () => {
  for (const text of ['演示模式', '消息仅在本机处理', '演示店铺', '演示下单', '不会提交订单或扣款', '移动端建设中']) {
    assert.ok(html.includes(text), text);
  }
  for (const title of ['我的池子', '共享条目', '购物车']) {
    assert.ok(html.includes(title + '<span class="badge demo">演示</span>'), title);
  assert.ok(html.includes('id="identityName">小禾</span>'));
  }
});

test('地址规范化，默认目录走代理，自定义目录保留前缀和查询，拒绝无效配置', () => {
  assert.deepEqual(settingsFor(), { station: '', directory: defaultDirectory, key: '' });
  assert.equal(directoryRequestUrl(settingsFor('', 'http://118.89.137.41:4187/?access=open').directory),
    '/api/directory-proxy?access=open');
  const settings = settingsFor('  ' + station + '/// ', 'https://directory.test/v1/?category=a');
  assert.equal(settings.station, station);
  assert.equal(directoryRequestUrl(settings.directory), 'https://directory.test/v1/api/directory/pools?category=a');
  assert.deepEqual(settingsFor(settings.station, settings.directory), settings);
  for (const address of ['ftp://example.test', 'https://user:pass@example.test', 'host', station + '#part']) {
    assert.throws(() => settingsFor(address), /工作站地址/);
    assert.throws(() => settingsFor('', address), /目录地址/);
  }
  assert.throws(() => settingsFor(station + '?a=b'), /查询参数/);
});

test('公开池拉取使用实际请求路径，区分空目录和格式错误', async t => {
  const pools = [{ name: '社区', region: '杭州', category: '互助', alive: false }];
  const values = [{ pools }, { pools: [] }, { pools: [{}] }, {}];
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push(url);
    assert.equal(options.credentials, 'omit');
    return Response.json(values.shift());
  });
  const custom = 'https://directory.test/api/directory/pools';
  assert.deepEqual(await loadPools(defaultDirectory), pools);
  assert.deepEqual(await loadPools(custom), []);
  assert.deepEqual(urls, ['/api/directory-proxy', custom]);
  await assert.rejects(loadPools(custom), /池子列表/);
  await assert.rejects(loadPools(custom), /池子列表/);
});

test('未配置地址时对话明确走演示，店铺使用演示数据，两者都不触网', async t => {
  const network = t.mock.method(globalThis, 'fetch', assert.fail);
  const plan = chatPlan({}, '怎么共享位置？');
  assert.equal(plan.demo, true);
  assert.match(plan.reply, /6 位加入码/);
  assert.deepEqual(await sendChat({}, '怎么共享位置？'), plan);
  const { products, enabled } = await loadShop({});
  assert.equal(enabled, true);
  assert.ok(products.some(p => p.cost && p.invoice));
  assert.ok(products.some(p => p.cost == null && !p.invoice));
  assert.equal(network.mock.callCount(), 0);
});

test('配置网址+密钥后经代理走 agents/run 轮询，错误不伪造演示回复', async t => {
  const cfg = { station, key: 'secret-key-123' };
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/station-proxy');
    const body = JSON.parse(options.body);
    seen.push([body.method, body.path]);
    assert.equal(body.station, station);
    assert.equal(body.key, 'secret-key-123');
    if (body.path === '/api/state') return Response.json({ agents: [{ id: 'a1', name: '助手', providerId: 'p1' }] });
    if (body.path === '/api/agents/a1/run') return Response.json({ id: 'r1', status: 'running' });
    if (body.path === '/api/runs/r1') return Response.json({ status: 'succeeded', output: '你好' });
    throw new Error('unexpected ' + body.path);
  });
  const result = await sendChat(cfg, '消息');
  assert.equal(result.demo, false);
  assert.equal(result.reply, '你好');
  assert.deepEqual(seen.map(([, path]) => path), ['/api/state', '/api/agents/a1/run', '/api/runs/r1']);
});

test('店铺读取网页同款接口，商品按分合计，打烊不读商品，错误不回退演示', async t => {
  const shop = { name: '工作站店铺', enabled: true };
  const items = [
    { kind: 'products', title: '茶', details: { priceCents: 123, stock: 4, productInfo: { cost: { totalCents: 0 }, invoice: { note: '电子票' } } } },
    { kind: 'products', title: '杯', details: { priceCents: 456 } },
    { kind: 'services', title: '维修' },
  ];
  const requests = [];
  const results = [shop, items, { enabled: false }, shop, null];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/station-proxy');
    const body = JSON.parse(options.body);
    requests.push([body.path, body.method]);
    return Response.json(results.shift());
  });
  const { products } = await loadShop({ station, key: 'secret-key-123' });
  assert.deepEqual(requests, [['/api/shop', 'GET'], ['/api/personal/products', 'GET']]);
  assert.equal(products.length, 2);
  assert.equal(products[0].cost, 0);
  assert.equal(products[0].invoice, '电子票');
  assert.equal(products[1].cost, null);
  assert.deepEqual(cartSummary(products, [3, 2]), { count: 5, total: 1281 });
  assert.deepEqual(cartSummary(products, [0, 0]), { count: 0, total: 0 });
  assert.deepEqual((await loadShop({ station, key: 'secret-key-123' })).products, []);
  assert.equal(requests.length, 3);
  await assert.rejects(loadShop({ station, key: 'secret-key-123' }), /商品列表/);
});

test('出行区分司机乘客双角色入口与专业打车分开', () => {
  for (const text of ['找车', '发布需求，等司机接单', '发布行程', '接单：搜索乘客需求', '专业打车']) {
    assert.ok(html.includes(text), text);
  }
  assert.match(client, /wifree\.rides\.role/);
  assert.match(client, /\/api\/rides\/requests\/search/);
  assert.match(client, /role: 'passenger'/);
  assert.match(client, /role: 'driver'/);
});

test('第一次点出行才选默认视图，出行页无大块切换，我的小入口改视图', () => {
  for (const text of ['这次出行，先做什么？', 'entryPassenger', 'entryDriver', '先跳过，先看找车', 'mineRoleToggle', '出行默认视图', '改看发布行程']) {
    assert.ok(html.includes(text), text);
  }
  // 出行页内不能再有乘客/司机大块切换
  assert.ok(!html.includes('id="rolePassenger"'));
  assert.ok(!html.includes('id="roleDriver"'));
  assert.ok(!html.includes('mineRolePassenger'));
  assert.match(client, /wifree\.entry\.roleChosen/);
  // 身份弹窗只在进入出行页时触发，打开 App 不弹
  assert.match(client, /id === 'rides'[\s\S]*entryRole.*showModal/);
  assert.ok(!/applyRideRole\(\);\s*\/\/[^\n]*\nif \(!entryRoleChosen/.test(client));
  assert.match(client, /chooseEntryRole\('passenger'\)/);
  // 首页问候中性：不以乘客/司机定义用户，身份只在出行功能内
  assert.ok(!client.includes('司机师傅'));
  assert.ok(!client.includes('司机模式') && !client.includes('乘客模式'));
  assert.match(client, /renderGreeting/);
  assert.match(client, /profile\.displayName \|\| profile\.name/);
  // 顺风车/专业打车小切换保留
  assert.ok(html.includes('serviceCarpool') && html.includes('servicePro'));
});

test('对话回复剥工具JSON并提取表单卡片', () => {
  const card = { type: 'ride-form', draftId: 'x', fields: {}, missing: [] };
  const parsed = parseReply('**填好了**\n[[WIFREE_FORM_CARD]]' + JSON.stringify(card));
  assert.equal(parsed.text, '**填好了**');
  assert.equal(parsed.formCard.draftId, 'x');
  const leaked = parseReply('{"tool":"workstation_tool","arguments":{"name":"list_rides","args":{}}}');
  assert.doesNotMatch(leaked.text, /workstation_tool/);
  assert.match(client, /renderMarkdown/);
  assert.match(html, /id="rideFormCard"/);
});
