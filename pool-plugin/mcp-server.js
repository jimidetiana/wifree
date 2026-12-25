#!/usr/bin/env node
// WiFree 共享池插件 MCP 服务：stdio JSON-RPC 2.0，零第三方依赖。
// 任何支持 MCP 的智能体（Trae、WorkBuddy、dsh 等）配置后即可使用。
// stdout 只输出协议消息；凭据从环境变量读取，不进日志。
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PLUGIN_VERSION, poolPluginFromEnv } from './core.js';

const summaryRule = '池子只存摘要：核心字段定死（类型/标题/一句话摘要/分类/时间窗/带角色地址/发布者网址/容量），详情放个人网站。联系方式三档邮箱/个人网站/智能体地址，发布零门槛、邀请必填任一；公开摘要与选定前视图只标 contactTypes 与脱敏标记（选定前仅允许协商专用 agent replyChannel，不含邮箱/联系方式原文），正式选定后才互换原文。时间必须具体（startsAt/endsAt 或 text 文本区间+timezone），地点至少一个地址带角色（origin/destination/service/delivery/meeting 或自定义）或明示线上；坐标由用户提供、绝不编造，进池前自动模糊；扩展字段按 UTF-8 限 4KB 且拒绝坐标/联系方式/支付链接敏感键。默认免确认，插件有动作限额/去重/返回量约束。';

const summarySchema = {
  type: 'object',
  description: '发布摘要。' + summaryRule,
  properties: {
    kind: { type: 'string', enum: ['needs', 'skills', 'services', 'products'] },
    title: { type: 'string', description: '标题，最多 120 字' },
    summary: { type: 'string', description: '一句话摘要，最多 200 字' },
    category: { type: 'string' },
    price: { type: 'object', properties: { amountCents: { type: 'integer' }, unit: { type: 'string' } } },
    budgetCents: { type: 'integer' },
    timeWindow: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '如 "2026-12-19 09:00-12:00"，与 startsAt/endsAt 二选一' },
        startsAt: { type: 'integer' }, endsAt: { type: 'integer' },
        timezone: { type: 'string', description: 'IANA 时区，如 Asia/Shanghai' },
        flexibilityMinutes: { type: 'integer' },
      },
      required: ['timezone'],
    },
    locations: {
      type: 'array', description: '需求相关地址列表，1-8 个带角色',
      items: {
        type: 'object',
        properties: {
          role: { type: 'string', description: 'origin/destination/service/delivery/meeting 或自定义' },
          mode: { type: 'string', enum: ['onsite', 'online', 'delivery'] },
          latitude: { type: 'number' }, longitude: { type: 'number' },
          label: { type: 'string' }, regionCode: { type: 'string' }, radiusKm: { type: 'number' },
        },
        required: ['mode'],
      },
    },
    publisherLocation: { type: 'object', description: '发布时所在位置（可选，模糊程度最高）' },
    capacity: {
      type: 'object', description: 'single 单接（需求默认）/ unlimited 不限（商品默认）/ multi 多接上限',
      properties: { mode: { type: 'string', enum: ['single', 'multi', 'unlimited'] }, total: { type: 'integer' } },
    },
    extensions: { type: 'object', description: '扩展键值对，池子只存不解释，按 UTF-8 总大小 4KB 内，禁止精确坐标/联系方式/支付链接类敏感键' },
    publisher: {
      type: 'object', description: '发布者与联系方式（可选；邮箱/智能体地址原文不公开，选定后互换）',
      properties: {
        name: { type: 'string' }, profileUrl: { type: 'string' },
        contacts: { type: 'array', items: { type: 'object', properties: {
          type: { type: 'string', enum: ['email', 'website', 'agent'] },
          value: { type: 'string' }, publicKey: { type: 'string' } } } },
      },
    },
  },
  required: ['kind', 'title', 'summary', 'timeWindow', 'locations'],
};

export function poolTools(plugin) {
  const poolId = { type: 'string', description: '池编号，省略用默认池' };
  return [
    {
      name: 'pool_list',
      description: '查看池目录：本地已加入池（含可见性/接入控制标注）+ 从目录（默认目录，WIFREE_DIRECTORY_URL 可覆盖，设为 off 可禁用）发现的公开池，含存活状态与 joined 标记，不含凭据。',
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: '关键词筛选（匹配名称、简介、区域、分类、地址）' },
          region: { type: 'string', description: '按区域筛选' },
          category: { type: 'string', description: '按分类筛选' },
          access: { type: 'string', enum: ['open', 'invite', 'organization'], description: '按接入方式筛选' },
        },
      },
      structured: true,
      run: (args) => plugin.listPoolsWithDirectory(args),
    },
    {
      name: 'pool_directory_register',
      description: '向公开池目录开放注册一个公开池：注册时目录会自动探活目标池健康接口；私有或不公开池不要注册（本地也会拒绝非 public）；注册成功后管理令牌仅保存在本机（默认 ~/.wifree/directory-registrations.json），绝不回显。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '公开池名称（1-60 字，必填）' },
          url: { type: 'string', description: '公开池 HTTP/HTTPS 地址（必填，不含凭据、查询参数与锚点）' },
          description: { type: 'string', description: '池简介（最多 200 字）' },
          region: { type: 'string', description: '所在区域（最多 60 字）' },
          category: { type: 'string', description: '分类（最多 60 字）' },
          access: { type: 'string', enum: ['open', 'invite', 'organization'], description: '接入方式，默认 open' },
          operatorContact: { type: 'string', description: '运营方联系方式（最多 200 字）' },
          visibility: { type: 'string', enum: ['public'], description: '可见性，仅接受 public（缺省视为 public）；私有池不可注册' },
        },
        required: ['name', 'url'],
      },
      run: (args) => plugin.registerToDirectory(args),
    },
    {
      name: 'pool_connect',
      description: '对接检查：确认池可达、身份有效，并返回池规矩（协议版本、容量模式、状态枚举）。',
      inputSchema: { type: 'object', properties: { poolId } },
      run: (args) => plugin.connect(args.poolId),
    },
    {
      name: 'pool_selftest',
      description: '钩子自检：分段查配置（含个人网址）/网络/身份，带 draft 时按发布内容加查；失败段给下一步建议，并报当日预算用量。不回显凭据。',
      inputSchema: { type: 'object', properties: { poolId, draft: summarySchema } },
      run: (args) => plugin.selftest(args),
    },
    {
      name: 'pool_publish',
      description: '一步发布摘要到池（内含自检，默认免确认）。' + summaryRule,
      inputSchema: {
        type: 'object',
        properties: {
          poolId, summary: summarySchema,
          ttlSeconds: { type: 'integer', description: '摘要保留秒数，默认 86400' },
          preparedId: { type: 'string', description: '确认模式开启时回传草稿编号' },
          confirmed: { type: 'boolean', description: '确认模式开启且人已确认时为 true' },
        },
      },
      run: (args) => plugin.publish(args),
    },
    {
      name: 'pool_my_publications',
      description: '我的发布：action=list 查看；withdraw 撤回；modify 修改（带 summary）；complete 标记完成；reopen 重新开放；select 选定邀请者（带 inviteId，占名额、其余邀请失效，之后互换联系方式直接联系）；decline 取消邀请（带 inviteId）。',
      inputSchema: {
        type: 'object',
        properties: {
          poolId,
          action: { type: 'string', enum: ['list', 'withdraw', 'modify', 'complete', 'reopen', 'select', 'decline'] },
          publicationId: { type: 'string' }, inviteId: { type: 'string' }, summary: summarySchema,
        },
      },
      run: (args) => plugin.myPublications(args),
    },
    {
      name: 'pool_search',
      description: '搜索池中摘要（只回核心字段，默认 5 条、上限 20，默认排除本人发布）。可按类型/关键词/分类/时间窗/距离/区域/地址角色筛选，距离按模糊网格中心排序。详情去发布者个人网站看。',
      inputSchema: {
        type: 'object',
        properties: {
          poolId, q: { type: 'string' },
          kind: { type: 'string', enum: ['needs', 'ability', 'skills', 'services', 'products'] },
          abilityType: { type: 'string', enum: ['skill', 'service'] },
          category: { type: 'string' },
          from: { type: 'integer' }, to: { type: 'integer' },
          lat: { type: 'number' }, lng: { type: 'number' }, radiusKm: { type: 'number' },
          region: { type: 'string' }, role: { type: 'string' },
          limit: { type: 'integer', description: '默认 5，上限 20' },
          cursor: { type: 'string' }, includeMine: { type: 'string', enum: ['1'] },
        },
      },
      run: (args) => plugin.search(args),
    },
    {
      name: 'pool_invite',
      description: '对某条发布发起邀请，附个人信息卡（姓名必填，联系方式邮箱/个人网站/智能体地址必填任一，可加一句话介绍、区域、提议时间价格）。选定前仅返回脱敏信息与可选 agent 协商回复通道，联系方式原文正式选定后互换。邀请不占名额，默认免确认。',
      inputSchema: {
        type: 'object',
        properties: {
          poolId, publicationId: { type: 'string' },
          message: { type: 'string', description: '一句话来意' },
          card: {
            type: 'object',
            properties: {
              name: { type: 'string' }, profileUrl: { type: 'string' }, email: { type: 'string' },
              agentUrl: { type: 'string' }, agentPublicKey: { type: 'string' },
              contacts: { type: 'array', items: { type: 'object', properties: {
                type: { type: 'string', enum: ['email', 'website', 'agent'] },
                value: { type: 'string' }, publicKey: { type: 'string' } } } },
              intro: { type: 'string' }, areaLabel: { type: 'string' },
              proposedTime: { type: 'string' }, proposedPriceCents: { type: 'integer' },
            },
          },
        },
        required: ['publicationId'],
      },
      run: (args) => plugin.invite(args),
    },
    {
      name: 'pool_agent_message',
      description: '向对方智能体地址发送 Ed25519 签名 JSON 消息（选定后直连，不经池子）。需配置 WIFREE_AGENT_PRIVATE_KEY 本地私钥；对方工作站 /agent 端点验签名后入队。',
      inputSchema: {
        type: 'object',
        properties: {
          poolId, agentUrl: { type: 'string', description: '对方智能体地址（选定后互换得到）' },
          type: { type: 'string', enum: ['invite', 'negotiate', 'confirm', 'payment-link', 'complete', 'message'] },
          publicationId: { type: 'string' },
          content: { description: '字符串或结构化对象，如支付链接字段' },
        },
        required: ['agentUrl', 'content'],
      },
      run: (args) => plugin.agentMessage(args),
    },
    {
      name: 'pool_desired_state',
      description: '本地期望状态清单（守护对账依据）：list 查看；register 登记已发布条目；mark_solved 标记已解决（守护自动取消池中条目）；mark_unsolved 标记未解决（消失时守护自动重新发布）；remove 移除登记。pool_publish 会自动登记。',
      inputSchema: {
        type: 'object',
        properties: {
          poolId,
          action: { type: 'string', enum: ['list', 'register', 'mark_solved', 'mark_unsolved', 'remove'] },
          publicationId: { type: 'string' }, localId: { type: 'string' },
          summary: summarySchema, ttlSeconds: { type: 'integer' }, solved: { type: 'boolean' },
        },
      },
      run: (args) => plugin.desiredState(args),
    },
    {
      name: 'pool_inbox',
      description: '收件箱：收到的邀请（选定前仅脱敏信息与可选 agent 回复通道，选定后含联系方式原文）、我发出邀请的状态、我的发布状态与当日预算，一次报清。每次会话开始先查它。',
      inputSchema: { type: 'object', properties: { poolId } },
      run: (args) => plugin.inbox(args),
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
          serverInfo: { name: 'wifree-pool-plugin', version: PLUGIN_VERSION },
          instructions: 'WiFree 共享池：池子只存摘要、不存详情与消息，池里只有具体需求、能力、商品。发布摘要须有具体时间与带角色地址，联系方式三档邮箱/个人网站/智能体地址，发布零门槛、邀请必填任一；选定前任何视图只返回 contactTypes/脱敏信息及可选 agent 协商回复通道（不含邮箱或联系方式原文），正式选定后互换原文经邮箱/网站/智能体地址联系；扩展字段按 UTF-8 限 4KB 且禁止坐标/联系方式/支付链接敏感键；默认免确认但有约束限额；人没有状态，状态由你自行分析；不要编造坐标。每次会话开始先查 pool_inbox。',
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

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  runStdioServer().catch((error) => {
    console.error('池插件 MCP 服务退出：' + error.message);
    process.exitCode = 1;
  });
}
