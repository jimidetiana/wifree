// 助手轻量自建记忆：结构化事实表 + SQLite FTS5(trigram) 全文检索，零新依赖。
// 接口形状与 Mem0 对齐（add/search/getAll/delete，add 回 {results:[{id,memory,event}]}），
// 以后记忆量大了可把存储层换成 Mem0 自托管，调用方不用改。见 docs/memory.md。
// 中文检索：trigram 分词对 3 字以上词组有效，2 字词（如「香菜」）trigram 查不到，
// 因此短词与整句走 LIKE 兜底，两路合并去重。个人量级（几千条）足够快。
// 冲突处理：新事实带 supersedesId 时旧条目标「已被取代」并保留历史可查，不直接删。
import { randomUUID} from 'node:crypto';
import { field, InputError} from '@wifree/shared/validation.js';

export const memoryCategories = {
preference: '偏好',
decision: '决定',
relationship: '关系',
todo: '待办',
taboo: '禁忌',
fact: '事实',
};
export const memorySources = { chat: '对话抽取', owner: '主人明说', tool: '工具写入'};

const categoryAliases = Object.fromEntries(
Object.entries(memoryCategories).flatMap(([id, label]) => [[id, id], [label, id]]),
);

export function normalizeCategory(value) {
if (value == null || value === '') return 'fact';
const id = categoryAliases[String(value).trim()];
if (!id) throw new InputError('记忆类别应为偏好、决定、关系、待办、禁忌或事实。');
return id;
}

export function normalizeMemoryInput(input = {}) {
const body = input?? {};
// Mem0 形状兼容：add 可传 messages 数组，取最后一条 user 内容。
let content = body.content?? body.memory?? body.text;
if (content == null && Array.isArray(body.messages)) {
content = [...body.messages].reverse().find((m) => m?.role === 'user')?.content
?? body.messages.at(-1)?.content;
}
return {
content: field(content, '记忆内容', 500, { required: true}),
category: normalizeCategory(body.category),
source: Object.hasOwn(memorySources, body.source)? body.source: 'tool',
supersedesId: field(body.supersedesId?? body.supersedes, '被取代记忆编号', 64) || null,
};
}

// 「记住…」直存的类别粗判：只分最明显的，其余归事实，模型抽取时再细化。
export function guessMemoryCategory(content) {
if (/不吃|不要|别|忌|过敏|讨厌|不能|禁止/.test(content)) return 'taboo';
if (/喜欢|偏好|爱吃|爱喝|习惯/.test(content)) return 'preference';
if (/决定|定下来|以后都|从今/.test(content)) return 'decision';
if (/提醒|记得.*(?:去|做|买|交)|待办/.test(content)) return 'todo';
return 'fact';
}

function searchTerms(query) {
return [...new Set(String(query?? '').split(/[\s，。！？、；：,.!?;:「」『』（）()]+/u).filter(Boolean))];
}

function likePattern(term) {
return '%' + term.replace(/[%_\\]/g, '\\$&') + '%';
}

export function createMemory(store, clock = Date.now) {
function present(row, score) {
if (!row) return row;
return {
id: row.id,
memory: row.content,
content: row.content,
category: row.category,
categoryLabel: memoryCategories[row.category]?? row.category,
source: row.source,
status: row.status,
supersedesId: row.supersedesId,
supersededById: row.supersededById,
createdAt: row.createdAt,
updatedAt: row.updatedAt,
...(score!= null? { score}: {}),
};
}

// Mem0 add 形状：回 { results: [{ id, memory, event}]}，event=ADD/UPDATE/NONE。
function add(input = {}) {
const values = normalizeMemoryInput(input);
const now = clock();
if (values.supersedesId) {
const old = store.memory(values.supersedesId);
if (!old) throw new InputError('被取代的记忆不存在。', 404);
if (old.status!== 'active') throw new InputError('这条记忆已被取代，不能再次取代。', 409);
}
// 完全相同内容已在有效记忆里：不重复存，防抽取污染。
const duplicate = store.activeMemoryByContent(values.content);
if (duplicate && duplicate.id!== values.supersedesId) {
return { results: [{ id: duplicate.id, memory: duplicate.content, event: 'NONE'}]};
}
const row = store.insertMemory({ id: randomUUID(),...values, status: 'active', createdAt: now, updatedAt: now});
if (values.supersedesId) store.supersedeMemory(values.supersedesId, row.id, now);
return {
results: [{
id: row.id, memory: row.content, event: values.supersedesId? 'UPDATE': 'ADD',
...(values.supersedesId? { supersedesId: values.supersedesId}: {}),
}],
};
}

// Mem0 search 形状：回 { results: [{ id, memory, category, score,...}]}，只搜有效记忆。
function search(query, { limit = 5, category} = {}) {
const text = field(query, '搜索词', 200);
const capped = Math.min(Math.max(Number(limit) || 5, 1), 20);
const cat = category? normalizeCategory(category): null;
if (!text) return { results: list({ limit: capped, category: cat}).results};
const terms = searchTerms(text);
const hits = new Map();
const bump = (row, score) => {
const prev = hits.get(row.id);
if (!prev || score > prev.score) hits.set(row.id, { row, score: (prev?.score?? 0) + score});
};
// 长词走 FTS5 trigram（bm25 排序），短词/整句走 LIKE 兜底。
const longTerms = terms.filter((term) => [...term].length >= 3);
if (longTerms.length) {
const match = longTerms.map((term) => '"' + term.replace(/"/g, '""') + '"').join(' OR ');
for (const row of store.searchMemoriesFts(match, cat, 50)) bump(row, 2);
}
for (const term of [text,...terms]) {
if ([...term].length < 2 && term!== text) continue;
for (const row of store.searchMemoriesLike(likePattern(term), cat, 50)) {
bump(row, term === text? 3: 1);
}
}
const results = [...hits.values()]
.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)
.slice(0, capped)
.map(({ row, score}) => present(row, score));
return { results};
}

function list({ limit = 100, category, status = 'active'} = {}) {
const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
const rows = store.memories({
status: status === 'all'? null: status,
category: category? normalizeCategory(category): null,
limit: capped,
});
return { results: rows.map((row) => present(row))};
}

function update(id, input = {}) {
const old = store.memory(id);
if (!old) throw new InputError('记忆不存在。', 404);
const values = normalizeMemoryInput({...old,...input, source: input.source?? old.source});
const row = store.updateMemory(id, {...values, updatedAt: clock()});
return present(row);
}

function remove(id) {
if (!store.deleteMemory(id)) throw new InputError('记忆不存在。', 404);
return { deleted: true, id};
}

function counts() {
return store.memoryCounts();
}

// 对话注入：与本轮相关的记忆优先，不足时用最近的有效记忆补齐（偏好/禁忌/决定靠前），
// 上限 8 条防污染上下文。没有记忆时回空串，不注入。
function contextFor(prompt, limit = 8) {
const picked = new Map();
for (const item of search(prompt, { limit}).results) picked.set(item.id, item);
if (picked.size < limit) {
const rank = { taboo: 0, preference: 1, decision: 2, relationship: 3, todo: 4, fact: 5};
const recent = list({ limit: 50}).results
.sort((a, b) => (rank[a.category] - rank[b.category]) || b.updatedAt - a.updatedAt);
for (const item of recent) {
if (picked.size >= limit) break;
if (!picked.has(item.id)) picked.set(item.id, item);
}
}
if (!picked.size) return '';
const lines = [...picked.values()].map((item) => `- [${item.categoryLabel}] ${item.content}`);
return '## 主人记忆（长期事实，与当前话题相关时自然用上，不要逐条复述）\n' + lines.join('\n');
}

return { add, search, list, update, remove, counts, contextFor, present};
}
