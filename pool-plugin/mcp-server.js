#!/usr/bin/env node
// WiFree 共享池插件 MCP 服务：stdio JSON-RPC 2.0，零第三方依赖。
// 任何支持 MCP 的智能体（Trae、WorkBuddy、dsh 等）配置后即可使用。
// stdout 只输出协议消息；凭据从环境变量读取，不进日志。
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { poolPluginFromEnv } from './core.js';

const confirmRule = '调用前必须先把内容给人看并得到确认，智能体不得擅自承诺；confirmed 必须为 true。';
const spacetimeRule = '发布必须有具体时间和地点：details.spacetime 含 startsAt、endsAt（Unix 毫秒）或 text 文本区间（如 "2026-12-13 14:00-17:00"，配合 timezone 自动换算），timezone（IANA），location.mode 为 onsite/online/delivery，现场与配送必须有用户提供的经纬度，绝不编造坐标。';

const itemSchema = {
  type: 'object',
  description: '具体条目。' + spacetimeRule,
  properties: {
    title: { type: 'string', description: '标题，最多 120 字' },
    category: { type: 'string', description: '分类' },
    description: { type: 'string', description: '具体说明：内容、条件、交付期望' },
    details: {
      type: 'object',
      description: '类型字段与时空标签。需求可用 budgetCents/deadline，服务 priceCents/unit，商品 priceCents/stock，金额为人民币分。',
      properties: {
        spacetime: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '文本区间，如 "2026-12-13 14:00-17:00" 或 "2026-12-13 14:00 至 2026-12-14 09:00"，与 startsAt/endsAt 二选一' },
            startsAt: { type: 'integer', description: '开始时间 Unix 毫秒' },
            endsAt: { type: 'integer', description: '结束时间 Unix 毫秒，必须晚于开始' },
            timezone: { type: 'string', description: 'IANA 时区，如 Asia/Shanghai' },
            flexibilityMinutes: { type: 'integer', description: '时间灵活度（分钟），默认 0' },
            location: {
              type: 'object',
              properties: {
                mode: { type: 'string', enum: ['onsite', 'online', 'delivery'] },
                latitude: { type: 'number' },
                longitude: { type: 'number' },
                precisionMeters: { type: 'integer', description: '坐标披露精度（米），默认 500' },
                regionCode: { type: 'string', description: '区域编码，2-12 位数字' },
                label: { type: 'string', description: '地点名称' },
                radiusKm: { type: 'number', description: '可达半径（公里），默认 5' },
              },
              required: ['mode'],
            },
          },
          required: ['timezone', 'location'],
        },
      },
      required: ['spacetime'],
    },
  },
  required: ['title', 'description', 'details'],
};

export function poolTools(plugin) {
  const poolId = { type: 'string', description: '池编号，省略用默认池' };
  return [
    {
      name: 'pool_list',
      description: '查看池目录：有哪些共享池、默认池是哪个。不含凭据。',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        type: 'object',
        properties: {
          pools: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' }, name: { type: 'string' },
                url: { type: 'string' }, isDefault: { type: 'boolean' },
              },
              required: ['id', 'name', 'url', 'isDefault'],
            },
          },
          defaultPoolId: { type: ['string', 'null'] },
        },
        required: ['pools', 'defaultPoolId'],
      },
      structured: true,
      run: () => plugin.listPools(),
    },
    {
      name: 'pool_connect',
      description: '对接检查：确认池可达且身份有效。发布或搜索前可先调用。',
      inputSchema: { type: 'object', properties: { poolId } },
      run: (args) => plugin.connect(args.poolId),
    },
    {
      name: 'pool_selftest',
      description: '接入自检：分段检查配置凭据、池网络健康（含池版本与披露网格）、身份会话；失败段给出下一步建议。不回显凭据。',
      inputSchema: { type: 'object', properties: { poolId } },
      run: (args) => plugin.selftest(args),
    },
    {
      name: 'pool_publish_prepare',
      description: '发布第一步：校验具体需求/能力/商品并生成确认摘要，不发送。' + spacetimeRule + '拿到摘要后必须给人确认。',
      inputSchema: {
        type: 'object',
        properties: {
          poolId,
          kind: { type: 'string', enum: ['needs', 'ability', 'skills', 'services', 'products'], description: 'needs=需求，ability=能力（配合 abilityType），products=商品' },
          abilityType: { type: 'string', enum: ['skill', 'service'], description: 'kind=ability 时必填' },
          item: itemSchema,
          ttlSeconds: { type: 'integer', description: '池中保留秒数，默认 86400' },
        },
        required: ['kind', 'item'],
      },
      run: (args) => plugin.preparePublish(args),
    },
    {
      name: 'pool_publish_confirm',
      description: '发布第二步：人确认摘要后发送到池。' + confirmRule,
      inputSchema: {
        type: 'object',
        properties: {
          preparedId: { type: 'string', description: 'pool_publish_prepare 返回的编号' },
          confirmed: { type: 'boolean', description: '人已确认摘要时为 true' },
        },
        required: ['preparedId', 'confirmed'],
      },
      run: (args) => plugin.confirmPublish(args),
    },
    {
      name: 'pool_search',
      description: '从池里获取具体需求、能力、商品。可按类型、关键词、时间窗、距离、区域筛选。坐标已脱敏。',
      inputSchema: {
        type: 'object',
        properties: {
          poolId,
          q: { type: 'string', description: '关键词' },
          kind: { type: 'string', enum: ['needs', 'ability', 'skills', 'services', 'products'] },
          abilityType: { type: 'string', enum: ['skill', 'service'] },
          from: { type: 'integer', description: '时间窗开始 Unix 毫秒' },
          to: { type: 'integer', description: '时间窗结束 Unix 毫秒' },
          lat: { type: 'number' }, lng: { type: 'number' },
          radiusKm: { type: 'number', description: '距离半径（公里），与 lat/lng 同时提供' },
          region: { type: 'string', description: '区域编码前缀' },
          limit: { type: 'integer' },
          cursor: { type: 'string' },
        },
      },
      run: (args) => plugin.search(args),
    },
    {
      name: 'pool_contacts',
      description: '查看与自己有关的对接请求（收到与发出的）。',
      inputSchema: { type: 'object', properties: { poolId } },
      run: (args) => plugin.contacts(args),
    },
    {
      name: 'pool_contact_invite',
      description: '对池中某条发布发起联系。' + confirmRule,
      inputSchema: {
        type: 'object',
        properties: {
          poolId,
          publicationId: { type: 'string' },
          message: { type: 'string', description: '首条留言' },
          confirmed: { type: 'boolean' },
        },
        required: ['publicationId', 'message', 'confirmed'],
      },
      run: (args) => plugin.invite(args),
    },
    {
      name: 'pool_contact_accept',
      description: '同意别人对自己发布的联系请求，同意后双方可互发消息。' + confirmRule,
      inputSchema: {
        type: 'object',
        properties: { poolId, contactId: { type: 'string' }, confirmed: { type: 'boolean' } },
        required: ['contactId', 'confirmed'],
      },
      run: (args) => plugin.accept(args),
    },
    {
      name: 'pool_messages',
      description: '读取某个对接的双方消息。',
      inputSchema: {
        type: 'object',
        properties: { poolId, contactId: { type: 'string' }, after: { type: 'string' }, limit: { type: 'integer' } },
        required: ['contactId'],
      },
      run: (args) => plugin.messages(args),
    },
    {
      name: 'pool_message_send',
      description: '在已同意的对接中发送消息。' + confirmRule,
      inputSchema: {
        type: 'object',
        properties: {
          poolId, contactId: { type: 'string' }, message: { type: 'string' },
          clientMessageId: { type: 'string', description: '重试时复用同一编号防重复' },
          confirmed: { type: 'boolean' },
        },
        required: ['contactId', 'message', 'confirmed'],
      },
      run: (args) => plugin.sendMessage(args),
    },
  ];
}

export function createMcpHandler(plugin, env = process.env) {
  const tools = poolTools(plugin);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return async function handle(message) {
    if (!message || typeof message !== 'object') return null;
    const { id, method, params } = message;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
    if (id == null) return null; // 通知类消息不回复
    try {
      if (method === 'initialize') {
        return reply({
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'wifree-pool-plugin', version: '0.1.0' },
          instructions: 'WiFree 共享池：池里只有具体需求、能力、商品。发布必须有具体时间和地点且先经人确认（prepare 生成摘要，confirm 才发送）；人没有状态，状态由你自行分析；不要编造坐标。',
        });
      }
      if (method === 'ping') return reply({});
      if (method === 'tools/list') {
        return reply({
          tools: tools.map(({ name, description, inputSchema, outputSchema }) => ({
            name, description, inputSchema, ...(outputSchema ? { outputSchema } : {}),
          })),
        });
      }
      if (method === 'tools/call') {
        const tool = byName.get(params?.name);
        if (!tool) {
          return reply({ content: [{ type: 'text', text: '未知工具：' + String(params?.name ?? '') }], isError: true });
        }
        const started = Date.now();
        try {
          const result = await tool.run(params?.arguments ?? {});
          if (env.WIFREE_DEBUG === '1') console.error('[wifree-pool] ' + tool.name + ' ' + (Date.now() - started) + 'ms');
          return reply({
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            ...(tool.structured ? { structuredContent: result } : {}),
          });
        } catch (error) {
          if (env.WIFREE_DEBUG === '1') console.error('[wifree-pool] ' + tool.name + ' ' + (Date.now() - started) + 'ms');
          return reply({ content: [{ type: 'text', text: error?.message || '工具执行失败。' }], isError: true });
        }
      }
      return fail(-32601, '不支持的方法：' + String(method ?? ''));
    } catch (error) {
      return fail(-32603, error?.message || '内部错误。');
    }
  };
}

export async function runStdioServer(env = process.env) {
  let plugin;
  try {
    plugin = poolPluginFromEnv(env);
  } catch (error) {
    console.error('池插件配置错误：' + error.message);
    plugin = poolPluginFromEnv({});
  }
  const handle = createMcpHandler(plugin);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '无效 JSON。' } }) + '\n');
      continue;
    }
    const response = await handle(message);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStdioServer().catch((error) => {
    console.error('池插件 MCP 服务退出：' + error.message);
    process.exitCode = 1;
  });
}
