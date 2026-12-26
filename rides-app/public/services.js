export const defaultDirectory = 'http://118.89.137.41:4187/api/directory/pools';

function address(value, label) {
  let url;
  try { url = new URL(value); } catch { /* 统一给出中文提示 */ }
  if (!url || !/^https?:\/\//i.test(value) || url.username || url.password || value.includes('#')) {
    throw new Error(label + '需使用 http:// 或 https://，请勿包含账号、密码或锚点。');
  }
  return url;
}

export const defaultStation = '';

// 解析工作站配对二维码内容：{type:'wifree-pair', station, code}
export function parsePairingPayload(text) {
  let data;
  try { data = JSON.parse(String(text ?? '')); } catch { throw new Error('这不是 WiFree 配对二维码。'); }
  if (data?.type !== 'wifree-pair' || !data.station || !data.code) throw new Error('这不是 WiFree 配对二维码。');
  return { station: address(String(data.station), '工作站地址').href.replace(/\/+$/, ''), code: String(data.code).trim() };
}

// 用一次性配对码换长期令牌（经本站代理，配对码不落盘）。
export async function redeemPairing(station, code) {
  const base = address(String(station ?? '').trim(), '工作站地址').href.replace(/\/+$/, '');
  const data = await stationRequest(
    { station: base, key: '' }, 'POST', '/api/pairing/redeem',
    { code: String(code ?? '').trim(), deviceLabel: 'WiFree App' },
  );
  if (!data?.token) throw new Error('配对失败，工作站没有返回令牌。');
  return { station: data.station || base, token: data.token };
}

export function settingsFor(station = '', directory = '', key = '') {
  const base = station.trim() ? address(station.trim(), '工作站地址') : null;
  if (station.includes('?')) throw new Error('工作站地址不能包含查询参数。');
  const url = address(directory.trim() || defaultDirectory, '目录地址');
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (!url.pathname.endsWith('/api/directory/pools')) {
    url.pathname = url.pathname.replace(/\/$/, '') + '/api/directory/pools';
  }
  return { station: base ? base.href.replace(/\/+$/, '') : '', directory: url.href, key: String(key ?? '').trim() };
}

export function directoryRequestUrl(directory) {
  const url = new URL(directory);
  return url.origin + url.pathname === defaultDirectory ? '/api/directory-proxy' + url.search : url.href;
}

export async function requestJson(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000), ...options,
    });
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error('请求超时，请稍后重试。');
    throw new Error('无法连接，请检查网络、服务地址和跨域设置。');
  }
  if (!response.ok) {
    const hint = [401, 403].includes(response.status) ? '，请检查访问权限' : '';
    throw new Error('服务返回 HTTP ' + response.status + hint + '。');
  }
  try { return await response.json(); }
  catch { throw new Error('服务未返回有效的 JSON 数据。'); }
}

export async function loadPools(directory) {
  const data = await requestJson(directoryRequestUrl(directory), { credentials: 'omit' });
  if (!Array.isArray(data?.pools) || data.pools.some(pool => typeof pool?.name !== 'string')) {
    throw new Error('目录响应缺少有效的池子列表。');
  }
  return data.pools;
}

export function stationConnected(settings) {
  return Boolean(settings?.station && settings?.key);
}

// 工作站请求统一经本站服务端代理：密钥随单次请求透传注入，不下发给第三方、不回显。
export async function stationRequest(settings, method, path, payload, timeoutMs = 25000) {
  let response;
  try {
    response = await fetch('/api/station-proxy', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ station: settings.station, key: settings.key, method, path, payload }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(error.name === 'TimeoutError' ? '工作站请求超时，请稍后重试。' : '无法连接 App 服务，请检查网络。');
  }
  let data;
  try { data = await response.json(); } catch { throw new Error('工作站没有返回有效 JSON'); }
  if (!response.ok) throw new Error(data?.error || `工作站请求失败（${response.status}）`);
  return data;
}

// 演示分支只生成本地说明，不伪造查询结果或代办操作。
export function chatPlan(settings, message) {
  if (stationConnected(settings)) return { demo: false };
  let reply = '这条消息只留在当前页面。你可以试着问我关于池子、店铺或出行的问题，也可以在设置里填工作站网址和密钥来使用助手。';
  if (/池子|共享池|目录|邻里/.test(message)) reply = '打开「池子」，在公开池目录里按地区或名称查找。目录会显示每个池子的在线状态。';
  else if (/店铺|商品|购物车|成本|发票|配送/.test(message)) reply = '在「店铺」里，每件商品下方都有成本价和发票说明。可以加到购物车试算合计，演示下单不会产生订单。';
  else if (/出行|位置|行程|房间|同行/.test(message)) reply = '打开「出行」创建房间，私下把 6 位加入码告诉同行人。可以选「模拟位置」体验。双方都点「开始共享」后才能看到彼此的位置。';
  else if (/工作站|设置|助手/.test(message)) reply = '在「我的 → 设置」填写工作站网址和密钥并保存。之后的新消息会发往该工作站。';
  return { demo: true, reply };
}

// 对话回复解析：剥掉工具 JSON 泄漏，提取表单卡片标记。
export function parseReply(reply) {
  let text = String(reply ?? '');
  let formCard = null;
  const marker = text.indexOf('[[WIFREE_FORM_CARD]]');
  if (marker >= 0) {
    try { formCard = JSON.parse(text.slice(marker + 20).trim()); } catch { formCard = null; }
    text = text.slice(0, marker);
  }
  text = text.replace(/\{"tool"\s*:\s*"workstation_tool"[\s\S]*?\}\}\}/g, '')
    .replace(/<invoke name="workstation_tool">[\s\S]*?<\/invoke>/g, '').trim();
  return { text: text || (formCard ? '表单已填好，弹窗核对后一键发布。' : ''), formCard };
}

export async function sendChat(settings, message) {
  const plan = chatPlan(settings, message);
  if (plan.demo) return plan;
  const state = await stationRequest(settings, 'GET', '/api/state');
  const agents = Array.isArray(state?.agents) ? state.agents : [];
  const agent = agents.find(a => a?.providerId) || agents[0];
  if (!agent) throw new Error('工作站还没有配置助手，请先在工作站网页创建。');
  const run = await stationRequest(settings, 'POST', `/api/agents/${agent.id}/run`, { prompt: message, chat: true });
  if (!run?.id) throw new Error('工作站没有返回对话任务。');
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    const current = await stationRequest(settings, 'GET', `/api/runs/${run.id}`);
    if (current.status === 'succeeded') {
      const reply = typeof current.output === 'string' && current.output.trim() ? current.output : '助手没有返回内容。';
      return { demo: false, reply, agentName: agent.name };
    }
    if (current.status === 'failed') throw new Error(current.error || '助手执行失败，请检查工作站连接配置。');
  }
  throw new Error('助手回复超时，请稍后在工作站网页查看结果。');
}
