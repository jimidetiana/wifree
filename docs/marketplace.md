# WiFree 池插件上架清单

插件：`wifree-pool-plugin`（npm，无 scope）0.4.0（发布就绪，当前 npm 已发布 0.3.2），MCP stdio，11 个工具。
官方注册表名：`io.github.jimidetiana/wifree-pool`（`pool-plugin/server.json`，npm 包内 `mcpName` 已同步）。

## 顺序总览

1. npm 发布包（所有市场的前提）
2. 官方 MCP 注册表（许多目录站自动收录）
3. Smithery / Glama / Cline
4. WorkBuddy / Trae 等宿主市场逐个提交

## 各渠道

| 渠道 | 入口 | 步骤 | 谁操作 |
| --- | --- | --- | --- |
| npm | npmjs.com | 注册/登录 npm 账号 → 在打包产物目录 `npm login` → `npm publish`（包已设 public） | 必须用户本人（账号与 2FA）；Muse 备好产物与命令 |
| 官方 MCP 注册表 | registry.modelcontextprotocol.io | 装 `mcp-publisher` → `mcp-publisher login github`（设备码授权）→ 在含 `server.json` 的目录 `mcp-publisher publish` | 登录授权必须用户本人；其余 Muse 可代劳 |
| Smithery | smithery.ai/new | 登录后提交 npm 包/仓库，等待扫描工具清单，补名称描述主页 | 登录必须用户本人；资料 Muse 备好 |
| Glama | glama.ai | 多从 GitHub/官方注册表自动索引，上架后认领列表 | 认领需用户账号；Muse 查收录状态 |
| Cline 市场 | github.com/cline/mcp-marketplace | 提 GitHub issue：仓库 URL、400×400 logo、说明 | Muse 可起草 issue，用户账号提交 |
| WorkBuddy | 插件/连接器市场（开发者中心） | 注册开发者 → 提交连接器/插件资料 → 审核 | 必须用户本人注册与提交；资料 Muse 备好 |
| Trae | Trae 插件/MCP 市场 | 按其开发者入口提交 MCP 配置与说明 → 审核 | 必须用户本人；资料 Muse 备好 |
| dsh 等其他宿主 | 各自 MCP 配置 | 多数支持手动加 MCP 服务；有市场的按其流程 | 用户试用反馈，Muse 修兼容 |

注：各市场入口与审核规则会变，提交时以官网当前页面为准；WorkBuddy/Trae 的确切开发者入口需登录后确认，本文不编造链接。

## 发布前检查

- [ ] `npm run pack:pool-plugin` 生成产物，`npm pack --dry-run` 文件清单正确、无凭据
- [ ] 干净目录解压，MCP 握手与 tools/list 正常
- [ ] README 安装示例（npx）、工具清单、环境变量齐全
- [ ] LICENSE（MIT）与 package.json license 一致
- [ ] server.json 版本与 npm 包版本一致（发新版两处同步 bump）
- [ ] 池地址与交换密钥不写进包与公开文档

## 版本维护

改代码 → 测试 → bump 版本（产物 package.json 由 pack 脚本生成，改脚本里版本号与 server.json）→ npm publish → 官方注册表再 publish 新版本 → 市场自动或手动同步。协议保持向后兼容：新字段只加不改，旧工具不删。
