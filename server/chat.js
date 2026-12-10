import { personalModules, personalPublications } from '../shared/personal.js';
import { makePublicationDraft, parseModelObject, publicationSchema } from './publications.js';
import { callProvider } from './providers.js';
import { InputError } from './validation.js';

const directRequests = [
  ['services', /^(?:(?:在(?:任务)?后台)?(?:发布|上架|上线)[^。！？\n]{0,24}服务|把[^。！？\n]{0,32}服务[^。！？\n]{0,12}(?:发布|上架))/u],
  ['products', /^(?:(?:在(?:任务)?后台)?(?:上架|发布)[^。！？\n]{0,24}商品|商品上架|把[^。！？\n]{0,32}商品[^。！？\n]{0,12}上架)/u],
  ['needs', /^(?:梳理|整理|发布)[^。！？\n]{0,18}需求/u],
];

const commandPrefix = /^(?:(?:请|帮我|麻烦你|我想|我要|我需要)\s*)+/u;
const bareRequest = /^(?:(?:在(?:任务)?后台)?(?:发布|上架|上线)(?:一下|一个|个|一项|一件|一条)?(?:服务|商品|需求)|商品上架|(?:梳理|整理)(?:一下|一个|一条)?需求)[\s。！!.]*$/u;
const cancellation = /^(?:取消(?:本次)?(?:服务|商品|需求)?(?:发布|上架|梳理)?|不用了|(?:先不|先别|不用|不要)(?:发布|上架|梳理)(?:这个|这项)?(?:服务|商品|需求)?了?)[\s。！？.!?]*$/u;
const questions = {
  services: '请告诉我服务名称和具体的服务内容。也可以一起告诉我价格和计价单位。',
  products: '请告诉我商品名称和商品说明。也可以一起告诉我价格和库存。',
  needs: '请告诉我你想解决的问题和具体要求。也可以一起告诉我预算和截止日期。',
};

function commandText(prompt) {
  return prompt.trim().replace(commandPrefix, '');
}

function chatInstructions(kind, direct) {
  const actions = Object.entries(personalPublications).map(([id, { action }]) => action + ' 对应 ' + id);
  const schemas = kind ? [kind] : Object.keys(personalPublications);
  return [
    '你正在 Agent Desk 里与用户对话。它能从聊天生成发布草稿，用户在表单中确认后才会发布。不要声称已经发布或上架。',
    actions.join('。') + '。',
    '用户明确提出这些操作时，使用下方的 JSON 回应。参考用户在本轮及之前对话中明确提供的资料。',
    '缺少名称或具体说明时，用 reply 追问缺少的信息，并将 draft 设为 null。价格、预算、日期和库存可以留空，金额使用人民币分；单位可留空，日期使用 YYYY-MM-DD。',
    '资料齐全时，把名称和说明填入 draft，reply 用一句话说明可以核对草稿。不要猜测用户没有提供的资料。',
    '用户只在咨询操作方式或进行普通聊天时，直接用自然语言回答。',
    ...(direct ? ['当前用户请求的操作是 ' + personalPublications[kind].action + '，只返回下方格式的 JSON 对象。'] : []),
    ...(kind && !direct ? [
      '上轮在收集' + personalModules[kind].singular + '资料。用户补充资料时，只返回下方格式的 JSON 对象。',
      '如果用户切换到与草稿无关的话题，请用 {"action":"chat","reply":"给用户的回复"} 结束本次收集并正常回答。',
    ] : []),
    ...schemas.map((id) => JSON.stringify({ action: 'publication', kind: id, reply: '给用户的回复', draft: publicationSchema(id) })),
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
  const envelope = value.action === 'publication';
  const kind = envelope ? value.kind : expected && Object.hasOwn(value, 'title') ? expected : null;
  if (typeof kind !== 'string' || !Object.hasOwn(personalPublications, kind) || (expected && kind !== expected)) return null;
  const fields = envelope ? value.draft : value;
  if (fields == null) return collect(kind, value.reply);
  try {
    const draft = makePublicationDraft(kind, fields);
    return { output: '已整理好' + personalModules[kind].singular + '草稿，请核对内容后确认。', chatAction: { kind, draft } };
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return collect(kind);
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

export async function runChat(provider, agent, messages, previousAction, request) {
  const prompt = messages.at(-1).content;
  const pending = previousAction && !previousAction.draft ? previousAction.kind : undefined;
  if (pending && cancellation.test(prompt.trim())) return { output: '已取消这次草稿。' };

  const direct = directRequests.find(([, pattern]) => pattern.test(commandText(prompt)))?.[0];
  if (direct && messages.every(({ role, content }) => role !== 'user' || bareRequest.test(commandText(content)))) {
    return collect(direct);
  }
  const kind = direct ?? pending;
  const instructions = chatInstructions(kind, direct);
  const system = [agent.systemPrompt, instructions].filter(Boolean).join('\n\n');
  const history = recentMessages(messages, system);
  if (provider.format === 'custom' && kind) {
    history[history.length - 1] = { role: 'user', content: prompt + '\n\n工作台回复格式\n' + instructions };
  }
  const output = await callProvider(provider, { system, messages: history, temperature: kind ? 0 : agent.temperature }, request);
  return decodeAction(output, kind, direct) ?? (kind ? collect(kind) : { output });
}
