# 助手长期记忆（轻量自建）

效果好、轻量、零新依赖：不接 Mem0/Letta/Zep 这类外部服务，记忆就存在个人端
现有 SQLite 里，主人完全透明可管。市场方案对比结论见下「为什么自建」。

## 怎么存

结构化事实表 `memories`（`personal-agent/server/modules/core/store.js` 建表，
逻辑在 `personal-agent/server/modules/memory/`）：

- 类别：`preference` 偏好 / `decision` 决定 / `relationship` 关系 /
  `todo` 待办 / `taboo` 禁忌 / `fact` 事实
- 内容、来源（`chat` 对话抽取 / `owner` 主人明说 / `tool` 工具写入）、时间
- 状态：`active` 有效 / `superseded` 已被取代；取代关系双向记录
  （`supersedesId` / `supersededById`），旧条目保留历史可查，不直接删
- 完全相同内容已在有效记忆里时不重复存（`event: NONE`），防抽取污染

## 怎么找

SQLite FTS5 全文检索，`tokenize='trigram'` 支持中文子串。实测：trigram 对
3 字以上词组有效（「幸福小区」可搜），2 字词（「香菜」）查不到，因此短词与
整句走 `LIKE` 兜底，两路合并去重、按命中分与时间排序。个人量级（几千条）
足够快，不需要向量库。

## 怎么写

- 主人明说「记住…」：对话层直接存，不绕模型，类别粗判（不吃/不要→禁忌等）
- 对话抽取：模型在工具循环里顺带调 `memory_save`，提示词要求克制——
  只记长期有用的偏好/决定/关系/待办/禁忌，不记流水账；每轮上限 3 条
- 冲突：新说法与旧记忆冲突时带 `supersedesId` 取代旧的，历史保留
- 删除：工具 `memory_delete` 必须主人确认（`confirm=true`）

## 怎么用（注入）

每轮对话系统提示词注入最多 8 条记忆：与本轮话题检索相关的优先，不足时用
最近的有效记忆补齐（禁忌/偏好/决定靠前）。细节不够时模型再调
`memory_search`。注入文案要求自然用上、不要逐条复述。

## 主人透明

「我的 · 记忆」子菜单：查看、搜索、新增、编辑、删除，勾选可看已被取代的
历史。记忆只存个人端，不进共享池摘要。

## 接口（与 Mem0 对齐，可替换）

形状对齐 Mem0 的 add/search/getAll/delete，以后记忆量大了可把存储层换成
Mem0 自托管，调用方不用改：

- `add({ content | memory | messages, category, source, supersedesId })`
  → `{ results: [{ id, memory, event: ADD|UPDATE|NONE }] }`
- `search(query, { limit, category })`
  → `{ results: [{ id, memory, category, score, createdAt, ... }] }`
- `list({ category, status, limit })`（Mem0 getAll 对应物）
- `update(id, {...})` / `remove(id)`

HTTP：`GET/POST /api/memories`、`PUT/DELETE /api/memories/:id`
（`?q=&category=&status=active|all`）。
助手工具：`memory_search` / `memory_list` / `memory_save` / `memory_delete`。

## 为什么自建（2026-12-22 调研）

- Mem0（约 7 万星，Apache-2.0）：记忆层 API 最成熟，但自托管是
  Postgres+pgvector 一套栈，图记忆等高级功能在付费平台，抽取每轮多花
  token；对单主人个人工作站偏重。
- Letta（原 MemGPT）：整套有状态 agent 运行时，等于把助手搬进它的框架，
  与工作站结构冲突。
- Zep/Graphiti：时序知识图谱，要图数据库，个人场景用不上。
- 收费收的是云托管与运维，不是记忆本身难。存/找/改三件事里，个人量级
  SQLite 全文检索 + 结构化事实表就够，且记忆对主人透明（黑盒向量库做不到）。
