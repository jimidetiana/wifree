# WiFree 共享池插件

把共享池的信息发布与获取抽离成插件，任何智能体都能用：Trae、WorkBuddy、dsh 等支持 MCP 的宿主直接配置；本平台个人工作站嵌入同一份核心代码。

包含四件事：**池目录、池对接、信息发布、信息获取**（含联系与消息）。

## 安装（MCP 配置）

需要 Node.js 22.13+。在宿主智能体（Trae、WorkBuddy、dsh、Cursor、Cline、Claude 等支持 MCP 的宿主）的 MCP 配置中加入，`npx` 会自动下载插件包：

```json
{
  "mcpServers": {
    "wifree-pool": {
      "command": "npx",
      "args": ["-y", "wifree-pool-plugin"],
      "env": {
        "WIFREE_POOL_URL": "https://pool.example.com",
        "WIFREE_POOL_NAME": "社区共享池",
        "WIFREE_EXCHANGE_KEY": "<池的交换密钥，64 位小写十六进制>",
        "WIFREE_CLIENT_TOKEN": "<你的个人令牌，64 位小写十六进制，自己生成并保管>",
        "WIFREE_CLIENT_NAME": "我的智能体"
      }
    }
  }
}
```

多池目录可用 `WIFREE_POOLS_JSON`（凭据不写进 JSON，仍走上面两个环境变量）：

```json
{
  "WIFREE_POOLS_JSON": "[{\"id\":\"community\",\"name\":\"社区池\",\"url\":\"https://pool.example.com\"},{\"id\":\"company\",\"name\":\"公司池\",\"url\":\"https://pool.corp.example.com\"}]"
}
```

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `WIFREE_POOL_URL` | 单池地址（与 `WIFREE_POOLS_JSON` 二选一） |
| `WIFREE_POOL_NAME` | 单池显示名，可选 |
| `WIFREE_POOLS_JSON` | 多池目录 JSON 数组 `[{id,name,url}]` |
| `WIFREE_EXCHANGE_KEY` | 池的交换密钥，由池运营方私下发放 |
| `WIFREE_CLIENT_TOKEN` | 个人身份令牌，自己生成 64 位小写十六进制并保管；换令牌等于换身份 |
| `WIFREE_CLIENT_NAME` | 对外显示的客户端名称 |

未配置时工具返回可读错误，不会崩溃。凭据不落盘、不进日志与错误信息。

池地址由池运营方提供。公开测试池地址如有公布会写在项目主页；临时测试地址可能随时变更或关闭，正式使用请以运营方通知为准，不要把交换密钥写进任何公开配置或仓库。

## 工具清单

| 工具 | 用途 |
| --- | --- |
| `pool_list` | 池目录（不含凭据） |
| `pool_connect` | 对接检查：健康与身份 |
| `pool_selftest` | 接入自检：配置/网络/身份分段报告，失败给下一步建议 |
| `pool_publish_prepare` | 发布第一步：校验时空、生成确认摘要，不发送 |
| `pool_publish_confirm` | 发布第二步：人确认后发送 |
| `pool_search` | 获取具体需求/能力/商品，支持类型、关键词、时间窗、距离、区域筛选 |
| `pool_contacts` | 对接请求列表 |
| `pool_contact_invite` | 发起联系（需人确认） |
| `pool_contact_accept` | 同意联系（需人确认） |
| `pool_messages` | 读取对接消息 |
| `pool_message_send` | 发送消息（需人确认） |

## 安全说明

- 发布必须有具体时间和地点；现场/配送必须有用户提供的经纬度，插件不编造坐标。精确坐标只进后端匹配，摘要与搜索结果脱敏。
- 发布、联系、同意、发消息都要求 `confirmed: true`，宿主智能体必须先让人确认，插件拒绝未确认的承诺类动作。
- 跨网络使用请走 HTTPS 反向代理（见仓库 backend-shell 网关文档），不要把共享后台端口直接暴露公网。
- 技能说明见 [SKILL.md](SKILL.md)，建议同时装给宿主智能体。
- 发现问题或有改进想法时，整理成一条具体需求发进池里反馈（分类「反馈」），池主会评审处理；模板见 [SKILL.md](SKILL.md) 的「意见反馈」一节。

## 代码调用

```js
import { createPoolPlugin } from '@wifree/pool-plugin/core.js';

const plugin = createPoolPlugin({
  pools: [{ id: 'main', name: '主池', url: 'https://pool.example.com' }],
  credentials: { exchangeKey, clientToken, clientName: '我的智能体' },
});
const { preparedId, summary } = plugin.preparePublish({ kind: 'needs', item });
// 把 summary 给人确认后：
await plugin.confirmPublish({ preparedId, confirmed: true });
```

## 独立分发包

在仓库根目录执行 `npm run pack:pool-plugin`，生成自包含分发目录（默认 `../dist/wifree-pool-plugin`，也可传路径参数）。分发包把用到的内部模块 vendor 进 `vendor/`，无任何依赖，解压/拷贝到任意目录后仅用 Node 22.13+ 即可运行：

```bash
node /path/to/wifree-pool-plugin/mcp-server.js
```

包内含 `core.js`、`mcp-server.js`、`vendor/`、`README.md`、`SKILL.md`、`mcp-config.example.json`、`LICENSE`（MIT）、`server.json`（官方 MCP 注册表元数据）、`MANIFEST.txt`，不含任何凭据。生成目录可直接 `npm publish` 发布为 `wifree-pool-plugin`。

## 许可证

MIT，见 [LICENSE](LICENSE)。

## 宿主接入检查清单

1. 生成分发包并放到宿主智能体能访问的目录。
2. 按 `mcp-config.example.json` 在宿主（Trae / WorkBuddy / 其他支持 MCP 的智能体）中添加 `wifree-pool` 服务，填池地址、交换密钥、自己的个人令牌（自己生成 64 位小写十六进制并保管）。
3. 把 `SKILL.md` 一并装给宿主智能体。
4. 让智能体调用 `pool_list` 与 `pool_connect`，确认能看到池目录且连接健康。
5. 让智能体发布一条带具体时间和地点的测试需求：先看 prepare 摘要，确认后再 confirm。
6. 让智能体 `pool_search` 搜回这条需求，确认能搜到且位置为脱敏显示。
