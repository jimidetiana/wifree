import { personalModules, personalPublications, publicationMessage, publicationTool } from '../shared/personal.js';
import { makePublicationDraft, parseModelObject, publicationSchema } from './publications.js';
import { callProvider } from './providers.js';
import { InputError } from './validation.js';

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
const questions = {
  services: '请告诉我服务名称和具体的服务内容。也可以一起告诉我价格和计价单位。',
  products: '请告诉我商品名称和商品说明。也可以一起告诉我价格和库存。',
  needs: '请告诉我你想解决的问题和具体要求。也可以一起告诉我预算和截止日期。',
  skills: '请告诉我特长或爱好的名称，以及你的经验或具体活动。也可以告诉我熟练度。',
};

function commandText(prompt) {
  return prompt.trim().replace(commandPrefix, '');
}

function chatInstructions(kind, direct) {
  const actions = Object.entries(personalPublications).map(([id, { action }]) => action + ' 对应 ' + id);
  const schemas = kind ? [kind] : Object.keys(personalPublications);
  return [
    '你在 Agent Desk 里整理发布资料。工作台会执行发布。不要声称已经发布。',
    actions.join('。') + '。',
    '用户明确提出这些操作时，使用下方的 JSON 回应。参考用户在本轮及之前对话中明确提供的资料。',
    '缺少名称或具体说明时，arguments.item 填 null，reply 写需要追问的问题。金额用人民币分，日期用 YYYY-MM-DD。',
    '资料齐全时填入 arguments.item。可选字段按示例留空。特长或爱好的 status 使用 beginner、proficient 或 expert。只写用户提供的事实。',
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

async function executePublication({ kind, draft }, publish) {
  const { id, ...item } = draft;
  try {
    const result = await publish({ kind, id, item });
    return { output: publicationMessage(kind, result), chatAction: { kind, draft, published: true } };
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return { output: error.message + ' 回复「确认发布」可重试。', chatAction: { kind, draft } };
  }
}

function recentMessages(messages, system) {
  const latest = messages.at(-1);
  let remaining = Math.max(0, 8000 - system.length - latest.content.length);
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

export async function runChat(provider, agent, messages, previousAction, request, publish) {
  const prompt = messages.at(-1).content;
  const command = commandText(prompt);
  if (confirmation.test(command)) {
    if (previousAction?.published) return { output: '这条内容已提交过。', chatAction: previousAction };
    if (previousAction?.draft) return executePublication(previousAction, publish);
    return { output: '请先提供需要发布的资料。', chatAction: previousAction };
  }
  const pending = previousAction && !previousAction.draft ? previousAction.kind : undefined;
  if (previousAction && !previousAction.published && cancellation.test(command)) return { output: '已取消这次草稿。' };

  const subject = command.replace(directPrefix, '').split(/[：:\n。！？?]/u, 1)[0];
  const direct = directRequests.find(([, pattern]) => pattern.test(subject))?.[0];
  const publishWhenReady = direct ? directPrefix.test(command) && publishRequest.test(subject) && !/[？?]$/u.test(command)
    : previousAction?.publishWhenReady === true;
  if (direct && messages.every(({ role, content }) => role !== 'user' || bareRequest.test(commandText(content).replace(directPrefix, '')))) {
    const result = collect(direct);
    if (publishWhenReady) result.chatAction.publishWhenReady = true;
    return result;
  }
  const kind = direct ?? pending;
  const instructions = chatInstructions(kind, direct);
  const system = [agent.systemPrompt, instructions].filter(Boolean).join('\n\n');
  const history = recentMessages(messages, system);
  if (provider.format === 'custom' && kind) {
    history[history.length - 1] = { role: 'user', content: prompt + '\n\n工作台回复格式\n' + instructions };
  }
  const output = await callProvider(provider, { system, messages: history, temperature: kind ? 0 : agent.temperature }, request);
  const result = decodeAction(output, kind, direct) ?? (kind ? collect(kind) : { output });
  if (!publishWhenReady || !result.chatAction) return result;
  if (result.chatAction.draft) return executePublication(result.chatAction, publish);
  result.chatAction.publishWhenReady = true;
  return result;
}
