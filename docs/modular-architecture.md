# 模块化架构（高内聚低耦合）

目标：面板上的模块卡片与代码目录一一对应，不同 AI 接管不同模块时改的是不同目录，合并零冲突。

## 模块清单

服务端 `personal-agent/server/modules/`（每模块 `index.js` 为唯一公共接口，`routes.js` 为路由注册）：

| 模块 | 内容 | 面板卡片 |
|---|---|---|
| core | store（SQLite/凭据）、个人条目路由 | 个人工作站 |
| providers | 模型连接调用 | 个人工作站 |
| chat | 对话、智能体运行 | 个人工作站 |
| exchange | 池客户端、池内对话命令 | 池插件 |
| publications | 发布/状态/到期检查 | 池插件 |
| pools | 手动池子清单 | 池插件 |
| shop | 店铺、店铺页、文案 | 店铺与配送 |
| delivery | geo 距离/配送判定、买家地址 | 店铺与配送 |
| dev-pages | AI 开发页面 | AI 开发 |
| showcase | 一键展示页 | 个人工作站 |
| reconcile | 对账视图、邮箱发件队列 | 协议与守护 |
| schedules | 定时任务、通知 webhook | 个人工作站 |
| agent-inbox | 智能体收件箱路由 | 协议与守护 |

客户端 `personal-agent/client/modules/`：core（api/ui/editors/spacetime）、shop、dev、pools、exchange、personal、agent-inbox、workspace。

组装层只有：`server/desk.js`（状态与业务编排）、`server/http.js`（HTTP/静态/对外端点）、`server/modules/registry.js`（模块路由登记）、`client/App.jsx`、`client/main.jsx`。

## 边界规则

1. 跨模块 import 只能走对方 `index.js`，禁止直达内部文件。`npm run check:boundaries` 守卫，违规即失败。
2. 模块内部文件可互相 import；模块只依赖 `@wifree/shared`（协议包）和 core 提供的存储接口，不依赖其他模块的内部状态。
3. 新路由写进自己模块的 `routes.js`，在 `registry.js` 登记一行；不要往 http.js 里加路由。
4. 存储格式不变原则：模块的持久化仍走 `app_settings` 既有键或既有表，新增键要在模块 index 注释里登记。
5. 测试按模块跑：`npm run test:module -- shop`（映射见 `scripts/run-module-tests.mjs`）；合并前跑全量 `npm test` + `npm run check:boundaries`。

## 新增模块步骤

1. `server/modules/<名>/` 建目录，逻辑文件 + `index.js`（导出公共接口）+ `routes.js`（如需 API）。
2. `registry.js` 登记路由；客户端同理建 `client/modules/<名>/`，App.jsx 只组装入口。
3. `scripts/run-module-tests.mjs` 登记测试映射；面板上建对应模块卡片，顶层设计写清边界。
4. 跑 `npm run check:boundaries && npm test && npm run build`。

## shared 与打包

`shared/` 是正式内部包 `@wifree/shared`（workspace），全仓只此一份源。pool-plugin 分发包零依赖，`pack.mjs` 打包时从 `shared/` 同一源生成 `vendor/` 产物并在 MANIFEST.txt 记录源文件 sha256——vendor 是生成物不是手工副本，禁止手改；改协议只改 `shared/`，重新 pack 即同步。

## 本地副本结构统一方案（D:\affdor 扁平 → monorepo）

现状：本地 `D:\affdor` 是扁平结构（client/server/shared 在根），与仓库 monorepo（personal-agent/、shared-backend/、shared/、backend-shell/、pool-plugin/）不一致，补丁无法直达。统一步骤（在用户机器执行，先备份）：

1. 备份整个 `D:\affdor`（含 data/ 个人数据）到 `D:\affdor-backup-<日期>`。
2. 在新目录 `D:\wifree` 克隆仓库，`npm ci` 后用 Docker Compose 或 `npm run build && npm start` 验证能起。
3. 数据迁移：把旧 `data/agent-desk.sqlite` 与密钥文件复制到新目录 `personal-agent/data/`（格式未变，直接可用）；先在副本上验证登录态/条目/店铺数据都在。
4. 模型连接（Strata 等）配置在数据库内，随数据走；`.env` 类配置按新目录 docs/deploy.md 重填。
5. 验证一周无问题后，旧目录只留备份，之后所有更新走 `git pull`，不再手工打补丁。
6. 若本地有未提交改动，先在旧目录 `git diff` 或逐文件对比，把改动以提交形式搬进新目录对应模块，不要整目录覆盖。
