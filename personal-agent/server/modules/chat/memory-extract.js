// 每轮对话自动提炼长期记忆：规则即时抽取（明确偏好/禁忌/决定/待办）+
// 模型异步补抽。去重：规范化文本相同或互为包含视为同一条，不重复存。
// 只记长期有用的事实，不记流水账；主人可在「我的 · 记忆」查看/删除。
import { guessMemoryCategory } from '../memory/index.js';

const trivial = /^(?:你好|您好|hi|hello|谢谢|好的?|嗯+|哦+|知道了|收到|再见|拜拜|在吗)[\s。！!？?~]*$/iu;
const commandLike = /^(?:请|帮我|麻烦)?(?:查|找|搜|发布|上架|确认|取消|删除|打开|看看|列出)/u;

// 明确信号：出现才值得模型补抽，省 token 也防流水账污染。
const signal = /(?:我|主人)(?:喜欢|爱吃|爱喝|不吃|不喝|讨厌|习惯|决定|以后|打算|计划|住在|家在|是|有|需要|想要|希望|每天|每周|通常|一般|从不|从今|过敏|忌)/u
  .source + '|(?:记住|提醒我|别忘了|不要|别再|以后都|定下来|就这么定)';
const signalRe = new RegExp(signal, 'u');

export function normalizeMemoryText(text) {
  return String(text ?? '').replace(/[\s，。！？、；：,.!?;:'"“”‘’「」『』（）()]/gu, '').toLowerCase();
}

export function isDuplicateMemory(content, existing) {
  const norm = normalizeMemoryText(content);
  if (!norm) return true;
  return existing.some((item) => {
    const other = normalizeMemoryText(item.content ?? item.memory ?? item);
    return other && (other === norm || (norm.length >= 6 && other.includes(norm)) || (other.length >= 6 && norm.includes(other)));
  });
}

// 规则抽取：主人原话里的长期事实，整句存（去指令前缀），类别粗判。
export function heuristicMemories(prompt) {
  const text = String(prompt ?? '').trim();
  if (!text || text.length < 6 || trivial.test(text) || commandLike.test(text)) return [];
  if (/^记住[：:\s]/u.test(text)) return []; // 已由「记住…」直存处理
  const sentences = text.split(/[。！？\n]/u).map((s) => s.trim()).filter(Boolean);
  const picked = [];
  for (const sentence of sentences) {
    if (sentence.length < 6 || sentence.length > 200) continue;
    if (!signalRe.test(sentence)) continue;
    if (/[？?]$/u.test(sentence) || /^(?:怎么|为什么|什么|哪|谁|能不能|可以吗)/u.test(sentence)) continue;
    const content = sentence.replace(/^(?:请)?(?:记住|提醒我)[：:\s]*/u, '').trim();
    if (content.length >= 6) picked.push({ content, category: guessMemoryCategory(content) });
    if (picked.length >= 3) break;
  }
  return picked;
}

export function parseExtractedMemories(output) {
  const match = /\[[\s\S]*\]/u.exec(String(output ?? ''));
  if (!match) return [];
  try {
    const list = JSON.parse(match[0]);
    if (!Array.isArray(list)) return [];
    return list.filter((item) => item && typeof item.content === 'string' && item.content.trim().length >= 4)
      .slice(0, 3)
      .map((item) => ({
        content: item.content.trim().slice(0, 500),
        category: ['preference', 'decision', 'relationship', 'todo', 'taboo', 'fact'].includes(item.category)
          ? item.category : guessMemoryCategory(item.content),
      }));
  } catch { return []; }
}

// 一轮对话后提炼并写入。memory: createMemory 实例；callModel 可选（异步补抽）。
// 返回实际新增条数。任何失败都不影响对话本身。
export async function extractTurnMemories({ prompt, output, memory, callModel }) {
  if (!memory || trivial.test(String(prompt ?? '').trim())) return 0;
  let added = 0;
  const existing = () => memory.list({ limit: 200 }).results;
  const save = (items) => {
    for (const item of items) {
      if (isDuplicateMemory(item.content, existing())) continue;
      const { results } = memory.add({ ...item, source: 'chat' });
      if (results[0]?.event !== 'NONE') added += 1;
    }
  };
  save(heuristicMemories(prompt));
  if (callModel && signalRe.test(prompt) && String(prompt).trim().length >= 8) {
    try {
      const reply = await callModel({
        system: '从主人这一轮话里提炼长期有用的记忆（偏好/决定/关系/待办/禁忌/事实），只记长期事实，不记一次性任务和流水账。没有就返回 []。只返回 JSON 数组：[{"content":"主人不吃香菜","category":"taboo"}]，category 取 preference/decision/relationship/todo/taboo/fact，最多 3 条。',
        messages: [{ role: 'user', content: '主人说：' + String(prompt).slice(0, 2000) + '\n助手回复：' + String(output ?? '').slice(0, 1000) }],
        temperature: 0,
      });
      save(parseExtractedMemories(reply));
    } catch { /* 模型抽取失败不影响对话 */ }
  }
  return added;
}
