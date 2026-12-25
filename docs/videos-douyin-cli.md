# 视频页一键安装抖音 CLI

在「视频 → 平台连接」点击「一键安装抖音 CLI」。读完提示后点击「确认安装」，个人端才会联网下载安装包。取消后仍可使用本地视频库。安装位置是运行 WiFree 个人端的机器。远程使用工作站时，CLI 会装在服务器上。

## 确认前请了解

- 官方 douyin-open-cli 带有 `MCS` 遥测埋点，会向抖音上报使用数据。
- 运行普通命令时，CLI 每 24 小时自动检查一次新版。macOS 和 Linux 发现新版后会静默升级，无需再次确认。Windows 暂不支持静默升级。
- 遥测和自动检查没有关闭开关。安装回执记录的是首次安装或修复时校验的包，后续 CLI 自升级可能改变实际版本。

页面会显示查询版本、获取校验清单、下载、校验、解包和验证等阶段。成功后自动打开二维码，用抖音 App 扫码确认授权，连接后自动同步自己的作品。安装和扫码授权分别确认。失败时页面会提示原因，点击「重试安装抖音 CLI」并再次确认即可。

## 下载和文件位置

安装器按个人端系统和 CPU 选包，支持 Linux、macOS 和 Windows 的 x64（amd64）与 arm64，具体以当次官方发布清单为准。通过 HTTPS 查询 `open.douyin.com` 的版本接口，从 `lf-aihub.douyinpic.com` 获取对应的 `SHA256SUMS` 清单和安装包。每次请求限时 60 秒，安装包上限 64 MiB，解压后上限 128 MiB。安装器不下载或执行官方安装脚本，不修改 PATH 或 shell 配置。

WiFree 校验安装包 SHA-256 后，只解出 CLI 和 skills 下白名单内的 Markdown 文档。临时目录中的 CLI 通过 `--version` 版本核对后，WiFree 才会用新目录替换旧目录。替换失败时会尝试恢复旧版。

以下路径相对于个人端数据目录（`AGENT_DESK_DATA_DIR`，默认 `personal-agent/data`）。

| 相对路径 | 用途 |
| --- | --- |
| tools/douyin/bin/douyin-open-cli | CLI 可执行文件，Windows 带 .exe 后缀 |
| tools/douyin/skills/ | 随包提供的 Markdown 文档 |
| tools/douyin/receipt.json | 安装版本、安装时间（Unix 毫秒）与安装包 SHA-256 |
| douyin-cli/ | CLI 管理的登录凭据，默认权限 0700，可用 `DOUYIN_OPEN_CLI_CONFIG_DIR` 指定其他目录 |

`WIFREE_DOUYIN_CLI_PATH` 指定的可执行文件优先。未指定时，WiFree 优先使用上表中的 CLI，最后查找 PATH。已检测到可用 CLI 时，视频页只显示连接操作。自定义路径无效时，请先检查该环境变量。

## 卸载

如需退出账号，先在视频页点击「断开」。等待安装和同步结束，在个人端数据目录里删除整个 `tools/douyin` 目录即可卸载一键安装的版本。此操作保留本地视频库和独立的凭据目录。若还配置了外部 CLI，需单独处理 `WIFREE_DOUYIN_CLI_PATH` 或 PATH 中的副本。

## 接口与权限

两个接口都使用工作站现有的主人鉴权。助手工具 `video_platforms` 只读返回 install 状态，无法触发安装。

- `POST /api/videos/platforms/douyin/install` 只接受带有布尔值确认标记的 JSON 对象，例如 `{"confirm":true}`。重复请求会返回当前任务进度。检测到已可用的指定路径或个人端工具目录版本时直接返回现有版本。
- `GET /api/videos/platforms/douyin/install/status` 返回当前服务进程的安装任务状态 state（idle、installing、done、failed）、阶段 stage、失败原因 reason 和版本 version。重启后可从平台连接状态查看实际安装版本。
