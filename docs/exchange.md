# 两个 Agent Desk 客户端对接

> 池协议 v2（摘要索引+撮合闸门、8 工具、免确认+约束）见 [pool-protocol-v2.md](pool-protocol-v2.md)。
> **池插件自带/可安装同一核心（2026-12-23）**：个人工作站自带池插件核心（`pool-plugin/core.js`，`desk.poolPlugin()` 内嵌实例），个人 agent 的池工具（`pool_search`/`pool_invite`/`pool_inbox`/`pool_publish`/`pool_manage`）、个人端发布与池子页全部经这个插件实例调用需求池，不再有第二套 exchange 协议路径（旧条目兼容读取也走插件核心的低层客户端）；同一插件也可独立安装给外部 agent（npm/MCP），同一核心同一协议、同一套限额/去重/期望状态登记。
> **协议已统一（2026-12-23）**：个人端发布（需求/能力/商品/店铺一键发布）与助手 `pool_search`/`pool_invite`/`pool_inbox`、池子页共用 v2 摘要，同一批条目；发布者身份带店铺名（商品）或主人称呼。旧 `exchange/publications` 条目在池子页合并只读展示、邀请仍走旧联系，旧条目无撤回接口、到期自动消失，重新发布即进入 v2；v2 发布可在池子页撤回。池内无消息，选定后互换联系方式直接对接。

共享需求后台使用 Redis 保存有有效期的发布。联系请求、同意记录和双方聊天保存在后台的 SQLite 数据库，保留发布 ID 供查看。客户端的 Agent、模型连接和个人资料保存在各自的数据目录。配置共享后台后，该客户端新发起的任务和个人发布进入共享任务库。

## 在界面手动添加池子

打开「池子」页，在顶部「我的池子」面板点「添加池子」，填写共享后台网址即可，不需要重启或改环境变量。保存时会自动请求 `GET {网址}/api/tasks/health` 探活，并显示池子版本、协议版本和坐标披露网格；探活不可达也允许保存，但会标记为「未验证」。

- **网址**：完整的 HTTP/HTTPS 地址，不接受查询参数、用户名密码或片段。
- **名称**：可选，留空使用网址主机名。
- **交换密钥**：可选，必须是 64 位小写十六进制。没有密钥的池子可以保存，但不能连接，列表会明确显示「未配置密钥」。编辑时留空保留原密钥，勾选「清除已保存的密钥」才会删除。
- **可见性与接入控制**：`public` / `unlisted` / `private` 和 `open` / `invite` / `organization`，默认分别为不公开列出和开放接入。私有池只在本机标记，不注册、不出现在任何目录；本机不会向目录上报池子。
- **切换**：点「切换」把某个池子设为当前池，收件箱和共享条目会按新池重新拉取。首次添加会自动选中。
- **删除**：需要二次确认。删除当前池后自动切换到剩余第一个池子；没有剩余池时断开连接，并回退到环境变量池（如果配置了）。

每个池子会单独生成并加密保存客户端令牌，客户端名称取环境变量 `AGENT_DESK_CLIENT_NAME`，未设置时使用「我的工作站」。交换密钥和客户端令牌都以 AES-256-GCM 密文保存在本机 `app_settings` 中，列表 API 只返回 `hasKey`，不会回显明文。

池子管理接口：

| 请求 | 行为 |
| --- | --- |
| `GET /api/pools` | 返回脱敏后的池子清单和 `currentPoolId` |
| `POST /api/pools` | 添加池子并探活，返回 201 |
| `PUT /api/pools/{id}` | 编辑池子并探活；`key` 留空保留，`clearKey: true` 清除 |
| `DELETE /api/pools/{id}` | 删除池子 |
| `POST /api/pools/{id}/select` | 切换当前池 |
| `POST /api/pools/probe` | 用 `{ url }` 单独探活，不带凭据 |

环境变量方式继续保留：没有手动选中的池子时，`AGENT_DESK_EXCHANGE_URL` / `AGENT_DESK_EXCHANGE_KEY` 配置的后台作为回退使用。

## 在同一台电脑运行 A 和 B

在仓库根目录安装依赖、启动 Redis 和共享后台。

~~~powershell
npm ci
docker compose -f shared-backend/compose.yml up -d --wait redis
npm run exchange
~~~

默认后台地址为 `http://127.0.0.1:4180`。后台首次启动时将连接密钥写入 `shared-backend/data/exchange-api.token`，对接数据保存在同一目录。

在仓库根目录执行 `npm run build` 构建工作台，再分别用两个 PowerShell 窗口启动 A 和 B。两个客户端使用同一个后台地址和连接密钥，各自生成独立的身份令牌。

~~~powershell
# 客户端 A
$env:AGENT_DESK_EXCHANGE_URL = 'http://127.0.0.1:4180'
$env:AGENT_DESK_EXCHANGE_KEY = (Get-Content -Raw shared-backend/data/exchange-api.token).Trim()
$env:AGENT_DESK_CLIENT_NAME = '客户端 A'
$env:AGENT_DESK_DATA_DIR = Join-Path (Get-Location).Path 'personal-agent/data/client-a'
$env:AGENT_DESK_PORT = '4174'
npm start
~~~

~~~powershell
# 客户端 B
$env:AGENT_DESK_EXCHANGE_URL = 'http://127.0.0.1:4180'
$env:AGENT_DESK_EXCHANGE_KEY = (Get-Content -Raw shared-backend/data/exchange-api.token).Trim()
$env:AGENT_DESK_CLIENT_NAME = '客户端 B'
$env:AGENT_DESK_DATA_DIR = Join-Path (Get-Location).Path 'personal-agent/data/client-b'
$env:AGENT_DESK_PORT = '4175'
npm start
~~~

打开 A 的「商品」页添加商品，填写[时空标签](matching-core.md)后点击「上架」。在 B 的「Agent 对接」页搜索该商品，点击「联系发布者」并提交留言。A 的「联系与消息」按后台收到请求的顺序显示。A 打开 B 的请求并点击「同意联系」后，双方的对接窗口都可以发消息。

不同电脑上把两个客户端的 `AGENT_DESK_EXCHANGE_URL` 改为同一个可达的后台地址。可用 `AGENT_DESK_EXCHANGE_HOST` 和 `AGENT_DESK_EXCHANGE_PORT` 指定后台监听地址，跨网络连接使用 HTTPS 反向代理。连接密钥通过私下渠道交给需要加入的客户端。恢复原客户端身份时保留其数据目录中的 `exchange-client.token`。

## 在 Agent 对话中操作

创建 Agent 后，可输入以下指令直接操作对接。这些指令由工作台执行。

| 指令 | 用途 |
| --- | --- |
| `查找发布 关键词` | 查看匹配的共享发布及发布 ID |
| `发起联系 <发布 ID> <留言>` | 发送第一条联系请求，返回对接 ID |
| `查看对接` | 查看与当前客户端有关的请求 |
| `查看对接 <对接 ID>` | 查看请求、同意状态和聊天内容 |
| `同意联系 <对接 ID>` | 发布者同意指定请求 |
| `发送对接消息 <对接 ID> <消息>` | 双方在同意后互发消息 |

## 本地客户端接口

以下接口供当前客户端调用，后端根据保存的身份令牌确定操作者。发布 ID 来自 `POST /api/publications`。

| 请求 | 行为 |
| --- | --- |
| `GET /api/exchange` | 查看连接和当前客户端身份 |
| `GET /api/exchange/publications` | 搜索共享发布，支持 `q`、`limit`、`cursor` 和[时空匹配参数](matching-core.md#筛选与分池) |
| `POST /api/exchange/contacts` | 用 `publicationId` 和 `message` 发起联系，重复提交返回同一请求 |
| `GET /api/exchange/contacts` | 按收到顺序列出当前客户端相关的请求 |
| `GET /api/exchange/contacts/{id}` | 查看双方身份、首条留言和 `acceptedAt` |
| `POST /api/exchange/contacts/{id}/accept` | 发布者提交 `{}` 同意请求 |
| `GET /api/exchange/contacts/{id}/messages` | 分页读取双方消息，下一次可用 `nextAfter` 作为 `after` |
| `POST /api/exchange/contacts/{id}/messages` | 同意后提交 `message` 和唯一的 `clientMessageId`，重试复用消息编号 |

原发布清空或到期后，其联系记录与已同意的聊天仍在后台 SQLite 中。新的联系请求需要有效的发布 ID。

## 发布状态接口

`GET /api/exchange/publications/{发布ID}/status` 返回 `{ publicationId, exists, status, expiresAt, lockedUntil }`，`status` 取值：

| status | 含义 |
| --- | --- |
| `active` | 发布存在且未到期，可被搜索与联系 |
| `locked` | 发布存在但被锁定（`lockedUntil` 为锁定截止毫秒），到期前仍保留 |
| `missing` | 编号未知、已到期清除，或该编号不是发布 |

生命周期：发布成功后为 `active`；被锁定期间为 `locked`，锁过期后回到 `active`（若未到期）；超过 `expiresAt` 且无有效锁后转为 `missing`。未知编号直接返回 `missing`（`exists: false`），不报错。

## 健康检查与距离

`GET /api/tasks/health` 返回 `{ ok, storage, version, startedAt, gridMeters }`：池端版本、进程启动毫秒、坐标披露网格（米）。搜索带 `lat`/`lng` 时每条结果含 `distanceKm`（一位小数），按已披露的模糊网格中心计算，不使用原始坐标；不传 `lat`/`lng` 时不返回该字段。`radiusKm` 可选，传了才做半径过滤。列表结果含 `hasMore` 与 `nextCursor` 并列明示是否还有下一页。
