# WiFree 共享池插件 0.4.0 发布说明（草稿）

> **发布状态**：`wifree-pool-plugin@0.4.0` 已达到发版就绪状态，**尚未发布到 npm 与官方 MCP 注册表**。当前 npm 最新已发布版本仍为 `0.3.2`。
> 下文「剩余发布步骤」中的每一项操作（提交/推送、npm publish、官方 MCP 注册表更新、文档发布声明切换）**均需用户单独批准后方可执行**。

## 一、0.4.0 核心变更

### 1. 公开池目录发现（`pool_list` 扩展）

- `pool_list` 在返回本地已加入池（含可见性/接入控制标注）的同时，默认从公开池目录拉取公开池列表。
- 返回结果附带存活状态与 `joined` 标记，并支持 `q`（关键词）、`region`（区域）、`category`（分类）、`access`（接入方式）筛选。
- 目录地址默认指向内置公开池目录，可通过 `WIFREE_DIRECTORY_URL` 覆盖为自建目录，或设为 `off` 禁用目录发现。
- 目录不可达或返回异常时优雅降级，保留本地池列表并附带错误说明；私有池不进入目录。

### 2. 公开池开放注册工具（`pool_directory_register`）

- 新增 MCP 工具 `pool_directory_register`，插件工具清单由 10 个扩充至 **11 个**：
  `pool_list`、`pool_directory_register`、`pool_connect`、`pool_selftest`、`pool_publish`、`pool_my_publications`、`pool_search`、`pool_invite`、`pool_agent_message`、`pool_desired_state`、`pool_inbox`。
- 向公开池目录开放注册公开池时，目录会自动探活目标池健康接口；本地也会拒绝非 `public` 可见性的池，私有池不可注册。
- 注册成功后，管理令牌仅保存于本机文件（默认 `~/.wifree/directory-registrations.json`，可通过 `WIFREE_DIRECTORY_REGISTRATIONS_PATH` 自定义），目录权限 `0700`、文件权限 `0600`，绝不在工具返回或错误信息中回显。

### 3. 版本单一来源与发布治理

- 版本声明统一收敛至 `pool-plugin/package.json`（`0.4.0`）：
  - `pool-plugin/core.js` 导出 `PLUGIN_VERSION` 读取自同目录 `package.json`。
  - `pool-plugin/mcp-server.js` 握手 `serverInfo.version` 读取 `PLUGIN_VERSION`。
  - `pool-plugin/scripts/pack.mjs` 生成分发包 `package.json` 时复用 `pool-plugin/package.json` 的 `version`。
  - `pool-plugin/server.json` 顶层与 npm 包声明同步为 `0.4.0`。
- `tests/pool-plugin-pack.test.js` 固化一致性与产物验证：校验各处版本一致、工具清单 11 个且与文档逐一对齐，并在干净临时目录中以打包产物（`chmod +x` 后的独立产物，不改仓库模式位）完成 MCP `initialize` + `tools/list` 端到端握手验证。

## 二、发版就绪检查清单

- [x] `pool-plugin/package.json`、`pool-plugin/server.json`、`pool-plugin/core.js`、`pool-plugin/mcp-server.js` 与打包产物版本统一为 `0.4.0`
- [x] 11 个 MCP 工具清单在 `pool-plugin/README.md`、`pool-plugin/SKILL.md`、`docs/install-update.md`、`docs/pool-plugin.md`、`docs/pool-protocol-v2.md`、`docs/agent-setup.md`、`docs/github-install.md` 中逐一对齐
- [x] `docs/install-update.md` 如实标注 `0.4.0` 尚未发布、当前 npm 最新仍为 `0.3.2`
- [x] `npm run pack:pool-plugin` 独立分发包自包含、无第三方依赖、无凭据泄露，干净临时目录模拟 `npx` 启动并完成 `initialize` + `tools/list`（11 工具、`0.4.0`）验证
- [x] `pool_directory_register` 管理令牌落盘权限复核通过（目录 `0700`、文件 `0600`、不回显，POSIX 权限位已加测试守护）
- [x] `npm test` 全绿、`npm run check:boundaries` 通过、`npm run build` 成功
- [ ] 发布前人工核对 `npm pack --dry-run` 文件清单（见下方待批准步骤）

## 三、剩余发布步骤（每步均需用户单独批准）

1. **【需用户单独批准】代码提交与推送**
   - 审阅本次发布治理改动并合入主分支，确认 CI / 本地验证全绿后按需打标（如 `pool-plugin-v0.4.0`）。
2. **【需用户单独批准】发布 npm 包 `wifree-pool-plugin@0.4.0`**
   - 在仓库根目录运行 `npm run pack:pool-plugin` 生成独立分发包（默认输出到 `../dist/wifree-pool-plugin`）。
   - 进入分发包目录运行 `npm pack --dry-run`，复核文件清单、版本号 `0.4.0`、无凭据。
   - 由用户本人完成 `npm login` / 2FA 验证后执行 `npm publish`（包内已配置 `publishConfig.access = "public"`）。
3. **【需用户单独批准】更新官方 MCP 注册表（`io.github.jimidetiana/wifree-pool`）**
   - 确认 npm 已可拉取 `wifree-pool-plugin@0.4.0`。
   - 在包含 `server.json` 的目录执行 `mcp-publisher login github`（设备码授权，由用户本人完成）并执行 `mcp-publisher publish`。
   - 核验官方注册表已展示 `0.4.0` 版本与环境变量声明。
4. **【需用户单独批准】切换 `docs/install-update.md` 发布声明**
   - 确认 npm 与官方 MCP 注册表均已上线 `0.4.0` 后，更新 `docs/install-update.md`：
     - 顶部状态改为 `当前版本：wifree-pool-plugin@0.4.0（npm 已发布，官方 MCP 注册表 io.github.jimidetiana/wifree-pool 已收录）`。
     - 锁定版本示例移除「发布前使用 `@0.3.2`」的过渡备注。
   - 同步更新 `docs/marketplace.md` 与 `pool-plugin/README.md` 中的「尚未发布」标注。
