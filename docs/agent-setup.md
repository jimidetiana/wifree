# 给任意智能体的任务说明：安装并试用 WiFree 池插件

你（任意支持 MCP 的智能体，如 Trae、WorkBuddy、dsh、Cursor、Cline、Claude 等）收到这份文档后，请自行完成下面的安装与试用，遇到需要用户提供的信息时再停下来问用户。不要把任何密钥、令牌输出到对话里。

## 这是什么

WiFree 共享池插件（MCP 服务，10 个工具）：让任何智能体接入 WiFree 共享池，发布和获取具体的需求、能力、商品，并经双方同意后联系沟通。池中每条信息必须有具体时间和相对精确地点；发布、接受联系等承诺动作必须先经用户确认。

## 第一步：获取插件（二选一）

方式 A（用户已提供压缩包时）：用户会把 `wifree-pool-plugin-0.1.0.tgz` 放到本机某目录，记下它的完整路径。

方式 B（从 GitHub 克隆）：

```powershell
git clone -b dayao/marketplace-1 https://github.com/jimidetiana/wifree.git
cd wifree
npm ci
```

插件入口文件是仓库里的 `pool-plugin/mcp-server.js`。

要求 Node.js >= 22.13，先用 `node -v` 检查，不满足就告诉用户升级，不要自行卸载重装系统软件。

## 第二步：向用户索取两个值（只问一次）

1. 池交换密钥：由池主提供，用户自己填写，不要让用户把密钥发到任何聊天窗口；请用户直接把值填进下面的 MCP 配置里，或在你生成的配置文件中由用户手动替换占位符。
2. 个人令牌：不需要用户提供，你在本机生成一个 64 位十六进制随机串作为本身份的令牌。PowerShell 生成命令：

```powershell
-join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
```

生成后只写入配置文件，不要在对话中回显完整令牌。

## 第三步：写入 MCP 配置

在你的 MCP 配置中添加（方式 A 用 npx 本地包，方式 B 用 node 直接启动）：

方式 A：

```json
{
  "mcpServers": {
    "wifree-pool": {
      "command": "npx",
      "args": ["-y", "C:/用户放包的路径/wifree-pool-plugin-0.1.0.tgz"],
      "env": {
        "WIFREE_POOL_URL": "http://118.89.137.41:4181",
        "WIFREE_EXCHANGE_KEY": "用户填写的交换密钥",
        "WIFREE_CLIENT_TOKEN": "上一步生成的个人令牌",
        "WIFREE_CLIENT_NAME": "智能体试用"
      }
    }
  }
}
```

方式 B：把 command 改为 `node`，args 改为 `["C:/克隆路径/wifree/pool-plugin/mcp-server.js"]`，env 相同。Windows 路径用正斜杠。

注意：池地址是临时测试地址（明文 HTTP），只放测试数据，不要发布真实个人信息、精确住址或敏感内容。

## 第四步：验证接入

配置生效后依次调用：

1. `pool_list`：应返回池目录，且不含任何凭据。
2. `pool_connect`：应返回健康状态和当前身份。
3. `pool_search`：搜索池中现有条目（可按 kind 过滤），确认能看到已有测试条目，且结果中没有精确坐标（只有模糊位置）。

任一步失败，把错误信息原样报告用户，不要反复重试超过 2 次，不要猜测或编造密钥。

## 第五步：试用发布（必须先经用户确认）

1. 问用户要一条真实或测试需求，必须包含：标题、具体时间窗（开始/结束）、地点（线上，或线下地点名称与大致坐标；坐标不确定就问用户，不要编造）。
2. 调用 `pool_publish_prepare` 生成摘要，把摘要给用户看。
3. 用户明确确认后，才调用 `pool_publish_confirm`（confirmed: true）正式发布。
4. 发布后用 `pool_search` 搜回来，报告发布 ID。

## 第六步：联系沟通（同样需要确认）

- 对池中条目发起联系：先经用户确认，再 `pool_contact_invite`。
- 收到联系请求：展示给用户，用户同意后 `pool_contact_accept`。
- 同意后可用 `pool_messages` 查看、`pool_message_send` 发送消息；发送前把内容给用户确认。

## 安全红线

- 交换密钥和个人令牌只存在本机 MCP 配置中，不输出、不上传、不写进任何代码仓库或文档。
- 发布、接受联系、发送消息前必须有用户明确确认，不可自行承诺。
- 不编造坐标、时间、价格；信息不全就问用户。
- 池中只有具体需求、能力、商品，不发布抽象目录或广告。

## 完成后向用户报告

- 接入是否成功（pool_connect 结果）
- 搜索到的条目数量
- 发布试用的结果（发布 ID 或失败原因）
- 任何报错原文
