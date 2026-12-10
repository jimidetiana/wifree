# Agent Desk

Agent Desk 是一个本地 AI 工作台。你可以在浏览器里配置模型 API，创建带系统提示词的 Agent，安排定时任务，并接收任务结果。

## 运行

安装 Node.js 22.13 或更高版本，在项目目录执行以下命令。

~~~powershell
npm install
npm run build
npm start
~~~

打开 [本地工作台](http://127.0.0.1:4173)。本地服务运行期间，关闭网页也会继续执行任务。计划使用电脑的本地时区。服务重启后，已到期的同一计划会补跑一次，然后继续按计划执行。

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

配置、对话、运行记录和消息默认保存在 `data/agent-desk.sqlite`。API 密钥字段和 Webhook 地址使用 `data/credentials.key` 加密存储。停掉服务后可备份整个 `data` 目录。备份需要同时保留数据库和凭据文件。

模型请求会向你填写的端点发送提示词和必要的历史上下文。启用外部推送后，任务结果会发送到所选地址。工作台只监听本机地址。

可以通过 `AGENT_DESK_DATA_DIR` 和 `AGENT_DESK_PORT` 环境变量自定义数据目录和端口。运行 `npm run dev` 可启动开发服务。

## 验证

运行 `npm test` 执行测试，运行 `npm run coverage` 查看后端覆盖率。测试使用本地模拟接口。
