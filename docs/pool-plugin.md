# 共享池插件架构

池子的信息发布与获取抽离成独立插件，任何智能体可用；本平台个人工作站嵌入同一份代码，不维护两套逻辑。

## 分层

- **核心** `pool-plugin/core.js`（`@wifree/pool-plugin`，零第三方依赖）：池目录（本地池可见性/接入控制标注、公开池目录发现与开放注册；默认目录可由 `WIFREE_DIRECTORY_URL` 覆盖或设 `off` 禁用，私有池不注册、不进目录，注册管理令牌仅存本机不回显）、池对接（健康/身份/池规矩）、一步发布摘要（内含 selftest 钩子、免确认+约束）、搜索摘要、邀请附个人信息卡、收件箱、我的发布管理。协议见 docs/pool-protocol-v2.md。
- **MCP 服务** `pool-plugin/mcp-server.js`：stdio JSON-RPC 2.0，11 个工具 pool_list/pool_directory_register/pool_connect/pool_selftest/pool_publish/pool_my_publications/pool_search/pool_invite/pool_agent_message/pool_desired_state/pool_inbox。凭据走环境变量，stdout 只输出协议消息。
- **技能说明** `pool-plugin/SKILL.md`：摘要原则、问清时间地点、免确认与约束、隐私边界、意见反馈。
- **平台嵌入**：`personal-agent/server/exchange-client.js` 改为调用插件核心的 `createPoolClient`，导出签名与行为不变，工作站池子页与对话发布流程不受影响。

## 边界

- 池里只有具体需求、能力、商品；人没有状态，状态由个人 AI 分析，插件不接受状态维护。
- 发布缺具体时间或地点直接拒绝；现场/配送缺经纬度拒绝，绝不编造坐标。精确坐标只进后端匹配，摘要、错误、日志中不出现；搜索结果由后端脱敏。
- 发布/邀请/选定/状态变更默认免确认，插件约束四道兜底；WIFREE_REQUIRE_CONFIRM=1 开启确认模式。池子不存消息，选定后互换联系方式直接联系。
- 凭据由调用方注入或环境变量读取，核心不落盘、不打印；错误信息会 scrub 凭据。
- 插件不改变共享后台接口语义与数据结构；后端仍是同一套 exchange/publications 与 contacts 接口。

配置与工具说明见 [pool-plugin/README.md](../pool-plugin/README.md)。

## 分发与宿主验证

- `npm run pack:pool-plugin` 生成自包含分发包（默认仓库外 `../dist/wifree-pool-plugin`）：vendor 内部模块、零依赖、含配置示例与文件清单，不含凭据。干净目录仅用 node 启动 MCP 的握手已纳入 `tests/pool-plugin-pack.test.js`。
- 真实宿主形态验证：以 MCP 宿主模拟客户端子进程 stdio 启动分发包，对真实共享后台（本地 Redis）完整走通 initialize、tools/list、pool_list、pool_connect、发布两步（缺时空被拒、prepare 不发送、confirm 无确认被拒）、搜索脱敏、第二身份联系、同意、互发消息。真实 Trae/WorkBuddy 本体尚未实际安装验证，协议为标准 MCP stdio，配置示例已备。
