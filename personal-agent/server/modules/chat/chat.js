import { personalModules, personalPublications, publicationMessage, publicationTool } from '@wifree/shared/personal.js';
import { makePublicationDraft, parseModelObject, publicationSchema, publicationSpacetimeGuidance } from '../publications/index.js';
import { callProvider } from '../providers/index.js';
import { DEFAULT_ASSISTANT_PROMPT } from './assistant-prompt.js';
import { assistantOverview, assistantToolInstructions, executeAssistantTool } from '../assistant/index.js';
import { guessMemoryCategory, memoryCategories } from '../memory/index.js';
import { InputError } from '@wifree/shared/validation.js';

const directRequests = [
  ['services', /^(?:(?:在(?:任务)?后台)?(?:发布|上架|上线)[^。！？\n]{0,24}服务|把[^。！？\n]{0,32}服务[^。！？\n]{0,12}(?:发布|上架))/u],
  ['products', /^(?:(?:在(?:任务)?后台)?(?:上架|发布)[^。！？\n]{0,24}商品|商品上架|把[^。！？\n]{0,32}商品[^。！？\n]{0,12}上架)/u],
  ['needs', /^(?:(?:在(?:任务)?后台)?发布|梳理|整理)[^。！？\n]{0,18}需求/u],
  ['skills', /^(?:在(?:任务)?后台)?(?:发布|分享)[^。！？\n]{0,24}(?:特长|爱好)/u],
];

const commandPrefix = /^(?:(?:请|帮我|麻烦你|我想|我要|我需要)\s*)+/u;
const directPrefix = /^直接\s*/u;
const publishRequest = /^(?:在(?:任务)?后台\s*)?(?:发布|上架|上线)/u;
const bareRequest = /^(?:(?:在(?:任务)?后台)?(?:发布|上架|上线|分享)(?:一下|一个|个|一项|一件|一条)?(?:服务|商品|需求|(?:我的|个人)?(?:特长(?:与爱好|和爱好|或爱好)?|兴趣爱好|爱好))|商品上架|(?:梳理|整理)(?:一下|一个|一条)?需求)[\s。！!.]*$/u;
const cancellation = /^(?:取消(?:本次)?(?:服务|商品|需求|特长|爱好)?(?:发布|上架|梳理)?|不用了|(?:先不|先别|不用|不要)(?:发布|上架|梳理)(?:这个|这项)?(?:服务|商品|需求|特长|爱好)?了?)[\s。！？.!?]*$/u;
const confirmation = /^(?:确认(?:发布|上架)|(?:发布|上架)吧)[\s。！.!]*$/u;
const registeredReply = /^(?:我?(?:已经|之前|早就|已)?(?:在(?:本地|工作台))?(?:登记|录入|保存|添加)(?:过|好)?了|用(?:已有|现有|已登记|本地)(?:的)?(?:记录|条目)?|重新选择|换一条)$/u;
const registeredQualifier = /已(?:经)?(?:登记|录入|保存)|已有|现有/u;
const newItemRequest = /^(?:新建|录入新的|发布新的)(?:一条)?(?:记录|条目)?$/u;
const itemName = /^[^：:\n]+[：:]\s*([^\n]+)$/u;
const choicePrefix = /^(?:选择\s*|选(?=\s|第|[0-9０-９])\s*)(?:[：:]\s*)?/u;
const choiceNumber = /^(?:第\s*)?(\d+)\s*(?:条|项|个)?$/u;
const questions = {
  services: '请告诉我服务名称和具体的服务内容。也可以一起告诉我价格和计价单位。',
  products: '请告诉我商品名称和商品说明。也可以一起告诉我价格和库存。',
  needs: '请告诉我你想解决的问题和具体要求。也可以一起告诉我预算和截止日期。',
  skills: '请告诉我特长或爱好的名称，以及你的经验或具体活动。也可以告诉我熟练度。',
};

function commandText(prompt) {
  return prompt.trim().replace(commandPrefix, '');
}

function stripPunctuation(text) {
  return text.replace(/[\s。！!]+$/u, '');
}

function chatInstructions(kind, direct) {
  const actions = Object.entries(personalPublications).map(([id, { action }]) => action + ' 对应 ' + id);
  const schemas = kind ? [kind] : Object.keys(personalPublications);
  return [
    '你在 Agent Desk 里整理发布资料。工作台会执行发布。不要声称已经发布。',
    actions.join('。') + '。',
    '用户明确提出这些操作时，使用下方的 JSON 回应。参考用户在本轮及之前对话中明确提供的资料。',
    '缺少名称或具体说明时，arguments.item 填 null，reply 写需要追问的问题。金额用人民币分，日期用 YYYY-MM-DD。',
    '名称和说明齐全时填入 arguments.item。可选字段按示例留空。特长或爱好的 status 使用 beginner、proficient 或 expert。只写用户提供的事实。',
    publicationSpacetimeGuidance,
    '用户只在咨询操作方式或进行普通聊天时，直接用自然语言回答。',
    ...(direct ? ['当前用户请求的操作是 ' + personalPublications[kind].action + '，只返回下方格式的 JSON 对象。'] : []),
    ...(kind && !direct ? [
      '上轮在收集' + personalModules[kind].singular + '资料。用户补充资料时，只返回下方格式的 JSON 对象。',
      '如果用户切换到与草稿无关的话题，请用 {"action":"chat","reply":"给用户的回复"} 结束本次收集并正常回答。',
    ] : []),
    ...schemas.map((id) => JSON.stringify({ tool: publicationTool, arguments: { kind: id, item: publicationSchema(id) }, reply: '给用户的回复' })),
  ].join('\n');
}

function replyText(reply) {
  return typeof reply === 'string' ? reply.trim().slice(0, 2000) : '';
}

function collect(kind, reply) {
  const text = replyText(reply);
  const output = text && !/已(?:经)?.{0,10}(?:发布|上架)|(?:发布|上架)成功/u.test(text) ? text : questions[kind];
  return { output, chatAction: { kind, draft: null } };
}

function showRegistered(kind, records, publishWhenReady) {
  const label = personalModules[kind].singular;
  const choices = records.slice(0, 10).map(({ id, title, category }) => ({ id, title, category }));
  const mode = publishWhenReady ? { publishWhenReady: true } : {};
  if (!choices.length) {
    return { output: '本地暂未找到已登记的' + label + '。' + questions[kind], chatAction: { kind, draft: null, ...mode } };
  }
  return {
    output: '找到 ' + records.length + ' 条已登记的' + label + '。可点选条目，或输入编号或完整名称。要录入新的内容，回复「新建」。',
    chatAction: { kind, draft: null, choices, ...mode },
  };
}

function matchRegistered(records, choices, text) {
  const query = stripPunctuation(text);
  const name = query.replace(choicePrefix, '');
  const numbered = choices && choiceNumber.exec(name.normalize('NFKC'));
  if (numbered) {
    const id = choices[Number(numbered[1]) - 1]?.id;
    return records.filter((record) => record.id === id);
  }
  const matches = records.filter(({ title }) => title === text || title === query || title === name);
  return matches.length || (choices && name !== query) ? matches : null;
}

function decodeAction(output, expected, direct) {
  let value;
  try {
    value = parseModelObject(output);
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return null;
  }
  if (value.action === 'chat' && !direct) {
    const reply = replyText(value.reply);
    return reply ? { output: reply } : null;
  }
  if (Object.hasOwn(value, 'tool') && value.tool !== publicationTool) return null;
  const tool = value.tool === publicationTool;
  const legacy = value.action === 'publication';
  const kind = tool ? value.arguments?.kind : legacy ? value.kind : expected && Object.hasOwn(value, 'title') ? expected : null;
  if (typeof kind !== 'string' || !Object.hasOwn(personalPublications, kind) || (expected && kind !== expected)) return null;
  const fields = tool ? value.arguments.item : legacy ? value.draft : value;
  if (fields == null) return collect(kind, value.reply);
  try {
    const draft = makePublicationDraft(kind, fields);
    return { output: '已整理好' + personalModules[kind].singular + '草稿。你可以打开草稿核对，或回复「确认发布」。', chatAction: { kind, draft } };
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return collect(kind);
  }
}

async function executePublication({ kind, draft, selectedId }, publish) {
  const { id, ...item } = draft ?? { id: selectedId };
  const action = { kind, draft, ...(selectedId ? { selectedId } : {}) };
  try {
    const result = await publish({ kind, id, item: draft ? item : undefined });
    return {
      output: publicationMessage(kind, result),
      chatAction: { ...action, published: true, publicationId: result.publicationId },
    };
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    if (selectedId && error.status === 404) {
      return { output: '这条本地记录已不存在。请回复「重新选择」。', chatAction: { kind, draft: null } };
    }
    return { output: error.message + ' 回复「确认发布」可重试。', chatAction: action };
  }
}

function recentMessages(messages, system) {
  const latest = messages.at(-1);
  let remaining = Math.max(0, 12000 - system.length - latest.content.length);
  const result = [latest];
  for (let index = messages.length - 3; index >= 0 && remaining > 0; index -= 2) {
    const user = messages[index];
    const assistant = messages[index + 1];
    const userText = user.content.slice(0, remaining);
    remaining -= userText.length;
    const reply = assistant.content.slice(0, remaining);
    remaining -= reply.length;
    result.unshift({ ...user, content: userText }, { ...assistant, content: reply || '（已回复）' });
  }
  return result;
}

// 提取全部平衡的 JSON 对象（模型一次吐多个工具调用时逐个执行，不泄漏原文）。
function jsonObjects(output) {
  const objects = [];
  for (let i = 0; i < output.length; i += 1) {
    if (output[i] !== '{') continue;
    let depth = 0; let inString = false; let escaped = false;
    for (let j = i; j < output.length; j += 1) {
      const ch = output[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}' && --depth === 0) {
        try { objects.push({ value: JSON.parse(output.slice(i, j + 1)), start: i, end: j + 1 }); } catch { /* 非 JSON */ }
        i = j; break;
      }
    }
  }
  return objects;
}
function decodeToolCalls(output) {
  const dsml = decodeDsmlToolCall(output);
  if (dsml) return [dsml];
  const calls = [];
  for (const { value } of jsonObjects(output)) {
    if (value?.tool !== 'workstation_tool') continue;
    const name = value.arguments?.name;
    if (typeof name === 'string' && name) calls.push({ name, args: value.arguments?.args ?? {} });
  }
  if (calls.length) return calls;
  try {
    const value = parseModelObject(output);
    if (value?.tool === 'workstation_tool' && value.arguments?.name) {
      return [{ name: value.arguments.name, args: value.arguments?.args ?? {} }];
    }
  } catch { /* 不是工具调用 */ }
  return [];
}
function decodeToolCall(output) { return decodeToolCalls(output)[0] ?? null; }
// 最终回复兜底清洗：工具 JSON/DSML 标记永不展示给主人。
export function stripToolMarkup(output) {
  let text = String(output ?? '');
  for (const { value, start, end } of jsonObjects(text).reverse()) {
    if (value?.tool === 'workstation_tool') text = text.slice(0, start) + text.slice(end);
  }
  return text.replace(/<[^>]*DSML[^>]*>[\s\S]*?(?=<[^>]*DSML[^>]*>|$)/gu, '')
    .replace(/<invoke name="workstation_tool">[\s\S]*?<\/invoke>/gu, '').trim();
}

// DeepSeek 等模型会把工具调用写成 DSML 标记而不是 JSON（2026-12-23 实测
// 原始标记直接漏给了用户、邀请没发出去）。解析 invoke/parameter 里的
// arguments JSON，与 workstation_tool 同口径执行。
function decodeDsmlToolCall(output) {
  // 裸 invoke 写法（无 DSML 包裹，2026-12-24 实测漏给用户）同样解析：
  // <invoke name="workstation_tool"><parameter name="name">list_orders</parameter></invoke>
  if (!output.includes('DSML') && !output.includes('invoke name="workstation_tool"')) return null;
  // 两种实测写法：arguments 里装 {name,args}；或 name 与 arguments 两个
  // parameter 分开写、arguments 直接是参数对象。都解析，别漏给用户。
  const params = {};
  for (const match of output.matchAll(/parameter\s+name="(\w+)"[^>]*>([\s\S]*?)<\//gu)) {
    params[match[1]] = match[2].trim();
  }
  if (!params.arguments) {
    // 只有 name、没有 arguments 的无参工具（如 list_orders）。
    return params.name ? { name: params.name, args: {} } : null;
  }
  try {
    const value = JSON.parse(params.arguments);
    if (typeof value?.name === 'string' && value.name) {
      return { name: value.name, args: value.args ?? {} };
    }
    if (params.name) return { name: params.name, args: value ?? {} };
    return null;
  } catch { return null; }
}

const rememberRequest = /^(?:请)?记住[：:\s]*(.+)$/su;

export async function runChat(provider, agent, messages, previousAction, { request, publish, listPersonal, host }) {
  const prompt = messages.at(-1).content;
  const command = commandText(prompt);
  // 主人明说「记住…」直接存长期记忆，不绕模型；类别粗判，主人可在「我的 · 记忆」改。
  const remembered = host?.memorySave && rememberRequest.exec(command.trim());
  if (remembered) {
    const content = remembered[1].trim().replace(/[。！!]+$/u, '');
    if (content) {
      const category = guessMemoryCategory(content);
      const { results } = host.memorySave({ content, category, source: 'owner' });
      const event = results[0]?.event;
      return {
        output: event === 'NONE'
          ? '这条已经记着了：「' + content + '」。'
          : '记下了（' + memoryCategories[category] + '）：「' + content + '」。在「我的 · 记忆」里可以查看、修改或删除。',
      };
    }
  }
  // 确定性池子意图路由：模型工具调用不稳定时，明确指令直接走助手工具执行器，
  // 不回套话、不追问已给信息。仍受工具限额与联系门槛约束。
  // 上一轮只是追问（无草稿/无已选条目）不挡明确指令的确定性路由。
  if (host && !previousAction?.draft && !previousAction?.selectedId && !previousAction?.published) {
    const limits = { writes: 0, poolWrites: 0, memoryWrites: 0 };
    const tool = (name, args) => executeAssistantTool(host, name, args, limits);
    try {
      // 「联系发布者」里的发布不是发布意图，不能挡搜索路由（2026-12-23 实测）。
      if (/(池子|共享池)/u.test(prompt) && /(找|搜|买|有没有|谁卖)/u.test(prompt) && !/发布(?!者)/u.test(prompt)) {
        const raw = /(?:找|搜|买|购买)([^，。！？\n]{1,24})/u.exec(prompt)?.[1] ?? '';
        const keyword = raw.replace(/^\d+\s*[提个包件瓶盒袋]/u, '').replace(/^(?:一下|一个|个)/u, '').trim();
        if (keyword) {
          const found = await tool('pool_search', { q: keyword, limit: 5 });
          const items = found.items ?? [];
          if (!items.length) return { output: '池子里没搜到「' + keyword + '」。可以发布一条需求，等附近的人或店来联系。' };
          const lines = items.map((item) => '- ' + item.summary.title + '（' + (item.summary.publisher?.name ?? '发布者')
            + (item.summary.price ? '，¥' + (item.summary.price.amountCents / 100).toFixed(2) : '') + '）');
          let extra = '';
          if (/(定向联系|联系卖家|联系发布者|下单)/u.test(prompt)) {
            const target = items[0];
            const message = /留言说明([^。\n]+)/u.exec(prompt)?.[1] ?? ('想买' + keyword + '，请联系我确认配送。');
            const invited = await tool('pool_invite', { publicationId: target.id, message: message.trim() });
            // 同一发布重复邀请会去重返回已有联系：如实说状态，别假装新发了一条。
            extra = invited.created === false
              ? '\n之前已定向联系过「' + (target.summary.publisher?.name ?? '发布者') + '」，当前状态：'
                + ({ pending: '待对方选定', selected: '对方已选定，联系方式已互换', expired: '已失效' }[invited.invite?.status] ?? invited.invite?.status ?? '未知') + '，没有重复发送。'
              : '\n已定向联系「' + (target.summary.publisher?.name ?? '发布者') + '」，留言：' + message.trim() + '。等对方选定后互换联系方式。';
          }
          return { output: '池子里找到 ' + items.length + ' 条：\n' + lines.join('\n') + extra };
        }
      }
      if (/(收件箱|定向联系)/u.test(prompt) && /(接受|选定|同意|处理)/u.test(prompt)) {
        const inbox = await tool('pool_inbox', {});
        const pending = (inbox.receivedInvites ?? []).filter((invite) => invite.status === 'pending');
        if (!pending.length) return { output: '收件箱里没有待处理的定向联系。' };
        const invite = pending[0];
        const addressText = /(?:收货地址|配送到|地址是|地址)([^，。\n]{4,60})/u.exec(prompt)?.[1]?.trim();
        let judgeText = '';
        if (addressText) {
          const judged = await tool('delivery_judge', { addressText });
          judgeText = '距离判定：' + (judged.decision === 'accept'
            ? '约 ' + judged.distanceKm + ' 公里，在配送范围内，配送费 ¥' + ((judged.feeCents ?? 0) / 100).toFixed(2) + '。'
            : judged.replyText ?? '超出配送范围。');
          if (judged.decision !== 'accept') {
            return { output: '收到定向联系：' + (invite.card?.name ?? '邀请者') + ' 想买「' + (invite.publicationTitle ?? '') + '」。' + judgeText + '未接受。' };
          }
        }
        await tool('pool_manage', { publicationId: invite.publicationId, action: 'select', inviteId: invite.id });
        return {
          output: '收到定向联系：' + (invite.card?.name ?? '邀请者') + ' 想买「' + (invite.publicationTitle ?? '')
            + '」，留言：' + (invite.message || '无') + '。' + judgeText + '已选定接受，联系方式已互换。',
        };
      }
      if (/订单/u.test(prompt) && /(确认|完成|收款)/u.test(prompt)) {
        const orders = await tool('list_orders', {});
        const pending = orders.filter((order) => order.status === 'pending');
        const claimed = orders.filter((order) => order.paymentStatus === 'claimed_paid');
        const done = [];
        for (const order of pending) {
          await tool('update_order', { id: order.id, status: 'confirmed' });
          done.push('订单 ' + order.id + ' 已确认');
        }
        for (const order of claimed) {
          await tool('update_order', { id: order.id, paymentStatus: 'paid' });
          done.push('订单 ' + order.id + ' 已确认收款');
        }
        if (/完成/u.test(prompt)) {
          for (const order of orders.filter((o) => o.status === 'confirmed' || pending.some((p) => p.id === o.id))) {
            await tool('update_order', { id: order.id, status: 'completed' });
            done.push('订单 ' + order.id + ' 已完成');
          }
        }
        return { output: done.length ? done.join('；') + '。' : '没有待确认或待核对收款的订单。' };
      }
    } catch (error) {
      if (error instanceof InputError) return { output: error.message };
      throw error;
    }
  }
  if (confirmation.test(command)) {
    if (previousAction?.published) {
      const { publicationId } = previousAction;
      const receipt = publicationId ? '\n发布 ID ' + publicationId : '';
      return { output: '这条内容已提交过。' + receipt, chatAction: previousAction };
    }
    if (previousAction?.draft || previousAction?.selectedId) return executePublication(previousAction, publish);
    if (previousAction?.choices) return { output: '请先选择需要发布的条目。', chatAction: previousAction };
    return { output: '请先提供需要发布的资料。', chatAction: previousAction };
  }
  if (previousAction && !previousAction.published && cancellation.test(command)) return { output: '已取消这次草稿。' };

  const publicationCommand = command.replace(directPrefix, '');
  const subject = publicationCommand.split(/[：:\n。！？?]/u, 1)[0];
  const direct = directRequests.find(([, pattern]) => pattern.test(subject))?.[0];
  const previousKind = previousAction && !previousAction.published ? previousAction.kind : undefined;
  const pending = previousKind && !previousAction.draft && !previousAction.selectedId ? previousKind : undefined;
  const publishWhenReady = direct ? directPrefix.test(command) && publishRequest.test(subject) && !/[？?]$/u.test(command)
    : previousAction?.publishWhenReady === true;
  const catalogKind = direct ?? previousKind;
  const shortCommand = stripPunctuation(command);
  if (catalogKind && newItemRequest.test(shortCommand)) {
    const result = collect(catalogKind);
    if (publishWhenReady) result.chatAction.publishWhenReady = true;
    return result;
  }

  const browse = registeredReply.test(shortCommand) || (direct && registeredQualifier.test(subject));
  const bare = direct && bareRequest.test(publicationCommand);
  const listForPublication = bare && (publishRequest.test(subject) || subject === '商品上架');
  const named = direct && itemName.exec(publicationCommand)?.[1].trim();
  const choices = direct ? undefined : previousAction?.choices;
  if (catalogKind && (browse || listForPublication || named || choices)) {
    const records = listPersonal(catalogKind);
    const matches = (named || (choices && !browse)) ? matchRegistered(records, choices, named || command) : null;
    if (matches?.length === 1) {
      const [record] = matches;
      const action = { kind: catalogKind, draft: null, selectedId: record.id };
      if (publishWhenReady) return executePublication(action, publish);
      return { output: '已选中「' + record.title + '」。回复「确认发布」即可。', chatAction: action };
    }
    if (matches || browse || (listForPublication && records.length)) {
      return showRegistered(catalogKind, matches?.length > 1 ? matches : records, publishWhenReady);
    }
  }
  if (direct && messages.every(({ role, content }) => role !== 'user' || bareRequest.test(commandText(content).replace(directPrefix, '')))) {
    const result = collect(direct);
    if (publishWhenReady) result.chatAction.publishWhenReady = true;
    return result;
  }
  const kind = direct ?? pending;
  // 发布草稿格式只在发布意图时注入，避免压过工作站工具调用（模型回套话）。
  const instructions = kind ? chatInstructions(kind, direct)
    : '普通聊天直接自然语言回答；查数据或执行操作先调用工作站工具。';
  // 助手数据接口：注入全站概览（降级路径，模型不支持工具也能知道大概），
  // 细节与操作走工具调用循环。概览不含精确地址与密钥。
  let overviewText = '';
  let memoryText = '';
  if (host) {
    try { overviewText = '## 当前工作站概览（实时）\n' + JSON.stringify(await assistantOverview(host)); } catch { overviewText = ''; }
    try { memoryText = host.memoryContext ? host.memoryContext(prompt) : ''; } catch { memoryText = ''; }
  }
  // 注入当前时间：模型不知道今天日期时会把「今天下午」算成过去的时间窗，
  // 发布被拒（2026-12-23 实测）。
  const nowText = '## 当前时间\n' + new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).format(new Date()) + '（Asia/Shanghai）';
  const system = [DEFAULT_ASSISTANT_PROMPT, agent.systemPrompt && '## 主人补充设定\n' + agent.systemPrompt,
    nowText, memoryText, overviewText, instructions, host && assistantToolInstructions()].filter(Boolean).join('\n\n');
  const history = recentMessages(messages, system);
  if (provider.format === 'custom' && kind) {
    history[history.length - 1] = { role: 'user', content: prompt + '\n\n工作台回复格式\n' + instructions };
  }
  let output = await callProvider(provider, { system, messages: history, temperature: kind ? 0 : agent.temperature }, request);
  // 工具循环：模型发 workstation_tool 调用 → 执行 → 结果回喂 → 再回答，最多 6 次
  // （建条目+发布+失败修正至少 3-4 次，4 次常不够用完就回兜底话术）。
  if (host && !direct) {
    const limits = { writes: 0, poolWrites: 0, memoryWrites: 0 };
    const toolHistory = [...history];
    let formCard = null;
    for (let round = 0; round < 6; round += 1) {
      const calls = decodeToolCalls(output);
      if (!calls.length) break;
      const results = [];
      for (const call of calls) {
        try {
          const result = await executeAssistantTool(host, call.name, call.args, limits);
          if (result?.formCard) formCard = result.formCard;
          results.push({ name: call.name, ok: true, result });
        } catch (error) {
          results.push({ name: call.name, ok: false,
            error: error instanceof InputError ? error.message : '工具执行失败。' });
        }
      }
      toolHistory.push(
        { role: 'assistant', content: output },
        { role: 'user', content: '工具执行结果：' + JSON.stringify(results).slice(0, 12000)
          + '\n请根据结果用人话回答主人；表单卡片已弹窗给主人核对，不要重复罗列全部字段。还需要查/操作就再发工具调用 JSON。' },
      );
      output = await callProvider(provider, { system, messages: toolHistory, temperature: agent.temperature }, request);
    }
    output = stripToolMarkup(output);
    if (!output) output = formCard ? '表单已填好，弹窗核对后一键发布。' : '我查了工作站数据，但还没整理完，请再问一次或缩小问题范围。';
    if (formCard) output += '\n[[WIFREE_FORM_CARD]]' + JSON.stringify(formCard);
  }
  const result = decodeAction(output, kind, direct) ?? (kind ? collect(kind) : { output });
  if (!publishWhenReady || !result.chatAction) return result;
  if (result.chatAction.draft) return executePublication(result.chatAction, publish);
  result.chatAction.publishWhenReady = true;
  return result;
}
