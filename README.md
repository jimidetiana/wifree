# WiFree

Agent Desk 是一个本地 AI 工作台。你可以在浏览器里配置模型 API，创建带系统提示词的 Agent，安排定时任务，并接收任务结果。

- [个人 Agent 端](personal-agent/) 包含浏览器界面、本地服务和 Agent 数据管理。
- [共享后台](shared-backend/) 提供共享发布、联系请求和双方同意后的消息接口。
- [共享模块](shared/) 提供两端使用的接口协议、参数校验和 Redis 任务存储。

## 运行

安装 Node.js 22.13 或更高版本，在仓库根目录执行 `npm ci`。

### 个人 Agent 端

~~~powershell
npm run build
npm start
~~~

打开 [本地工作台](http://127.0.0.1:4173)。本地服务运行期间，关闭网页也会继续执行任务。计划使用电脑的本地时区。服务重启后，已到期的同一计划会补跑一次，然后继续按计划执行。

### 共享后台

在仓库根目录启动 Redis 和共享后台。

~~~powershell
docker compose -f shared-backend/compose.yml up -d --wait redis
npm run exchange
~~~

共享后台默认监听 `127.0.0.1:4180`。连接密钥、联系请求和聊天记录保存在 `shared-backend/data/`。客户端连接方法见 [Agent 对接运行说明](docs/exchange.md)。

## 接入模型并创建任务

1. 在 **API 接入** 里添加连接。填写请求端点、模型 ID 和服务所需的 API 密钥，使用「测试连接」验证配置。
2. 在 **Agent** 里新建 Agent，选择连接并写入系统提示词。打开 Agent 可以对话，最近的成功对话会作为上下文。
3. 在 **定时任务** 里选择 Agent，填入要执行的指令，设置单次、每日、每周或固定间隔。可以用「立即运行」先检查结果。
4. 在 **消息中心 → 通知设置** 里启用需要的渠道。浏览器通知在页面打开且获得系统权限时显示。通用 Webhook、企业微信、飞书和 Telegram 由本地服务发送。保存启用的渠道后，可以发送测试消息。

## 自定义 HTTP

API 接入提供 OpenAI Chat Completions 兼容格式、Anthropic Messages、Gemini generateContent 和自定义 HTTP。OpenAI 兼容格式内置 DeepSeek、Ollama、LM Studio 和 OpenRouter 预设。

自定义 HTTP 可以选择请求方法，配置 URL、请求头和 JSON 请求体，读取 JSON 或纯文本响应。API 密钥默认使用 Bearer 认证，可以在自定义请求头中覆盖。请求体支持 `{{model}}`、`{{prompt}}`、`{{system}}`、`{{messages}}`、`{{temperature}}` 和 `{{apiKey}}`。`"{{messages}}"` 这样的独立模板值会替换为原始类型。

比如，端点接收一个 `input` 字段，并在 `data.answer` 返回文本。把下面的 JSON 填入请求体，将响应路径设为 `data.answer`。

~~~json
{
  "input": "{{prompt}}"
}
~~~

## 本地数据

配置、对话、运行记录和消息默认保存在 `personal-agent/data/agent-desk.sqlite`。API 密钥字段和 Webhook 地址使用同目录下的 `credentials.key` 加密存储。停掉服务后可备份整个 `personal-agent/data` 目录。备份需要同时保留数据库和凭据文件。

模型请求会向你填写的端点发送提示词和必要的历史上下文。启用外部推送后，任务结果会发送到所选地址。工作台只监听本机地址。

可以通过 `AGENT_DESK_DATA_DIR` 和 `AGENT_DESK_PORT` 环境变量自定义数据目录和端口。运行 `npm run dev` 可启动开发服务。

## 个人 AI 任务后台

[任务 API 调用说明](docs/task-api.md)

两个 Agent Desk 客户端可以连接同一个共享需求后台。后来者联系发布者，发布者同意后双方可以互发消息。[Agent 对接运行说明](docs/exchange.md)

独立运行个人 Agent 端时，任务 API 默认使用本机 `127.0.0.1:6380` 上的 Redis。可通过 `AGENT_DESK_REDIS_URL` 指向自己的 Redis 实例。

Compose 配置使用纯内存模式。Redis 重启后任务和锁会消失，个人 AI 可用原请求编号重新提交任务。

接口基址为 `http://127.0.0.1:4173/api/tasks`。除 `GET /health` 外，所有任务接口需要 `Authorization: Bearer <令牌>`。Agent Desk 首次启动时生成令牌，默认保存在 `personal-agent/data/tasks-api.token`。

| 请求 | 参数和行为 |
| --- | --- |
| `GET /health` | 返回 Redis 是否可用。 |
| `POST /` | 提供 `requestId`、`title`、`content`，以及 `ttlSeconds` 或 `expiresAt` 其中一项。首次提交返回 `201`，任务有效期内重复提交返回原任务和 `200`。 |
| `GET /` | 支持 `q`、`limit` 和 `cursor`。关键词在标题和正文中做包含匹配。返回 `items` 与 `nextCursor`。 |
| `GET /{id}` | 获取未到期任务。已到期但仍锁定的任务可凭 `Lock-Token` 请求头读取。 |
| `POST /{id}/lock` | 传入 `{"leaseSeconds": 300}`，或用 `{}` 接受五分钟的默认值。返回 `lockToken` 和 `lockedUntil`，并发抢锁时另一方收到 `409`。 |
| `DELETE /{id}/lock` | 用 `Lock-Token` 请求头传入锁凭证。提前解锁后，任务按原到期时间清理。 |

在 PowerShell 中推送一条有效期为十分钟的任务。

~~~powershell
$taskApiHeaders = @{ Authorization = 'Bearer ' + (Get-Content ./personal-agent/data/tasks-api.token -Raw).Trim() }
$taskApiBody = @{ requestId = 'weekly-review-1'; title = '回顾本周'; content = '汇总本周工作进展'; ttlSeconds = 600 } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4173/api/tasks' -Headers $taskApiHeaders -ContentType 'application/json; charset=utf-8' -Body $taskApiBody
~~~

`expiresAt`、`createdAt` 和 `lockedUntil` 均为 Unix 毫秒时间戳。加锁后，Redis 键的失效时间取任务到期与锁到期的较晚值。列表查询只展示未到期任务。

## 验证

运行 `npm test` 执行测试，运行 `npm run coverage` 查看后端覆盖率。运行真实 Redis 集成测试时，在 PowerShell 中设置 `$env:AGENT_DESK_TEST_REDIS_URL = 'redis://127.0.0.1:6380'`，再运行上述命令。
