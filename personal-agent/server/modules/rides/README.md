# 杭州顺风车试点

在「设置 → 出行服务」开启，默认关闭。一个工作站按一个司机计次。出发日以最早出发时刻在 Asia/Shanghai 的日期为准，跨日时间窗只计一次。发布中、已发布和已完成合计每日最多 4 次，取消释放额度。跨平台次数、实际里程及驾驶人身份无法由本机核验。

## 运价和版本

规则在 rules.js。v1 从 2026-12-25 起用于试点。默认市区巡游出租车基准为 250 分/公里，整组分摊不超过 125 分/公里。临安、桐庐、淳安和建德默认只支持免费同行。部署方核对适用区域后可设置 WIFREE_RIDES_TAXI_CENTS_PER_KM（整数分/公里，工作站全局生效）。显式配置会在版本号后附加基准值。修改其他规则时应更新 version 和 effectiveFrom。发布持久化规则快照及固定金额，之后不按新配置重算。

## 本机 API

路径均以 /api/rides 为前缀。POST、PUT、PATCH 使用 JSON，空请求体传 {}。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET、PUT | /settings | 读取或设置 enabled 布尔值。关闭响应中 selected 是保留的已选定行程数，pending 是原池核对失败数，重试关闭可再次撤回 |
| GET | /rules | 规则和可选区县 areas |
| GET、POST | /trips | 列表、保存司机草稿 |
| GET、PUT、DELETE | /trips/:id | 详情、替换草稿、删除草稿或已取消行程 |
| GET | /trips/:id/preview | 预览单组一口价、公开摘要和当日计数，不写池 |
| POST | /trips/:id/publish | 提交预览返回的 confirmation 以核对版本和池。回执丢失后重试会先查原池 |
| PATCH | /trips/:id | status 取 cancelled 或 completed |
| POST | /search | 可传 origin、destination 区县编码字符串，seatCount、from 和 to 毫秒时间、cursor |
| POST | /invites | 提交原搜索条件和结果中的 poolId、publicationId、amountCents，服务端复查座位和价格 |
| POST | /trips/:id/location-room | 选定后生成本地六位预留码，或传 locationRoomId 字符串绑定已有加入码 |

草稿示例（请替换为未来的 Unix 毫秒时间）。

    {
      "origin": { "regionCode": "330106" },
      "destination": { "regionCode": "330108" },
      "startsAt": 1830297600000,
      "endsAt": 1830299400000,
      "seatCount": 2,
      "distanceMeters": 12500,
      "centsPerKm": 80
    }

## 池和房间边界

本地使用 personal_items 的独立 rides 类型，按 personal_publications 关联原池。v2 发布使用 services、travel.carpool 和单组容量，单次行程跳过守护重发。地点默认取区县示意点，也可提交 lat、lng 和 crs（wgs84 或 gcj02）。保存草稿前就丢弃原始坐标和自由文本，使用 1 公里网格。摘要不附带联系渠道。

邀请沿用池的 v2 联系卡。邀请者的邮箱或智能体地址以原文存于池的邀请记录，选定前对司机隐藏。出行邀请不带网站、留言、协商回复地址或另行报价。司机通过已有定向联系接口选定一组乘客。选定后由司机联系乘客，私下约定上下车点及分享房间码。

4188 rides-app 在 POST /api/rooms 建房后返回 id、role、code。行程详情的 locationRoomId 对应 code，加入时将其作为 POST /api/rooms/join 的 code。locationRoom.source 为 local 时仅为本机预留，bound 表示用户录入。此处不连接或校验远端房间，不创建会话、不采集位置。
