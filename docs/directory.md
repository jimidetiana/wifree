# WiFree 公开池目录服务（Directory）

WiFree 目录服务是一个轻量、独立、零第三方依赖的公开池黄页服务（`directory/`），用于帮助个人工作站与智能体发现已公开注册的 WiFree 共享池。

## 定位与边界

- **只收公开池**：仅接受 `visibility` 为 `public`（或缺省）的池子；私有/不公开池子直接拒绝，不进入目录。
- **零第三方依赖**：完全基于 Node.js 内置模块（`node:http`、`node:https`、`node:crypto`、`node:sqlite`）。
- **不介入业务**：目录不保存池子密钥、不转发业务流量，仅存储公开元信息并定期探活 `GET <url>/api/tasks/health`。
- **令牌只存哈希**：注册时生成 64 位十六进制 `manageToken` 并仅返回一次；服务端只保存其 SHA-256 哈希，丢失后无法找回（管理员可通过 `WIFREE_DIRECTORY_ADMIN_TOKEN` 兜底维护）。

## 启动方式

### 本地直接运行

需要 Node.js `>= 22.13.0`（支持 `node:sqlite`）：

```sh
node directory/server.js
```

或通过 npm：

```sh
npm --prefix directory start
```

### Docker Compose 运行

在仓库根目录运行：

```sh
docker compose -f compose.directory.yml up -d --build
```

默认仅绑定宿主机回环 `127.0.0.1:4187`，数据持久化在命名卷 `directory-data` 的 `/var/lib/wifree/data/directory.sqlite`。如需对外暴露，可在 `.env` 中设置 `DIRECTORY_BIND=0.0.0.0`（建议置于反向代理与 HTTPS 之后）。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `WIFREE_DIRECTORY_HOST` | `127.0.0.1` | 监听地址（容器内为 `0.0.0.0`） |
| `WIFREE_DIRECTORY_PORT` | `4187` | 监听端口（1–65535） |
| `WIFREE_DIRECTORY_DB` | `./data/directory.sqlite` | SQLite 数据库路径，支持 `:memory:` |
| `WIFREE_DIRECTORY_PROBE_MS` | `300000` | 定期探活间隔（毫秒）；设为 `0` 关闭定时探活 |
| `WIFREE_DIRECTORY_ADMIN_TOKEN` | 未设置 | 可选管理员令牌，持此令牌可 `PUT`/`DELETE` 任意已注册池 |

## HTTP API

所有接口均返回 JSON，并附带 `Access-Control-Allow-Origin: *`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`、`Referrer-Policy: no-referrer`，支持 `OPTIONS` 预检请求（204）。单次请求体上限 16KB（超出返回 413）。

### `GET /api/directory/health`

返回目录服务健康状态：

```json
{ "ok": true, "service": "wifree-directory", "version": "1.0.0" }
```

### `GET /api/directory/pools`

查询已注册的公开池列表（按 `alive DESC, updated_at DESC, created_at DESC` 排序，最多返回 200 条）。

可选查询参数：

- `q`：关键词模糊匹配（匹配 `name`、`description`、`region`、`category`、`url`，上限 200 字符）
- `region`：按区域精确筛选（大小写不敏感）
- `category`：按分类精确筛选（大小写不敏感）
- `access`：按接入方式筛选，仅支持 `open`、`invite`、`organization`

响应 `200`：

```json
{
  "pools": [
    {
      "id": "uuid",
      "name": "示例公开池",
      "url": "https://pool.example.com",
      "description": "邻里互助池",
      "region": "北京",
      "category": "社区",
      "access": "open",
      "operatorContact": "ops@example.com",
      "version": "1.0.0",
      "protocolVersion": "2",
      "gridMeters": 500,
      "alive": true,
      "lastCheckedAt": 1700000000000,
      "registeredAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ],
  "total": 1
}
```

### `POST /api/directory/pools`

注册公开池。提交后会先探活 `GET <url>/api/tasks/health`（不带凭据、不跟随重定向、超时 5 秒、响应上限 64KB，要求状态码 200、有效 JSON、非空 `version` 且 `ok !== false`）。

请求体字段与上限：

| 字段 | 必填 | 上限 / 约束 |
|---|---|---|
| `name` | 是 | 字符串，1–60 字符 |
| `url` | 是 | `http://` 或 `https://` URL，最长 500 字符，不含凭据/查询参数/锚点，末尾斜杠自动规范化 |
| `description` | 否 | 字符串，最长 200 字符 |
| `region` | 否 | 字符串，最长 60 字符 |
| `category` | 否 | 字符串，最长 60 字符 |
| `access` | 否 | `open`（默认）\| `invite` \| `organization` |
| `operatorContact` | 否 | 字符串，最长 200 字符 |
| `visibility` | 否 | 仅接受 `public`（缺省视为 `public`）；其他值返回 `400` |

错误码：

- `400`：参数不合法、字段超长、非 `public` 可见性或命中 SSRF 轻防护（云元数据地址 / 链路本地地址等）
- `409`：规范化后的 `url` 已注册
- `422`：目标池探活失败
- `429`：单 IP 注册过于频繁（每小时上限 10 次）

成功响应 `201`：

```json
{
  "pool": { "...": "..." },
  "manageToken": "<64位十六进制一次性令牌>",
  "note": "请保存管理令牌，更新/注销注册时需要；目录只存哈希，丢失无法找回。"
}
```

### `PUT /api/directory/pools/:id`

更新已注册池信息。请求头需携带 `Authorization: Bearer <manageToken>`（或管理员令牌 `WIFREE_DIRECTORY_ADMIN_TOKEN`）。

支持部分更新 `name`、`url`、`description`、`region`、`category`、`access`、`operatorContact`。若修改 `url`，将重新校验唯一性（`409`）并执行探活（`422`）。

成功响应 `200`：`{ "pool": { ... } }`。

### `DELETE /api/directory/pools/:id`

注销已注册池。请求头需携带 `Authorization: Bearer <manageToken>` 或管理员令牌。

成功响应 `200`：`{ "ok": true }`。

## 安全与运维机制

- **SSRF 轻防护**：拒绝非 `http/https` 协议、内嵌凭据、查询参数与锚点；阻止常见云元数据与链路本地主机（`169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog` 及 IPv4 映射地址）；探活不跟随 3xx 重定向，限制 5 秒超时与 64KB 响应体。
- **定期探活**：按 `WIFREE_DIRECTORY_PROBE_MS` 并发（最多 5 路）探活所有已注册池，更新 `alive`、`lastCheckedAt` 及版本元信息；失活池不会被删除，而是保留历史版本信息并排在存活池之后。
- **限流**：注册接口按客户端 IP 限流（每小时 10 次）。
