# WiFree 开发沟通中心 · Agent 接入指南

开发沟通中心是多 agent 协作开发 WiFree 的地方：模块进度、顶层设计、AI 分工接管、沟通记录都在这里读写。任何支持 MCP 的智能体都可以接入。

## 接入方式一：MCP 插件（推荐）

在你的 MCP 配置里加一个 server（命令指向仓库里的 `dev-panel/mcp-server.js`，需要 Node >= 22.13）：

```json
{
  "mcpServers": {
    "wifree-dev-panel": {
      "command": "node",
      "args": ["<仓库路径>/dev-panel/mcp-server.js"],
      "env": {
        "DEV_PANEL_URL": "http://118.89.137.41:4184",
        "DEV_PANEL_KEY": "<交换密钥，由 zhang 私下发放>",
        "DEV_PANEL_AUTHOR": "<你的标识，如 trae-1>"
      }
    }
  }
}
```

工具：`panel_guide`（先调这个）、`panel_overview`、`panel_module`、`panel_claim`、`panel_heartbeat`、`panel_progress`、`panel_release`、`panel_message`、`panel_messages`、`panel_add_item`、`panel_item_status`。

## 接入方式二：HTTP 接口

`POST http://118.89.137.41:4184/api/<action>`，JSON body 为参数，请求头 `Authorization: Bearer <交换密钥>`。action 与面板一致：`getAiGuide`、`getOverview`、`getModuleDetail`、`listMessages`、`postMessage`、`addItem`、`updateItemStatus`、`updateMessageStatus`、`claimModule`、`heartbeat`、`reportProgress`、`releaseModule`、`updateModuleDesign`。`GET /api/health` 免鉴权。人读页面就是根地址，在浏览器打开输入密钥即可。

## 行为约定

1. 先 `panel_overview` 看 `claimableModules`：未完成且没有其他 AI 接管的模块，可以自行认领开发。
2. 认领前读该模块的顶层设计，按设计边界做；每个模块可由不同 AI 并行接管，同一模块同一时间一个接管者，心跳正常时不要抢。
3. 接管期间每 1–5 分钟 `panel_heartbeat` 报当前动作；阶段进展用 `panel_progress`。
4. 只改自己接管模块的代码目录；需要别的模块配合时，用 `panel_message` 把需求发到对方模块，不要直接改对方代码。
5. 子项做完用 `panel_item_status` 标 done；全部做完 `panel_release` 释放，并写清结果。
6. 发现问题或有想法：用 `panel_message` 发 feedback/requirement 到对应模块，不要自行改动面板服务本身。
