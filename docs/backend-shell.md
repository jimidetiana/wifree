# 共享后台壳子（第一版）

## 架构

```text
客户端 → HTTPS 反代 → 网关 :4181 → 共享后台 :4180
运维端 → 监控 :4182 ── GET /api/tasks/health ─→ 共享后台 :4180
                 └── 可选：重启共享后台 / 发 Webhook
```

网关处理对外 API 流量（前置鉴权、限流、封禁和审计）；监控是独立的内网进程，直接探活共享后台，不受网关流量、限流或故障影响。把重启权限只交给监控，两个进程可分别启动和部署。壳子不改共享后台的业务接口，也不改 SQLite 或 Redis 的存储格式。

## 启动

需要 Node.js 22.13 或以上。共享后台可按 [部署文档](deploy.md) 启动，或在准备好 Redis 和项目依赖后从仓库根目录运行 `npm run exchange`。壳子没有第三方依赖。在两个终端从仓库根目录分别运行：

```sh
npm run start:gateway --workspace @wifree/backend-shell
npm run start:monitor --workspace @wifree/backend-shell
```

也可以直接运行 `node backend-shell/start-gateway.js` 或 `node backend-shell/start-monitor.js`。默认两个进程都直连 `http://127.0.0.1:4180`。启动后可从本机检查：

```sh
curl -fsS http://127.0.0.1:4181/api/tasks/health
curl -fsS http://127.0.0.1:4182/healthz
curl -fsS http://127.0.0.1:4182/status
```

`/healthz` 只表示监控自身可以响应；即使共享后台故障仍返回 200。`/status` 返回 `unknown`（尚未完成探活）、`up` 或 `down`，以及最近的检查时间、耗时、HTTP 状态、失败原因（如有）、最近成功和失败时间、连续失败次数、累计探活成败数及重启/熔断状态。探活以收到 HTTP 2xx 为健康，不跟随重定向。进程启动时立即探活，不会重叠执行探活。

## 监控管理界面

监控启动后访问 `http://127.0.0.1:4182/`。页面每 5 秒读取 `/status`，显示上游地址（仅 `host:port`）、运行时间、探活情况、自动重启与熔断、分池统计和最近事件。`/status` 保留原有字段，另有 `uptimeMs`、`upstream`、`autoRestartPaused`、`adminActionsEnabled`、`restart` 摘要和 `events`。事件含时间、类型和详情，按记录顺序最多保留最近 100 条，不落盘，且不含命令输出、Webhook URL 或密钥。

页面和状态接口可免令牌查看，默认不能操作。启用操作时，为监控进程注入至少 16 字符的 `WIFREE_SHELL_ADMIN_TOKEN` 并重启监控。建议从密码管理器取高强度随机 ASCII 令牌；例如在 Bash 中静默输入后启动：

```sh
read -rs -p '监控操作令牌: ' WIFREE_SHELL_ADMIN_TOKEN
printf '\n'
export WIFREE_SHELL_ADMIN_TOKEN
npm run start:monitor --workspace @wifree/backend-shell
```

在页面密码框输入同一令牌；页面只将令牌保存在 `sessionStorage`，可清空输入框移除。操作请求通过 `x-admin-token` 头传递，不写入 URL 或日志。操作未启用时返回 403，令牌缺失或错误时返回 401。

- **立即重启**：`POST /actions/restart`。未配置命令、已有重启在执行或仍在冷却时返回 409。获准时返回 202，结果见事件列表。手动重启不受暂停或熔断阻挡，但仍计入窗口次数、共享冷却和单并发限制，并在事件标记 `manual`。
- **暂停 / 恢复自动重启**：`POST /actions/pause`、`POST /actions/resume`。暂停不影响探活或已在执行的重启。恢复后从下一次失败探活起按原有阈值、冷却与熔断规则判断是否重启。暂停状态仅存内存。

**监控只绑定本机回环地址，不要对外发布端口或通过公开反代暴露。** 令牌只保护操作，不保护只读状态，也不替代传输保护。远程查看请走 SSH 隧道，例如 `ssh -N -L 127.0.0.1:4182:127.0.0.1:4182 user@host`，再打开本机的 `http://127.0.0.1:4182/`。

## 环境变量

未设置或为空时用默认值。数字配置使用正整数，`_MS` 以毫秒为单位。

| 进程 | 变量 | 默认值 | 用途 |
| --- | --- | --- | --- |
| 两者 | `WIFREE_SHELL_UPSTREAM` | `http://127.0.0.1:4180` | 共享后台的 HTTP(S) origin，不含凭据、子路径或 query |
| 网关 | `WIFREE_SHELL_GATEWAY_HOST` | `127.0.0.1` | 监听地址 |
| 网关 | `WIFREE_SHELL_GATEWAY_PORT` | `4181` | 监听端口 |
| 网关 | `WIFREE_SHELL_MAX_BODY_BYTES` | `262144` | 请求体字节上限（256 KiB） |
| 网关 | `WIFREE_SHELL_UPSTREAM_TIMEOUT_MS` | `10000` | 收完客户端请求体后，到读完上游响应的总超时 |
| 网关 | `WIFREE_SHELL_IP_RATE_LIMIT` | `120` | 每来源 IP 每个 60 秒固定窗口的请求上限 |
| 网关 | `WIFREE_SHELL_TOKEN_RATE_LIMIT` | `240` | 每个合法 Bearer 令牌哈希在 60 秒固定窗口内的请求上限 |
| 网关 | `AGENT_DESK_EXCHANGE_KEY` | 未设 | 可选前置校验；设置时从安全来源注入与共享后台相同的 64 位小写十六进制密钥 |
| 网关 | `WIFREE_SHELL_AUTH_FAILURE_WINDOW_MS` | `300000` | 计算连续鉴权失败的滚动窗口 |
| 网关 | `WIFREE_SHELL_AUTH_FAILURE_THRESHOLD` | `20` | 同一 IP 在窗口内连续失败多少次触发封禁 |
| 网关 | `WIFREE_SHELL_AUTH_BAN_MS` | `600000` | 临时封禁时长 |
| 监控 | `WIFREE_SHELL_MONITOR_HOST` | `127.0.0.1` | 监听地址，**不要对外暴露** |
| 监控 | `WIFREE_SHELL_MONITOR_PORT` | `4182` | 监听端口 |
| 监控 | `WIFREE_SHELL_ADMIN_TOKEN` | 未设 | 至少 16 字符；未设置或过短时禁用管理操作 |
| 监控 | `WIFREE_SHELL_PROBE_INTERVAL_MS` | `15000` | 探活间隔 |
| 监控 | `WIFREE_SHELL_PROBE_TIMEOUT_MS` | `3000` | 单次探活超时 |
| 监控 | `WIFREE_SHELL_RESTART_THRESHOLD` | `3` | 触发重启所需连续探活失败次数 |
| 监控 | `WIFREE_SHELL_RESTART_COMMAND` | 未设 | 可执行文件与参数的 JSON 数组；未配置则只告警 |
| 监控 | `WIFREE_SHELL_RESTART_COOLDOWN_MS` | `60000` | 两次重启尝试之间的最短间隔 |
| 监控 | `WIFREE_SHELL_RESTART_WINDOW_MS` | `600000` | 重启熔断的滚动窗口 |
| 监控 | `WIFREE_SHELL_RESTART_LIMIT` | `3` | 窗口内启动第几次重启时打开熔断 |
| 监控 | `WIFREE_SHELL_RESTART_TIMEOUT_MS` | `30000` | 重启命令超时，超时会终止命令进程 |
| 监控 | `WIFREE_SHELL_ALERT_WEBHOOK` | 未设 | 状态 `down`/`up` 和熔断开/关时 POST JSON；建议使用 HTTPS |
| 监控 | `WIFREE_SHELL_ALERT_TIMEOUT_MS` | `3000` | 单次 Webhook 请求的超时 |

## 自动重启

重启命令以 `execFile`（`shell: false`）执行，不拼接 shell 字符串。**只配置可信的可执行文件**，用最小权限运行监控。Docker 示例（将绝对路径换成实际路径，并保留启动共享后台时使用的 Compose 项目配置和密钥注入）：

```sh
export WIFREE_SHELL_RESTART_COMMAND='["docker","compose","-f","/srv/wifree/compose.yml","-f","/srv/wifree/compose.shared.yml","restart","shared-backend"]'
```

非 Docker 示例（须先由运维配置对应的 systemd 服务和重启权限）：

```sh
export WIFREE_SHELL_RESTART_COMMAND='["systemctl","restart","wifree-shared-backend.service"]'
```

同一时刻最多一个重启命令，探活不会等待命令退出。失败的重启尝试也计入熔断；达到上限的那次会执行，之后 `circuitOpen` 保持为 `true`，即使窗口内计数已过期。探活确认恢复后关闭熔断并清空该故障期间的窗口计数；两次重启间的最短间隔仍有效。探活状态变化、重启开始/结果、熔断开/关和告警发送结果写 JSON 行到标准输出；Webhook 通知独立发送，发送失败不影响探活或重启。命令输出和 Webhook URL 不写入事件日志。

## 安全边界

- 网关只允许 `/api/` 下现有共享接口使用的 `GET`、`POST`、`DELETE`；其余路径 404，其余方法 405。仅 `GET /api/tasks/health` 可匿名。其它请求要求 `Authorization: Bearer <64 位小写十六进制>` 和 `x-agent-desk-exchange-key: <64 位小写十六进制>`。配置网关密钥时用恒时比较；未配置时，网关只校验格式，密钥仍由共享后台校验。网关不取代共享后台的业务授权。
- 请求超限返回 413，连接上游失败返回 502，上游超时返回 504。网关缓冲上游响应以便在发送响应头前报告超时，适用于现有的有限 JSON 响应，不用于大文件或流式传输。限流超限返回 429 和以秒表示的 `Retry-After`。网关前置鉴权失败及受保护接口的上游 401 都计入封禁；触发后该 IP 的 API 请求返回 403，探活也不能绕过封禁。匿名探活不清除失败记录。配置网关密钥时，前置鉴权通过且上游未返回 401 即清零；未配置时只以受保护接口的上游 2xx 确认鉴权成功。
- 网关丢弃逐跳头，重写 `X-Forwarded-For`、`X-Forwarded-Proto`，并加上 `nosniff`、`no-store` 和 `no-referrer` 响应头。限流和封禁始终按 socket 对端 IP，不信任客户端转发头；若前置反代集中转发，请求会共用反代 IP 的配额和封禁状态。限流、封禁和监控计数都仅在单实例内存中，重启进程即清空。它们不能替代入口连接/流量控制、分布式限流或 DDoS 防护。
- 网关每个处理的请求写一行 JSON：`time`、`method`、`path`、`status`、`durationMs`、`ip`、`tokenHash`（SHA-256 前 12 位或 `null`）。不记 query、请求/响应体或凭据；路径中的疑似凭据（64 位十六进制片段）也脱敏。审计仍含 IP 和可关联的哈希前缀，应限制日志访问和保留期限。
- 第一版网关入口是 HTTP，**对外提供 API 时应由前置反代终止 HTTPS**（或待后续网关支持 TLS）。不要公开共享后台端口，否则可绕过网关。**监控的页面、`/healthz` 与 `/status` 没有访问鉴权，不要对外发布**；从本机回环地址或通过 SSH 隧道访问。

## 分池与后续部署

`/status.pools` 暂为 `{ "total": null, "note": "pool metrics pending" }`。未来可注入 `poolStatsProvider` 返回可序列化的统计对象，不需要为本版新增共享后台 API，也不改变分池存储或路由。

本版不改 Compose。后续可在构建阶段纳入新 workspace，再将两个入口加为独立服务：网关仅通过 HTTPS 反代对外，监控与共享后台留在内部网络。监控如需容器重启权限，优先用受控的运维接口或宿主机执行器，不直接向容器授予通用 Docker socket 权限。
