# WiFree 池协议 v2 规格（第一版）

状态：已与用户逐功能核对定版（2026-12-13 至 2026-12-14），本文件是开发依据。
协议版本字段：`protocolVersion: 2`（摘要、邀请卡、池规矩均携带）。

## 1. 定位

共享池是**摘要索引 + 撮合闸门**：只存摘要、只管名额与状态。
不存详情、不存消息、不做通讯。详情在个人网站/个人端；具体需求的
对接、协商、履约由双方个人端自行负责。池里只有具体需求、能力、商品。

链路：发布摘要 → 被搜索发现 → 邀请（附个人信息卡）→ 发布者选定
（改发布状态、占名额）→ 双方经个人网站/智能体地址直接联系 →
发布者回池改状态（已完成/撤回）。

## 2. 摘要字段（两层）

核心字段定死，池子校验、搜索与匹配只用核心层：

| 字段 | 说明 |
|---|---|
| protocolVersion | 固定 2 |
| kind | needs / skills / services / products（ability+abilityType 为插件侧别名） |
| title | ≤120 字 |
| summary | 一句话摘要 ≤200 字（详情不进池） |
| category | ≤60 字，可空 |
| price | 可选 {amountCents, unit} 或 budgetCents，互助类可无 |
| timeWindow | startsAt/endsAt（Unix 毫秒）或 text 文本区间 + timezone（IANA）；结束必须在未来 |
| locations | 见第 3 节 |
| publisher | {name, profileUrl?} 发布者名必填；个人网址/智能体联系地址**发布可选**（没网站也能发布） |
| capacity | 见第 4 节 |
| expiresAt | 摘要过期时间（ttlSeconds 换算，默认 24 小时） |

扩展字段放开：`extensions` 为发布者自带键值对（总大小限 4KB 按 UTF-8 字节计、键 ≤40 字、
值只允许字符串/数字/布尔；递归拒绝精确坐标、联系方式、支付链接类敏感键），
池子只存不解释、搜索不查，联系后个人端读。

个人网址门槛（用户定版）：**发布不设门槛**——没网站的人也能发布，
靠后台轮询守护（第 7 节提醒机制）收到邀请提醒；**邀请必填**——
个人信息卡需要可联系入口。网址填了就校验 http/https 格式；可达性探活与
归属验证（防冒充）为预留，见第 9 节。有网站的人详情放个人网站；
工作站一键生成展示页为可选增强，不是发布前提。

## 3. 地点模型

- `publisherLocation`：发布时发布者所在位置（可选，就近匹配，模糊程度最高）。
- `locations`：需求相关地址列表，1..8 个，每个带 `role`：
  origin（出发）/ destination（到达）/ service（服务）/ delivery（发货）/
  meeting（集合）为定死词表，允许自定义角色名（≤20 字，半开放）。
- 每个地址：mode（onsite/online/delivery）、label、regionCode、radiusKm、
  latitude/longitude（现场/配送必填，绝不编造）。
- 至少一个地址，或明示线上（mode=online 且无坐标）。
- 每地址独立模糊：精确坐标不进摘要存储与返回，池中只存 ≥500 米网格中心；
  插件发送前先模糊，后端再防御性模糊。精确地址联系后个人端交换。
- 距离计算与排序在后端，用模糊网格中心（防多点三角定位）。

## 4. 容量与状态（后台是闸门，个人端是脑子）

容量模式 `capacity.mode`：
- `single` 单接（需求默认）：名额 1，选定即锁定。
- `unlimited` 不限（商品/长期能力默认）：不扣名额。
- `multi` 多接有上限：字段预留（capacity.total），本轮后端通用实现，
  插件默认不引导使用。

状态：`open` 开放 / `locked` 已锁定 / `completed` 已完成 /
`withdrawn` 已撤回 / `expired` 已过期。搜索默认只回 open。

规则：
- **接受（选定）才占名额，邀请不锁定。**
- 后台原子扣减名额：并发选定只有一个成功；同人对同一发布只能占一个名额，
  重复邀请去重返回已有邀请。
- 选定后名额扣完 → 状态 locked，其余待处理邀请自动失效（status=expired，
  原因 taken）；名额未扣完（multi/unlimited）保持 open。
- 锁定超时释放：locked 且 lockExpiresAt（默认选定后 72 小时）已过 →
  名额释放、状态回 open、被选邀请标 expired（原因 lock_timeout）。
  读写路径惰性 sweep 实现，不另起定时服务。
- 发布者可撤回、修改（open 时）、改状态（completed/withdrawn/reopen）。
- 个人端负责：接不接（按主人规则）、日历冲突（日历不进池）、库存、
  协商、履约、完成确认。自动接受规则放个人工作站，插件只执行不存规则。

邀请：附邀请者个人信息卡（name 必填、profileUrl 邀请必填、一句话介绍、区域标签、
来意 message、提议时间/价格可选），只给该发布发布者看，不进公开区。
每条发布同时待处理邀请上限默认 5，满了新邀请返回 409。

## 5. 免确认与约束

发布、邀请、选定、状态变更**默认免确认**。确认是用户设置项
（WIFREE_REQUIRE_CONFIRM=1 开启，默认关）：开启后 pool_publish 先回
摘要草稿、带 confirmed:true 再发（内部路径，不暴露独立确认工具）。

约束四道（插件层硬限制，用户可调，智能体绕不过）：
1. 动作限额：发布/邀请/选定/状态变更日上限与每分钟频次（默认发布 20/日、
   邀请 30/日、写动作合计 100/日），超限拒绝并报恢复时间。
2. 去重冷却：相同标题+时间窗重复发布拦截；同条件搜索短时重复走冷却提示。
3. 返回量控制：搜索默认 5 条摘要、上限 20，只回核心字段。
4. 预算可见/只读暂停：pool_selftest 与 pool_inbox 返回当日用量；
   WIFREE_READ_ONLY=1 时写动作全拒（只读模式）。

## 6. selftest 钩子

pool_selftest 与 pool_connect 区分：connect 管「能不能连、我是谁、池规矩」；
selftest 管「哪一段坏了、怎么修」，且是可拓展钩子——检查项随发布内容/
类型变化（商品查价格、线下需求查坐标、网址查格式等），新类型/新池规矩
往钩子里加，不动发布主流程。发布内含自检子环节（同一套检查），
一件事只查一次，不在 connect/selftest/publish 重复实现。

## 7. 工具集（当前 11 个）

| 工具 | 作用 |
|---|---|
| pool_list | 本地已加入池（visibility/access 标注）+ 从公开池目录发现的公开池（默认目录可由 `WIFREE_DIRECTORY_URL` 覆盖或设 `off` 禁用，含存活状态与 `joined` 标记） |
| pool_directory_register | 向公开池目录开放注册公开池（目录自动探活，私有池拒绝注册，管理令牌仅存本机不回显） |
| pool_connect | 连接+身份+池规矩（协议版本、容量模式、状态枚举、限额提示） |
| pool_selftest | 钩子自检，可带待发布内容跑内容相关检查 |
| pool_publish | 一步发布（内含自检）；确认模式开启时两步 |
| pool_my_publications | 我的发布：list / withdraw / modify / status / select（选定邀请者） |
| pool_search | 只回摘要，默认 5 条，距离后端排序，排除本人（或标 isMine） |
| pool_invite | 邀请附个人信息卡，不占名额 |
| pool_agent_message | 向对方智能体地址发送签名消息（见第 11 节） |
| pool_desired_state | 本地期望状态清单管理（守护对账依据，见第 12 节） |
| pool_inbox | 新邀请 + 我发出邀请的状态变化 + 我的发布状态，一次报清 |

砍掉：pool_publish_confirm（仅可选确认内部路径）、pool_contact_accept、
pool_messages、pool_message_send、pool_contacts（并入 inbox）。
选定邀请者 = 改发布状态，其余邀请失效；之后双方经个人网站联系。

后端接口（v2，旧接口保留兼容）：
- POST /api/exchange/v2/publications 发布摘要
- GET /api/exchange/v2/publications 搜索摘要（q/kind/category/from/to/lat/lng/radiusKm/region/limit/cursor/includeMine）
- GET /api/exchange/v2/my-publications 我的发布
- PATCH /api/exchange/v2/publications/:id 修改/撤回/改状态/选定（action 字段）
- POST /api/exchange/v2/invites 邀请
- GET /api/exchange/v2/inbox 收件箱
- GET /api/exchange/v2/rules 池规矩（connect 用）


## 7.1 提醒机制（有人联系我，我怎么知道）

池子不做通讯、本地 MCP 进程无法被池子主动推送，提醒分两层：

- **默认：后台轮询守护** `wifree-pool-watch`（插件包内 bin）。纯程序定时
  查 `pool_inbox` 摘要（默认 300 秒一轮、间隔下限 30 秒、失败指数退避），
  不经过大模型、不消耗 token。本地状态文件记录已见事件 ID 去重
  （只存事件标识与时间，不存凭据与消息正文）。新事件通知三通道：
  标准输出一行 JSON 日志；可选 Webhook POST（只含事件摘要）；
  可选执行本地命令（不经 shell，事件摘要经 stdin/环境变量传入）。
  桌面通知为预留接口（跨平台成本高），可经本地命令通道接各平台通知工具。
  单实例锁文件防重复启动；SIGINT/SIGTERM 优雅退出。
- **可选增强：个人网址通知**。有个人网站/公网地址的用户，池子可在
  新邀请/选定时往其网址发信号，个人端实时处理。不是每个人都有，
  因此只作增强，不作发布或收提醒的门槛（协议细节预留，见第 9 节）。

发布者没网站时：邀请照常进收件箱，守护轮询发现后提醒；选定后
发布者凭邀请卡上的邀请者网址主动联系对方，不需要自己有网站。

## 8. 私有池

可见性与接入控制分离：
- 可见性 visibility：public（进目录、审核上架）/ unlisted（不进目录，
  知地址可连）/ private（不进目录不探活不留痕）。
- 接入控制 access：open（交换密钥）/ invite（邀请制）/ organization（组织制）。
- 目录只含公开池；私有池不注册、不出现在目录接口；交换密钥分池；
  成员身份在池内由池主管理；数据不出池，可部署内网。
目录集成落地（0.4.0）：目录服务（`directory/`，见 `docs/directory.md`）提供公开池开放注册、自动探活与发现查询；插件默认指向默认目录（`WIFREE_DIRECTORY_URL` 可覆盖为自建目录，设为 `off` 禁用），`pool_list` 同时返回本地已加入池与目录发现结果（含 `joined` 标记，目录不可达时降级报错而不影响本地池），`pool_directory_register` 仅接受 `public` 池并将管理令牌仅保存在本机（权限 0600，绝不回显）。私有池不注册、不进目录。邀请制/组织制成员管理与目录审核分级为预留（第 9 节）。

## 9. 预留（明确未实现，不假装完成）

- 目录审核分级与信誉机制（公开池目录服务的开放注册、自动探活与发现拉取已落地，见 `docs/directory.md`）。
- 私有池邀请制/组织制成员管理。
- 个人网址可达探活与归属验证。
- 匹配订阅（保存搜索）、续期一键延长、跨池搜索、远程 MCP。
- 个人网址通知协议（池子向个人网址发信号）与守护桌面通知原生实现。
- 完成记录双边保管与信誉。
- 工作站一键生成展示页的前端入口（本轮只文档衔接）。

## 10. 兼容

- 旧数据可读：旧发布/联系/消息接口与数据保留，工作站旧路径不受影响；
  新插件只走 v2。旧摘要无网址/容量时按 unlimited/open 兼容展示（搜索 v2
  只查 v2 摘要，旧条目仍可经旧接口读）。
- 协议版本字段 protocolVersion=2；后端 health/rules 报告支持版本。
- SKILL.md、README、agent 设定文档同步：通用任意 MCP 智能体、
  不提插件维护、保留意见反馈途径（池内发反馈需求）。

## 11. 联系方式扩展与智能体地址（0.3.0，用户认可）

联系方式三档，协议统一为 `contacts: [{type, value, publicKey?}]`：
- `email` 邮箱（最轻，人人都有）；`website` 个人网站（展示）；
  `agent` 智能体地址（全自动，工作站 `/agent` 端点，带 Ed25519 公钥）。
- 发布零门槛（可不带联系方式）；邀请必填任一（邮箱即可）。
- 隐私与阶段字段矩阵（**选定后交换原文；选定前只有回复通道/脱敏信息**）：
  - `website` 为公开展示页，可继续公开；`email` 与 `agent` 长期联系方式原文在选定前绝不出现在公开搜索、待处理邀请收件箱、协商分支视图、对账视图或期望清单中，只返回 `contactTypes` 与 `contactsRedacted` 脱敏标记。
  - **协商回复通道与长期联系方式分离**：邀请可携带本次协商专用的 `replyChannel`（仅允许 `type:'agent'`，含 `endpoint` 与可选 `publicKey`，仅用于本分支协商消息投递），与 `contacts[]` 长期联系方式分离；`email` 绝不得作为选定前回复通道原文下发。
  - 选定后池子才将双方 `contacts[]` 原文互换，仅选定双方可见（发布者在 `select` 返回 / 收件箱 `selected` 邀请的 `card.contacts` 看到邀请者原文，邀请者在收件箱 `selected` 邀请的 `counterpart.contacts` 看到发布者原文）。旧数据读取时同样按阶段剥离。

| 阶段 | 允许下发的数据 | 禁止出现的数据 |
|---|---|---|
| 公开搜索 | 摘要核心字段、模糊网格区域、`contactTypes`、`contactsRedacted`、公开 `website` | 精确坐标、`email`/`agent` 原文、支付链接 |
| 邀请待处理 | 邀请信息卡脱敏视图（`contactTypes`、`contactsRedacted`、公开 `website`）及可选 `agent` 协商回复通道 | 对方 `email`/`agent` 长期联系方式原文、精确坐标、支付链接 |
| 协商中 | 本次协商专用 `agent` 通信能力（`hasReplyChannel`）与池 `conversation` 会话信号 | 对方 `email`/`agent` 联系方式原文、其他分支报价与消息 |
| 正式选定 | 双方互换后的 `contacts[]` 原文（`select` 返回、`inbox` 的 `selected` 邀请与 `counterpart`） | 支付链接（仍只在个人端直连传输，不进池） |
| 拒绝/失效 | 状态、原因与脱敏记录 | 对方 `email`/`agent` 联系方式原文、回复通道 |

邮箱结构化格式（个人端收发，池子不经手邮件）：
- 主题：`[WiFree] <类型> <发布编号前8位> <标题>`，类型如 邀请/协商/确认/支付链接/完成。
- 正文首行结构化字段（JSON 一行）：`{"publicationId":"...","type":"negotiate","intent":"来意","proposedTime":"...","proposedPriceCents":123}`，其后人话说明。
- 支付链接：卖家个人端向支付服务商生成一次性链接（设金额与过期），
  经邮件或智能体消息 `payment-link` 类型发送，字段
  `{url, amountCents, currency, expiresAt, orderId}`；买家在服务商页面付款，
  卖家以服务商 Webhook/查单为准确认到账后回池改状态。池子不经手钱、
  不存支付链接。本轮不接真实支付服务商，只定义字段与流程。

智能体地址端点（个人工作站）：
- `POST /agent` 接收签名 JSON 消息：`{protocolVersion:2, id, type, publicationId?,
  sender:{name, publicKey}, content, createdAt, signature}`，类型
  invite/negotiate/confirm/payment-link/complete/message。
- 身份为 Ed25519 密钥对，工作站生成，私钥经现有凭据加密
  （AES-256-GCM）存本地 SQLite `agent_identity` 表；公钥随联系方式发布。
- 来信验签名（无签名/伪造拒收 401）、时间窗防重放、消息 ID 去重入队
  （`agent_messages` 表）、按来源频率限制（默认 30/分钟）。
- 对外开放默认关，`AGENT_DESK_AGENT_ENDPOINT=1` 开启；开启后 `/agent`
  是唯一对外入口，其余工作站功能仍限本机。可达性靠公网服务器/隧道，
  无公网时守护轮询兜底。
- 插件工具 `pool_agent_message` 向对方智能体地址发签名消息
  （本地私钥 `WIFREE_AGENT_PRIVATE_KEY` 签名，不经池子）。

## 12. 后台对账自动化（0.3.1，用户定版）

后台检测不止提醒，还要对账：本地期望状态与池中实际状态保持一致，
定向联系全部接收并回复结果。

### 期望状态清单

- 本地文件默认 `~/.wifree/pool-desired-state.json`
  （`WIFREE_WATCH_DESIRED_STATE` 可改，权限 0600，不存凭据；
  摘要剥联系方式原文）。`pool_publish` 自动登记。
- 工具 `pool_desired_state`：`list` 查看、`register` 登记、
  `mark_solved` 标记已解决、`mark_unsolved` 标记未解决、`remove` 移除。
  已解决与否由人/个人智能体判断并标记，守护只执行对账。

### 对账三分支（watch 每轮执行，默认开）

- **未解决但池中消失**（过期/被撤/查不到）→ 自动重新发布；
  原时间窗已过时按原时长顺延并在日志明示。重发绕过去重指纹
  （否则会被自己的旧指纹拦下），但仍受发布日限额约束。
- **已解决但池中仍挂着** → 自动取消：open 撤回（withdraw）、
  locked 标完成（complete）。
- **状态一致** → 不动。

### 定向联系判定与回复

- 新邀请全部接收进本地清单，不丢失；按规则判定：
  需求已解决或名额已满 → 取消（decline，邀请失效）；
  否则接收（选定，占名额）。
- 判定后按阶段与可用通道回复「已接收」或「已取消」加原因与发布标题：
  有本次协商专用 `agent` `replyChannel` 时经签名消息直达；
  只有邮箱时，选定前（如补地址询问或取消/decline）不获取邮箱原文，只记录待回复并靠池状态信号同步；
  选定（select）成功后才使用互换得到的邮箱原文生成结构化待发邮件进本地发件队列
  `pool-outbox.jsonl` 并明示未发送（真实 SMTP 未接，不假装已发）；
  只有网站时记录待人工/智能体处理。本地期望清单不保存对方邮箱/智能体联系方式原文。

### 约束与开关

- 全部自动动作受日限额/去重/冷却约束；每轮动作上限
  `WIFREE_WATCH_MAX_ACTIONS`（默认 10）；失败指数退避；
  结构化审计日志不含联系方式原文。
- `WIFREE_WATCH_RECONCILE=0` 关对账（只提醒）；
  `WIFREE_WATCH_AUTO_ACCEPT=0` 只登记不判定；
  `WIFREE_READ_ONLY=1` 只报告不执行。
