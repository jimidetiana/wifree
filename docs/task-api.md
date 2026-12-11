# 任务 API 调用说明

个人 AI 可以通过这个 HTTP 接口向 Agent Desk 推送和查询任务，也可以在处理任务时获取独占锁。默认基址为 `http://127.0.0.1:4173/api/tasks`，调用方需要运行在 Agent Desk 所在的电脑上。

## 连接和认证

服务停止时，先启动 Docker Desktop，在项目目录运行以下命令。首次启动 Agent Desk 所需的依赖和构建命令见 [项目运行说明](../README.md#运行)。

~~~powershell
docker compose -f shared-backend/compose.yml up -d --wait redis
npm start
~~~

在另一个 PowerShell 窗口进入项目目录，读取任务 API 令牌并检查服务。`GET /api/tasks/health` 无需令牌，Redis 可用时返回 `{"ok":true,"storage":"redis"}`。

~~~powershell
$taskApiBase = 'http://127.0.0.1:4173/api/tasks'
$taskApiHeaders = @{
  Authorization = 'Bearer ' + (Get-Content -LiteralPath './personal-agent/data/tasks-api.token' -Raw).Trim()
}
Invoke-RestMethod -Uri "$taskApiBase/health"
~~~

其他接口都需要 `Authorization: Bearer <令牌>`。默认从 `personal-agent/data/tasks-api.token` 读取令牌，使用自定义 `AGENT_DESK_DATA_DIR` 时从对应目录读取。`POST` 请求发送 JSON，并设置 `Content-Type: application/json; charset=utf-8`。

## 接口一览

| 请求 | 用法 | 成功响应 |
| --- | --- | --- |
| `GET /api/tasks/health` | 检查 Redis 连接 | `200`，服务状态 |
| `POST /api/tasks` | 提交任务，使用 `requestId` 去重 | 首次创建 `201`，重复提交 `200`。响应含 `task` 和 `created` |
| `GET /api/tasks` | 列出任务，支持 `q`、`limit` 和 `cursor` | `200`，响应含 `items` 和 `nextCursor` |
| `GET /api/tasks/{id}` | 按 ID 读取任务，必要时带 `Lock-Token` | `200`，任务对象 |
| `POST /api/tasks/{id}/lock` | 获取独占锁，可指定 `leaseSeconds` | `200`，响应含 `id`、`lockToken` 和 `lockedUntil` |
| `DELETE /api/tasks/{id}/lock` | 携带 `Lock-Token` 释放锁 | `200`，`{"ok":true}` |

## 推送任务

| 字段 | 说明 |
| --- | --- |
| `requestId` | 调用方生成的请求编号，必填，最多 128 字符。同一笔推送重试时复用该值。 |
| `title` | 任务标题，必填，最多 160 字符。 |
| `content` | 任务正文，必填，最多 40,000 字符。 |
| `ttlSeconds` | 从创建起保留的秒数，正整数。与 `expiresAt` 二选一。 |
| `expiresAt` | 未来的 Unix 毫秒时间戳。与 `ttlSeconds` 二选一。 |

以下示例创建一条保留十分钟的任务。后续请求使用响应中的 `task.id`。

~~~powershell
$taskInput = @{
  requestId = 'customer-followup-' + [Guid]::NewGuid().ToString('N')
  title = '整理客户回访'
  content = '汇总客户提出的三个问题。'
  ttlSeconds = 600
}
$taskPost = @{
  Uri = $taskApiBase
  Method = 'Post'
  Headers = $taskApiHeaders
  ContentType = 'application/json; charset=utf-8'
  Body = [Text.Encoding]::UTF8.GetBytes(($taskInput | ConvertTo-Json -Compress))
}
$taskSubmit = Invoke-RestMethod @taskPost
$taskId = $taskSubmit.task.id
$taskUri = "$taskApiBase/$taskId"
~~~

响应中的任务含 `id`、`requestId`、`title`、`content`、`createdAt`、`expiresAt` 和 `lockedUntil`。时间字段为 Unix 毫秒时间戳，无有效锁时 `lockedUntil` 为 `null`。

请求超时后，可重新执行 `Invoke-RestMethod @taskPost`。任务仍有效时，后台返回原任务和 `created: false`，保留任务原到期时间。Redis 重启会清空任务和锁，个人 AI 可按需用同一 `requestId` 和新的有效期重推。

## 发布个人条目

工作台通过 `POST /api/publications` 发布个人需求、商品、服务、特长与爱好。发送 `Content-Type: application/json`，请求格式如下。

~~~json
{
  "kind": "skills",
  "id": "cb8b02bd-fd5e-49b0-95a9-0fa512088256",
  "item": {
    "title": "咖啡拉花",
    "category": "兴趣",
    "description": "每周练习心形和树叶拉花。",
    "status": "proficient",
    "details": {}
  },
  "ttlSeconds": 86400
}
~~~

`id` 使用本地条目编号。新条目使用 UUID v4，同一次发布重试时复用编号和内容。发布已有条目时可省略 `item`。`ttlSeconds` 需为正整数秒，默认 86400。`title` 必填，`category` 和 `description` 可省略。

| `kind` | 内容 | `item.details` | `item.status` |
| --- | --- | --- | --- |
| `needs` | 需求 | `budgetCents`、`deadline` | `pending`、`active`、`completed`，默认 `pending` |
| `products` | 商品 | `priceCents`、`stock` | 由发布流程更新 |
| `services` | 服务 | `priceCents`、`unit` | 由发布流程更新 |
| `skills` | 特长或爱好 | 空对象 `{}` | `beginner`、`proficient`、`expert`，默认 `beginner` |

金额字段使用人民币分，库存使用件数。这些字段接受非负整数或 `null`。截止日期使用 `YYYY-MM-DD`，计价单位使用文本，例如 `次`。缺省的可选字段会填入空值。

Agent 的 `publish_personal_item` 工具使用同样的 `kind` 和 `item`，工作台分配编号、校验数据并执行发布。提供完整资料时可以在聊天里说「直接发布服务」「直接上架商品」或「直接发布爱好」。也可以先生成草稿，再回复「确认发布」。

已经登记过的条目可以直接在 Agent 对话中选择。回复「已经登记了」会列出当前类型的本地条目，点选或输入编号后确认发布。也可以说「直接发布爱好：咖啡拉花」，按完整名称匹配已登记的条目后使用原编号发布。

成功响应包含 `publicationId`、本地 `item` 和后台 `task`。`publicationId` 与 `task.id` 相同，重试发布同一版本时复用该编号。后台任务查询会返回 `task.publication` 中的 `kind`、`id` 和结构化 `item`。工作台会保留条目最近一次的发布 ID，并在运行时每 30 秒核对发布状态。

### 按 ID 查询发布状态

在个人管理中打开「查询发布状态」并粘贴发布 ID。个人条目和 Agent 对话的发布回执也可以直接打开查询。

在本机调用 `GET /api/publications/{publicationId}` 可以查询同样的状态。响应包含 `publicationId`、`exists`、`status`、`expiresAt` 和 `lockedUntil`。时间字段使用 Unix 毫秒时间戳。

| `status` | `exists` | 含义 |
| --- | --- | --- |
| `active` | `true` | 发布有效，可以领取 |
| `locked` | `true` | 正被领取方锁定，保留至 `lockedUntil` |
| `missing` | `false` | 后台未找到该发布，例如任务到期或 Redis 清空，两个时间字段为 `null` |

格式错误的 ID 返回 `400`。Redis 不可用时返回 `503`，连接恢复后可重新查询。

## 查询任务

`q` 最多 200 字符，在标题和正文中做包含匹配，英文字母匹配忽略大小写。省略 `q` 时列出所有未到期任务。结果按创建时间由新到旧排列。`limit` 默认 20，可指定 1 到 100。请求下一页时，使用上页的 `nextCursor` 和同一关键词。`nextCursor` 为 `null` 时已到最后一页。

~~~powershell
$taskKeyword = [Uri]::EscapeDataString('客户回访')
$taskSearchUri = $taskApiBase + '?q=' + $taskKeyword + '&limit=20'
$taskPage = Invoke-RestMethod -Uri $taskSearchUri -Headers $taskApiHeaders
$taskPage.items

if ($taskPage.nextCursor) {
  $taskCursor = [Uri]::EscapeDataString($taskPage.nextCursor)
  Invoke-RestMethod -Uri ($taskSearchUri + '&cursor=' + $taskCursor) -Headers $taskApiHeaders
}

Invoke-RestMethod -Uri $taskUri -Headers $taskApiHeaders
~~~

## 锁定和解锁

多个调用方竞争同一任务时，先取得锁的一方可以处理。`leaseSeconds` 为正整数秒，发送 `{}` 时默认锁定 300 秒。锁响应中的 `lockToken` 用于释放锁，也可用于读取到期后仍受锁保护的任务。

~~~powershell
$taskLock = Invoke-RestMethod -Uri "$taskUri/lock" -Method Post -Headers $taskApiHeaders -ContentType 'application/json' -Body '{"leaseSeconds": 300}'
$taskLockHeaders = $taskApiHeaders.Clone()
$taskLockHeaders['Lock-Token'] = $taskLock.lockToken
$lockedTask = Invoke-RestMethod -Uri $taskUri -Headers $taskLockHeaders
$lockedTask

# 任务处理结束后释放锁。
Invoke-RestMethod -Uri "$taskUri/lock" -Method Delete -Headers $taskLockHeaders
~~~

任务到期后会退出列表。有效锁把任务保留到锁到期，持锁方可在此期间携带 `Lock-Token` 按 ID 读取。主动解锁时，Redis 按任务原到期时间清理，已经到期的任务立即删除。

## 常见错误

错误响应的 JSON 含 `error` 字段。

| 状态码 | 含义 |
| --- | --- |
| `400` | 参数或 JSON 格式有误。解锁时缺少有效格式的 `Lock-Token` 也会收到此状态。 |
| `401` | 任务 API 令牌缺失或有误。 |
| `403` | 解锁凭证与当前锁不符，或请求地址或来源未通过校验。 |
| `404` | 任务不存在，或任务已到期且当前请求没有有效锁凭证。 |
| `409` | 任务已有有效锁，或解锁时没有有效锁。 |
| `410` | 任务已到期且仍有锁。锁释放或到期后可以重新推送。 |
| `413` | 请求体超过 256 KiB。 |
| `415` | `POST` 请求需要 `application/json`。 |
| `503` | Redis 暂不可用。可通过健康检查确认恢复后重试。 |
