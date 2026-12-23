# 助手数据接口（工作站工具）

个人 AI 能读写主人整个工作站的数据。模型接口无原生 function calling，
沿用现有 JSON 工具协议：模型输出
`{"tool":"workstation_tool","arguments":{"name":"list_orders","args":{}}}`，
工作台执行后把结果回喂，模型再用人话回答（`chat.js` 工具循环，最多 4 次）。
每轮对话系统提示词附实时概览（计数/状态，不含精确地址与密钥），
模型不支持工具时也能据概览回答大概，细节需工具。

## 个人信息

「我的 · 个人信息」填写姓名/称呼/电话/邮箱/个人网址/简介/所在地区与常用地址（多条）。
存个人端 `app_settings.profile` + `app_settings.addresses`。
电话/邮箱/精确地址不进共享池摘要；邀请时附信息卡、选定后互换原文；
下单与展示页联系方式自动复用预填。

## 工具清单

读：`overview` 全站概览、`get_profile`、`list_addresses`、
`list_items`/`get_item`（needs/skills/services/products）、`get_shop`、
`list_orders`、`list_pools`、`pool_my_publications`、`pool_inbox`、`pool_search`、（池工具全部经工作站自带的池插件核心调用需求池，与外部 agent 独立安装的插件同一核心同一协议）
`agent_inbox`、`list_dev_pages`/`get_dev_page`（不含 HTML 源码）、
`showcase_info`、`settings_overview`（模型/Agent/定时任务，不含密钥原文）、
`memory_search`/`memory_list`（长期记忆，见 docs/memory.md）。

写：`update_profile`、`save_address`、`create_item`、`update_item`、
`set_item_solved`、`publish_item`（已有条目发布到池子）、`update_shop`、
`update_order`（确认/完成/取消、确认已收款）、`mark_agent_message_read`、
`pool_manage`（撤回/完成/重开/选定/拒绝）、`pool_invite`（附个人信息卡）、
`memory_save`（记长期记忆，每轮≤3 条，冲突带 supersedesId 取代旧的）。

危险：`delete_address`、`delete_item`、`memory_delete` 必须主人明确确认后带 `confirm=true`，
否则只返回待确认提示不执行。

## 约束

- 写默认免确认，每轮对话写 ≤10 次、池子写 ≤5 次，超限报错如实告知。
- 密钥原文永不进工具结果：设置只回概览、池子只回公开字段、收款码图片剥掉只回有无。
- 精确地址助手可读（主人自己的数据），但不进池摘要、不写进发布标题/摘要。
