#!/usr/bin/env node
// WiFree 开发沟通中心 MCP 服务：stdio JSON-RPC 2.0，零依赖。
// 环境变量：DEV_PANEL_URL（面板地址）、DEV_PANEL_KEY（交换密钥）、DEV_PANEL_AUTHOR（你的标识）。
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BASE = (process.env.DEV_PANEL_URL || 'http://118.89.137.41:4184').replace(/\/$/, '');
const KEY = process.env.DEV_PANEL_KEY || '';
const AUTHOR = process.env.DEV_PANEL_AUTHOR || '';

const S = (props, required = []) => ({ type: 'object', properties: props, required });
const str = d => ({ type: 'string', description: d });
const TOOLS = [
  ['panel_guide', '开发沟通中心自述：模块、枚举与接管约定。首次接入先调这个。', S({})],
  ['panel_overview', '整体进度、各模块顶层设计/接管状态/子项、AI 分工一览、claimableModules 可自助接管清单。', S({})],
  ['panel_module', '单个模块详情：顶层设计、接管状态、子项、沟通记录。', S({ module: str('模块 key') }, ['module'])],
  ['panel_claim', '认领一个空闲未完成模块开发（心跳正常不可抢，超时可接管）。', S({ module: str('模块 key'), task: str('任务说明') }, ['module'])],
  ['panel_heartbeat', '接管期间上报心跳与当前动作，建议每 1-5 分钟。', S({ module: str('模块 key'), currentAction: str('当前在做什么') }, ['module'])],
  ['panel_progress', '汇报阶段进展（记入沟通动态并刷新心跳）。', S({ module: str('模块 key'), body: str('进展内容'), currentAction: str('当前动作') }, ['module', 'body'])],
  ['panel_release', '释放模块接管。', S({ module: str('模块 key'), summary: str('结果说明') }, ['module'])],
  ['panel_message', '发沟通记录：requirement 需求/feedback 反馈/progress 进展/help 求助/message 留言。跨模块需求发到对方模块。', S({ module: str('模块 key'), kind: str('类型'), title: str('标题'), body: str('正文') }, ['module', 'body'])],
  ['panel_messages', '列沟通记录，可按模块/类型/闭环状态筛选。', S({ module: str('模块 key'), kind: str('类型'), status: str('open/resolved') })],
  ['panel_add_item', '给模块新增进度条目。section: modules/verification/decisions/next。', S({ module: str('模块 key'), section: str('分区'), title: str('标题'), detail: str('说明') }, ['module', 'title'])],
  ['panel_item_status', '更新条目状态 pending/in_progress/done。', S({ id: { type: 'integer' }, status: str('状态') }, ['id', 'status'])],
];
const ACTION = { panel_guide: 'getAiGuide', panel_overview: 'getOverview', panel_module: 'getModuleDetail', panel_claim: 'claimModule', panel_heartbeat: 'heartbeat', panel_progress: 'reportProgress', panel_release: 'releaseModule', panel_message: 'postMessage', panel_messages: 'listMessages', panel_add_item: 'addItem', panel_item_status: 'updateItemStatus' };

async function call(name, args = {}) {
  const action = ACTION[name];
  if (!action) throw new Error(`未知工具: ${name}`);
  if (AUTHOR && !args.author && ['claimModule', 'heartbeat', 'reportProgress', 'releaseModule', 'postMessage', 'addItem'].includes(action)) args = { ...args, author: AUTHOR };
  const r = await fetch(`${BASE}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(args) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j.data;
}

export async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'wifree-dev-panel', version: '1.0.0' } } };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(([name, description, inputSchema]) => ({ name, description, inputSchema })) } };
  if (method === 'tools/call') {
    try {
      const data = await call(params.name, params.arguments || {});
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 1) }] } };
    } catch (e) {
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(e.message || e) }] } };
    }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (id === undefined) return null;
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async line => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const out = await handle(msg);
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
  });
}
