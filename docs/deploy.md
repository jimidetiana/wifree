# Docker Compose 部署

## 一键启动

安装 Docker Engine 或 Docker Desktop，并确认 `docker compose version` 可用（Compose v2）。在仓库根目录运行：

```sh
docker compose up --build
```

打开 [本地工作台](http://127.0.0.1:4173)。默认只启动个人端和 Redis，不需要在宿主机安装 Node.js 或配置共享密钥。需要后台运行时，改用 `docker compose up -d --build`；可用 `docker compose ps` 查看健康状态。

## 可选：启用共享后台

同时加载 `compose.shared.yml`，个人端会通过容器网络连接 `http://shared-backend:4180`，任务和发布改走共享后台，不会迁移已有的临时任务。两端使用同一个 `AGENT_DESK_EXCHANGE_KEY`，未设置或为空时 Compose 拒绝启动共享模式。密钥须为 64 位小写十六进制字符。

以下以 Bash 和 OpenSSL 为例，在仓库外生成并复用密钥，不将它打印到终端：

```sh
key_file="$HOME/.wifree-exchange.key"
if [ ! -f "$key_file" ]; then
  (umask 077; openssl rand -hex 32 > "$key_file")
fi
export AGENT_DESK_EXCHANGE_KEY="$(cat "$key_file")"
docker compose -f compose.yml -f compose.shared.yml up --build
```

已有密钥时，可从密码管理器等安全来源注入环境变量。不要提交密钥文件，也不要分享含变量值的 `docker compose config` 或 `docker inspect` 输出。

## 端口与远程访问

- 个人端只发布 `127.0.0.1:4173`；共享后台启用时只发布 `127.0.0.1:4180`。Redis 仅加入内部容器网络，不发布宿主机端口。
- 建议使用当前受支持的 Docker 版本。Docker Engine 28 之前的版本中，同一二层网络的其他主机可能访问发布到回环地址的端口。
- `AGENT_DESK_HOST` 只控制个人端监听地址：非容器运行默认 `127.0.0.1`，容器内设为 `0.0.0.0`，不改变应用对 `Host` 和 `Origin` 的本机限制。
- 不要直接将任何服务端口暴露到公网。个人工作台没有登录认证，远程访问优先用 SSH 隧道，例如 `ssh -N -L 127.0.0.1:4173:127.0.0.1:4173 user@server`，再在客户端打开 `http://127.0.0.1:4173`。
- 如需对外提供共享接口，保留回环绑定，在前面配置反向代理、HTTPS 和访问控制。个人端的本机 `Host`/`Origin` 校验不兼容直接挂在公网域名下，不要通过去掉检查来公开它。

## 数据与备份

个人数据保存在 `personal-data` 命名卷；共享后台使用独立的 `exchange-data` 命名卷。两端各自在卷中的 `/var/lib/wifree/data` 保存 SQLite 和凭据文件，容器重建不会清空这些卷，也不会自动导入非容器版的数据目录。Redis 沿用内存模式，停止或重建 Redis 会清空临时任务和锁。

备份时先停止写入，再归档整个目录（包括凭据和 SQLite 伴随文件），不要只复制数据库：

```sh
backup="$HOME/wifree-personal-$(date +%Y%m%d-%H%M%S).tar.gz"
docker compose stop personal-agent
(umask 077; docker compose run --rm --no-deps -T personal-agent tar -C /var/lib/wifree/data -czf - . > "$backup")
docker compose up -d
```

共享模式下，所有命令都带上 `-f compose.yml -f compose.shared.yml`，并保持密钥已注入。先停止 `personal-agent` 和 `shared-backend`，分别归档两个服务的数据卷（将归档命令中的服务名替换为 `shared-backend` 并使用不同文件名）。限制备份文件的访问权限，另行安全保存共享连接密钥。

## 常见问题

### 拉取镜像失败（Bad Gateway / 连接超时）

构建需要从 Docker Hub 拉取 `node:24-bookworm-slim` 和 `redis:7.4-alpine`。如果报错类似 `failed to resolve source metadata ... Bad Gateway`，通常是本机配置的镜像源已失效，而不是项目代码的问题。例如 Docker 官方中国镜像 `registry.docker-cn.com` 已关停，仍在配置里就会报这个错。

在国内网络下，可在 Docker Desktop 的 Settings → Docker Engine 中，把 JSON 里的 `registry-mirrors` 换成一组可用的镜像源（其他字段不要动），然后 Apply & Restart：

```json
"registry-mirrors": [
  "https://dockerproxy.net",
  "https://docker.1ms.run",
  "https://hub.rat.dev",
  "https://docker.m.daocloud.io",
  "https://docker.xuanyuan.me"
]
```

镜像源的可用性会随时间变化，Docker 会按顺序尝试并自动切换。重启后可先单独验证拉取，再重新构建：

```sh
docker pull node:24-bookworm-slim
docker pull redis:7.4-alpine
docker compose up --build
```

Linux 上对应修改 `/etc/docker/daemon.json` 中的 `registry-mirrors`，然后重启 Docker 服务。

### 4173 端口被占用

如果本地已经有非容器版工作台在运行，它会占用 `127.0.0.1:4173`，容器将无法绑定该端口。先停止本地预览，再启动 Compose；两边的数据互不影响，容器使用独立的命名卷。

### 连接宿主机上的本地模型服务

个人端在容器里运行时，容器内的 `127.0.0.1` 指容器自身，不是宿主机。模型服务跑在宿主机上时（例如监听 8080 端口），个人端的 API 地址要填宿主机地址：

```text
http://host.docker.internal:8080/v1
```

`host.docker.internal` 在 Docker Desktop（Windows/macOS）上默认可用；Linux 上需要在 Compose 的 `personal-agent` 服务下加 `extra_hosts: ["host.docker.internal:host-gateway"]` 后重建容器。

如果地址改对后返回 HTTP 403，先分清是网络不通还是模型服务拒绝：

```sh
# 宿主机上直接问模型服务（把 8080 换成实际端口）
curl http://127.0.0.1:8080/v1/models

# 从个人端容器里问（容器名以 docker ps 为准）
docker exec wifree-personal-agent-1 node -e "fetch('http://host.docker.internal:8080/v1/models').then(async r=>console.log(r.status, await r.text()))"
```

宿主机通、容器 403，通常是模型服务的本机访问防护：它只认自己认识的主机名或只允许本机来源。例如 Strata 会报 `Host 'host.docker.internal:8080' is not allowed (DNS rebinding protection)`，解法是把 `host.docker.internal` 加进其配置的 `allowed_hosts`（或启动前设 `STRATA_ALLOWED_HOSTS=host.docker.internal`）后重启模型服务；给模型服务设置 API 密钥并在个人端填入同一个密钥，也能关掉这类检查。模型服务本身不需要密钥时，个人端的密钥框保持清空。

两个都连不上，则检查模型服务是否在运行、端口是否正确、监听地址是否只绑了回环、以及宿主机防火墙是否放行该端口入站。注意：新开的终端里没有启动时注入的 `AGENT_DESK_EXCHANGE_KEY`，在共享模式下跑 `docker compose exec` 会因缺该变量报错；上面的 `docker exec` 直连容器名可绕开这一点。

## 停止与升级

- 暂停用 `docker compose stop`；移除容器和网络用 `docker compose down`。两者都保留命名卷；不要用 `down -v`，除非确定要删除持久化数据。
- 升级前备份，更新仓库源码后执行 `docker compose up -d --build`，保持同一 Compose 项目名以复用原有命名卷。
- 共享模式下继续使用两个 Compose 文件并注入密钥。如需切回独立模式，先按共享模式执行 `down`（不加 `-v`），再用默认命令启动。

## 服务器池子重建（主池 / 开发池）

服务器上有两个完全隔离的池子实例，映射只写在护栏脚本一处，**重建只走护栏，禁止手敲 `docker compose`**（2026-12-23 曾因漏带 `--env-file .env.devpool` 让开发池网关误用主池密钥，双预览轮询 401 并触发 IP 封禁）：

| 实例 | 项目名 | Compose 文件 | 环境文件 | 网关端口 |
|---|---|---|---|---|
| 主池 `main` | `wifree-pool` | `compose.pool.yml` | `.env` | 4181（监控 4182、面板 4184 同项目） |
| 开发池 `dev` | `wifree-devpool` | `compose.devpool.yml` | `.env.devpool` | 4183 |

在服务器仓库根目录运行（默认 dry-run 只打印命令，加 `--execute` 才真正重建）：

```bash
python3 scripts/deploy-pool-guard.py --instance dev
python3 scripts/deploy-pool-guard.py --instance dev --execute
python3 scripts/deploy-pool-guard.py --instance main --execute
```

护栏在重建前检查：环境文件与 Compose 文件存在、Compose 项目名与映射一致、主池与开发池交换密钥指纹不同（只比哈希，密钥不回显），任一不过拒绝重建；重建后自动冒烟（`/api/tasks/health` 应 200、未授权 `/api/tasks` 应 401）。

两个固定步骤已写进护栏，不用再手动做（都曾反复踩坑）：

- **overlay 权限修复**：代码 overlay 到服务器后文件常带 `660`，容器内非 root 用户读不了、backend 不健康（已出现三次）。护栏 `--execute` 时在重建前自动把源码树 `chmod a+rX`（跳过 `.git`/`node_modules`/`data`/`dist`），同时把 `.env*` 强制收紧为 `600`，绝不被放开；修复失败则拒绝重建。手动 overlay 后也不要再单独敲 `chmod -R a+rX .`——那会把 `.env` 一起放开，交给护栏即可。
- **冒烟短重试**：网关刚重建完可能还没监听，护栏冒烟在 30 秒内每 2 秒重试一轮，全部通过即 OK，超时才判失败，不再误报。
