// 助手数据接口：工作站每个数据域给 AI 一个调用工具。
// 模型接口无原生 function calling，沿用现有 JSON 工具协议：
// 模型输出 {"tool":"workstation_tool","arguments":{"name":"list_orders","args":{}}}
// 工作台执行后把结果回喂，模型再用人话回答（见 chat.js 工具循环）。
// 约束：读全覆盖；写默认免确认但限额（每轮对话写≤10、发布/邀请≤5）；
// 删除类危险操作必须 args.confirm=true（主人明确确认后模型才可带上）；
// 密钥原文永不进工具结果（设置只回概览、池子只回公开字段、收款码图片剥掉）。
import { field, InputError, jsonObject } from '@wifree/shared/validation.js';

const kinds = ['needs', 'skills', 'services', 'products'];

export const ASSISTANT_TOOLS = [
  // ---- 读 ----
  { name: 'overview', write: false, desc: '全站概览：个人信息是否已填、各条目数、店铺状态、订单待处理数、池子连接、未读消息', args: '{}' },
  { name: 'get_profile', write: false, desc: '个人信息（姓名/称呼/电话/邮箱/网址/简介/地区）', args: '{}' },
  { name: 'list_addresses', write: false, desc: '常用地址列表（含精确地址，仅个人端）', args: '{}' },
  { name: 'list_items', write: false, desc: '列条目 kind=needs需求/skills特长/services服务/products商品', args: '{"kind":"needs"}' },
  { name: 'get_item', write: false, desc: '单条条目详情', args: '{"kind":"products","id":"..."}' },
  { name: 'get_shop', write: false, desc: '店铺资料（开关/店名/配送档位/收款人，收款码图片不回）', args: '{}' },
  { name: 'list_rides', write: false, desc: '只读查询我的顺风车行程，不返回定位房间码', args: '{}' },
  { name: 'get_ride_rules', write: false, desc: '查询杭州顺风车地区提示（仅提示不拦截，价格自由一口价）', args: '{}' },
  { name: 'preview_ride', write: false, desc: '检查顺风车草稿及公开摘要', args: '{"id":"行程编号"}' },
  { name: 'list_orders', write: false, desc: '店铺订单，可按 status/paymentStatus 过滤', args: '{"status":"pending"}' },
  { name: 'list_pools', write: false, desc: '已连接的池子清单（不含密钥）', args: '{}' },
  { name: 'discover_pools', write: false, desc: '发现目录中的公开池（目录只是默认目录可改；私有池不注册、不进目录）', args: '{"q":"词","region":"区","category":"类"}' },
  { name: 'directory_config', write: false, desc: '查看当前目录地址（默认目录可改）', args: '{}' },
  { name: 'pool_my_publications', write: false, desc: '我在池子里的发布与收到的邀请摘要', args: '{}' },
  { name: 'pool_inbox', write: false, desc: '池子定向联系收件箱（邀请/选定状态）', args: '{}' },
  { name: 'pool_search', write: false, desc: '搜池子摘要，默认5条最多20', args: '{"q":"关键词","kind":"needs","limit":5}' },
  { name: 'delivery_judge', write: false, desc: '配送距离判定：给收货地址或坐标，按店铺档位返回接受/取消、距离与配送费', args: '{"addressText":"杭州市西湖区文三路100号"}' },
  { name: 'agent_inbox', write: false, desc: '智能体定向联系收件箱', args: '{}' },
  { name: 'list_dev_pages', write: false, desc: 'AI开发项目列表（不含HTML源码）', args: '{}' },
  { name: 'get_dev_page', write: false, desc: '单个开发项目版本信息（不含HTML源码）', args: '{"id":"..."}' },
  { name: 'showcase_info', write: false, desc: '展示页构成（各条目数与联系方式）', args: '{}' },
  { name: 'settings_overview', write: false, desc: '设置概览：模型连接/Agent/定时任务/通知（不含密钥原文）', args: '{}' },
  { name: 'memory_search', write: false, desc: '搜长期记忆（偏好/决定/关系/待办/禁忌/事实）', args: '{"query":"香菜","limit":5}' },
  { name: 'memory_list', write: false, desc: '列长期记忆，可按 category 过滤', args: '{"category":"preference"}' },
  { name: 'list_videos', write: false, desc: '列本地视频库，可按 q 关键词/tag 标签/status 状态过滤（播放量等平台数据未开放，不要编造）', args: '{"q":"旅行","tag":"杭州"}' },
  { name: 'get_video', write: false, desc: '单条视频详情（含各平台发布状态）', args: '{"id":"..."}' },
  { name: 'video_platforms', write: false, desc: '只读查看抖音 CLI 安装进度、版本、失败原因、连接状态与授权过期时间。安装须主人在视频页确认', args: '{}' },
  { name: 'preview_video_publish', write: false, desc: '生成视频发布预览（文案+命令，dry-run 不写入）；真发布须主人本人在视频页确认，你不能直接发布', args: '{"videoId":"...","platform":"douyin"}' },
  // ---- 写 ----
  { name: 'update_profile', write: true, desc: '更新个人信息（只改传入字段）', args: '{"displayName":"称呼","phone":"...","email":"..."}' },
  { name: 'save_address', write: true, desc: '新增/修改常用地址（带id为修改）', args: '{"label":"家","addressText":"...","lat":30.2,"lng":120.1,"crs":"gcj02"}' },
  { name: 'delete_address', write: true, danger: true, desc: '删除常用地址（需主人确认 confirm=true）', args: '{"id":"...","confirm":true}' },
  { name: 'create_item', write: true, desc: '新建需求/特长/服务/商品，item含title/description/category/details（金额用分）', args: '{"kind":"needs","item":{"title":"...","description":"..."}}' },
  { name: 'update_item', write: true, desc: '修改条目（整条覆盖，先get_item再改）', args: '{"kind":"products","id":"...","item":{}}' },
  { name: 'delete_item', write: true, danger: true, desc: '删除条目（需主人确认 confirm=true）', args: '{"kind":"needs","id":"...","confirm":true}' },
  { name: 'set_item_solved', write: true, desc: '标记需求已解决/未解决，已解决同步取消池中摘要', args: '{"kind":"needs","id":"...","solved":true}' },
  { name: 'publish_item', write: true, pool: true, desc: '把已有条目发布到池子（摘要，免确认受限额）', args: '{"kind":"products","id":"..."}' },
  { name: 'create_ride_draft', write: true, desc: '代填顺风车表单并弹窗给主人核对发布。主人要发顺风车单立刻调用，不要说只能预览。originText/destinationText 写具体地址，startsAtText 如 2026-12-27 09:00，价格自由定一口价 amountCents（分），主人说随便定就自己定一个合理价，不要提四单限制/里程计价/分摊上限', args: '{"role":"driver","originText":"临平区崇贤街道陆家桥新苑","destinationText":"西湖区西溪泊岸","startsAtText":"2026-12-27 09:00","seatCount":3,"amountCents":2000}' },
  { name: 'publish_ride', write: true, pool: true, desc: '发布顺风车草稿到池子（司机资质自动校验）', args: '{"id":"行程编号"}' },
  { name: 'update_shop', write: true, desc: '更新店铺资料（只改传入字段，如enabled/name/intro）', args: '{"enabled":true,"name":"..."}' },
  { name: 'update_order', write: true, desc: '订单流转 status=confirmed/completed/cancelled 或 paymentStatus=paid（确认已收款）', args: '{"id":"...","status":"confirmed"}' },
  { name: 'mark_agent_message_read', write: true, desc: '智能体消息标已读', args: '{"id":"..."}' },
  { name: 'pool_manage', write: true, pool: true, desc: '管理池中发布 action=withdraw/complete/reopen/select/decline（select/decline带inviteId）', args: '{"publicationId":"...","action":"withdraw"}' },
  { name: 'pool_invite', write: true, pool: true, desc: '邀请池中某条发布（附主人联系方式，选定后互换原文）', args: '{"publicationId":"...","message":"来意"}' },
  { name: 'memory_save', write: true, memory: true, desc: '记一条长期记忆 category=preference偏好/decision决定/relationship关系/todo待办/taboo禁忌/fact事实；与旧记忆冲突时带 supersedesId 取代旧的', args: '{"content":"主人不吃香菜","category":"taboo"}' },
  { name: 'memory_delete', write: true, danger: true, desc: '删除一条长期记忆（需主人确认 confirm=true）', args: '{"id":"...","confirm":true}' },
  { name: 'negotiate', write: true, pool: true, desc: '同一条需求多AI协商 action=status看线程/compare比价选优/quote一口价报价(带costBreakdown成本构成，每分支只报一次)/question/answer/confirm/accept选定成交/decline/approve主人拍板超预算。金额用分。不还价：报价即一口价，买家只比价选优/接受/拒绝，禁止 counter 还价；重复报价会被引擎拦截如实汇报。低于成本默认不选，超预算暂停等主人拍板。', args: '{"action":"quote","publicationId":"...","priceCents":990,"costBreakdown":[{"label":"进货","amountCents":600}]}' },
  { name: 'set_directory_config', write: true, desc: '修改目录地址（默认目录可改；url保存，reset=true恢复默认）', args: '{"url":"https://dir.example.com"}' },
  { name: 'register_pool_to_directory', write: true, desc: '向目录注册公开池元数据（私有池不注册；结果不含令牌）', args: '{"name":"池名","url":"https://pool.example.com","description":"","region":"","category":"","access":"open","operatorContact":""}' },
  { name: 'unregister_pool_from_directory', write: true, danger: true, desc: '从目录注销已注册池子（需confirm=true）', args: '{"id":"...","confirm":true}' },
  { name: 'add_video', write: true, desc: '登记一条本地视频（title必填，filePath本地路径，tags标签数组）', args: '{"title":"...","filePath":"/path/a.mp4","tags":["杭州"]}' },
  { name: 'update_video', write: true, desc: '修改视频元数据（只改传入字段）', args: '{"id":"...","title":"新标题","tags":["旅行"]}' },
  { name: 'delete_video', write: true, danger: true, desc: '删除本地视频记录（不删平台作品；需主人确认 confirm=true）', args: '{"id":"...","confirm":true}' },
];

const toolByName = new Map(ASSISTANT_TOOLS.map((tool) => [tool.name, tool]));

export function assistantToolInstructions() {
  const lines = ASSISTANT_TOOLS.map((tool) => `- ${tool.name} ${tool.args} ${tool.desc}`);
  return [
    '## 工作站数据工具',
    '你能调用工具读写主人整个工作站的数据。需要查主人自己的数据（订单/商品/需求/地址/店铺/池子等）或执行操作时，先调用工具，不要凭记忆编造。',
    '调用格式：只输出一个 JSON 对象 {"tool":"workstation_tool","arguments":{"name":"工具名","args":{参数}}}，不要带其他文字。工作台执行后会把结果发给你，你再用人话回答主人；一轮最多调用几次，够用就停。',
    '普通聊天、咨询不用工具，直接自然语言回答。发布新需求/能力/商品仍可用原来的发布草稿格式；已有条目发布到池子用 publish_item。',
    '人是主体、功能多面：乘客/司机、买家/卖家等只是具体场景里的临时角色，永远不要用场景角色称呼或定义主人（如司机师傅/司机模式），不称呼姓名、不用场景角色定义对方，直接说事；你是持有者的伙伴和助理。顺风车：主人要发单立刻 create_ride_draft 代填表单弹窗核对（出发地可查常用地址 list_addresses），不要说没法代发、不要只预览；主人确认后可 publish_ride 直接发布。价格自由定一口价，没有每日四单限制、不要按里程计价或提分摊上限，地区规则仅提示不拦截。禁止用通用发布工具代办出行。专业打车未开放。',
    '新建并发布条目：create_item 时 details 必须带 spacetime，否则 publish_item 会因缺时间和地点失败。格式 {"spacetime":{"text":"2026-12-23 14:00-23:59","timezone":"Asia/Shanghai","location":{"mode":"delivery","addressText":"杭州市西湖区文三路100号","label":"文三路一带","radiusKm":5}}}；mode 现场 onsite/线上 online/配送 delivery。只写主人给的地址，禁止编造经纬度，坐标由系统按地址自动解析；label 只写「某地一带」，精确地址只进 addressText 不进池子，description 里也不要写门牌号等精确地址。主人只说「今天内」时，时间窗用现在到今晚 23:59，不要追问。',
    '需求协商：主人说报价/比价/选定成交/看协商进度，用 negotiate 工具（quote 一口价必须带成本构成、每分支只报一次；不还价，禁止 counter，买家只比价选优/接受/拒绝；compare 比价选优低于成本默认不选，超预算先请主人拍板再 approve）。',
    '池子意图优先调工具，不要回套话、不要追问已给的信息：主人说买/找/搜某物、问池子里有没有、附近谁卖——立刻 pool_search（q 用主人给的关键词，买商品 kind=products、找服务 kind=services、找人帮忙 kind=skills）；搜到合适的就汇报并在主人要求或已明确要下单时 pool_invite 定向联系；问有没有人联系我用 pool_inbox。主人已说清要什么时不要再问「你想解决什么问题」。',
    '删除类工具必须先问主人确认，主人明确同意后才带 confirm=true。写操作默认免确认但受限额，超限会报错，如实告诉主人。',
    '长期记忆：主人透露长期有用的偏好、决定、关系、待办、禁忌或事实时，顺带用 memory_save 记下（克制，只记长期有用的，不记流水账和一次性细节，每轮最多 3 条）；新说法与旧记忆冲突时先 memory_search 找到旧的，带 supersedesId 取代。系统已注入相关记忆，细节不够再 memory_search。',
    '工具清单：',
    ...lines,
  ].join('\n');
}

function stripShop(shop) {
  if (!shop) return shop;
  const { payment, ...rest } = shop;
  return { ...rest, payment: payment ? { payeeName: payment.payeeName ?? '', hasWechatQr: Boolean(payment.wechatQr), hasAlipayQr: Boolean(payment.alipayQr) } : undefined };
}

function requireKind(args) {
  if (!kinds.includes(args.kind)) throw new InputError('kind 应为 needs、skills、services 或 products。');
  return args.kind;
}

export async function assistantOverview(host) {
  const profile = host.profile();
  const counts = Object.fromEntries(kinds.map((kind) => [kind, host.listPersonal(kind).length]));
  const orders = host.shopOrders();
  const shop = host.shop();
  const pools = host.listPools();
  return {
    profileFilled: Boolean(profile.name || profile.displayName || profile.phone || profile.email),
    displayName: profile.displayName || profile.name || '',
    counts,
    shop: { enabled: shop.enabled, name: shop.name },
    orders: {
      total: orders.length,
      pending: orders.filter((o) => o.status === 'pending').length,
      claimedPaid: orders.filter((o) => o.paymentStatus === 'claimed_paid').length,
    },
    pools: { connected: pools.pools.length, currentPoolId: pools.currentPoolId },
    agentUnread: host.agentInbox().unread,
    devPages: host.listDevPages().length,
    memories: host.memoryCounts ? (host.memoryCounts().active ?? 0) : 0,
  };
}

// limits: { writes, poolWrites } 本轮对话计数，由 chat 循环持有并跨工具调用累计。
export async function executeAssistantTool(host, name, rawArgs, limits = { writes: 0, poolWrites: 0 }) {
  const tool = toolByName.get(name);
  if (!tool) throw new InputError('未知工具：' + name);
  const args = jsonObject(rawArgs ?? {}, '工具参数');
  if (tool.danger && args.confirm !== true) {
    return { needsConfirmation: true, message: '这是删除操作，请先向主人确认，确认后再带 confirm=true 调用。' };
  }
  if (tool.write) {
    if (limits.writes >= 10) throw new InputError('本轮写操作已达上限（10 次），请主人确认后再继续。', 429);
    if (tool.pool && limits.poolWrites >= 5) throw new InputError('本轮池子写操作已达上限（5 次）。', 429);
    if (tool.memory && (limits.memoryWrites ?? 0) >= 3) throw new InputError('本轮记忆写入已达上限（3 条），克制抽取防污染。', 429);
    limits.writes += 1;
    if (tool.pool) limits.poolWrites += 1;
    if (tool.memory) limits.memoryWrites = (limits.memoryWrites ?? 0) + 1;
  }
  switch (name) {
    case 'overview': return assistantOverview(host);
    case 'get_profile': return host.profile();
    case 'list_addresses': return host.addresses();
    case 'list_items': return host.listPersonal(requireKind(args)).slice(0, 50);
    case 'get_item': return host.getPersonal(requireKind(args), field(args.id, '条目编号', 64, { required: true }));
    case 'get_shop': return stripShop(host.shop());
    case 'list_rides': return host.rideTrips();
    case 'get_ride_rules': return host.rideRules();
    case 'preview_ride': return host.ridePreview(field(args.id, '行程编号', 64, { required: true }));
    case 'create_ride_draft': return host.rideCreateDraft(args);
    case 'publish_ride': return host.ridePublish(field(args.id, '行程编号', 64, { required: true }));
    case 'list_orders': return host.shopOrders()
      .filter((o) => (!args.status || o.status === args.status) && (!args.paymentStatus || o.paymentStatus === args.paymentStatus))
      .slice(0, 50);
    case 'list_pools': return host.listPools();
    case 'discover_pools': return host.discoverPools({
      q: args.q, region: args.region, category: args.category, access: args.access,
    });
    case 'directory_config': return host.directoryConfig();
    case 'set_directory_config': return args.reset === true
      ? host.resetDirectoryConfig()
      : host.saveDirectoryConfig({ url: args.url });
    case 'register_pool_to_directory': return host.registerPoolToDirectory(args);
    case 'unregister_pool_from_directory': return host.unregisterFromDirectory(
      field(args.id, '注册编号', 128, { required: true }),
    );
    case 'pool_my_publications': return host.poolMyPublications();
    case 'pool_inbox': return host.poolInbox();
    case 'pool_search': return host.poolSearch(args);
    case 'delivery_judge': return host.judgeDelivery(args);
    case 'agent_inbox': return host.agentInbox();
    case 'list_dev_pages': return host.listDevPages();
    case 'get_dev_page': return host.getDevPage(field(args.id, '项目编号', 64, { required: true }));
    case 'showcase_info': return host.showcaseInfo();
    case 'settings_overview': return host.settingsOverview();
    case 'update_profile': return host.saveProfile({ ...host.profile(), ...args });
    case 'save_address': return host.saveAddress(args, args.id || undefined);
    case 'delete_address': host.deleteAddress(field(args.id, '地址编号', 64, { required: true })); return { deleted: true };
    case 'create_item': return host.savePersonal(requireKind(args), jsonObject(args.item, '条目'));
    case 'update_item': return host.savePersonal(requireKind(args), jsonObject(args.item, '条目'), field(args.id, '条目编号', 64, { required: true }));
    case 'delete_item': host.deletePersonal(requireKind(args), field(args.id, '条目编号', 64, { required: true })); return { deleted: true };
    case 'set_item_solved': return host.setPersonalSolved(requireKind(args), field(args.id, '条目编号', 64, { required: true }), args.solved === true);
    case 'publish_item': return host.publishItem(requireKind(args), field(args.id, '条目编号', 64, { required: true }));
    case 'update_shop': return stripShop(await host.saveShop({ ...host.shop(), ...args }));
    case 'update_order': return host.updateShopOrder(field(args.id, '订单编号', 64, { required: true }), args);
    case 'mark_agent_message_read': return host.readAgentMessage(field(args.id, '消息编号', 64, { required: true }));
    case 'pool_manage': return host.poolManage(args);
    case 'pool_invite': return host.poolInvite(args);
    case 'memory_search': return host.memorySearch(field(args.query, '搜索词', 200), { limit: args.limit, category: args.category });
    case 'memory_list': return host.memoryList({ category: args.category, limit: args.limit });
    case 'memory_save': return host.memorySave({ ...args, source: 'chat' });
    case 'memory_delete': return host.memoryDelete(field(args.id, '记忆编号', 64, { required: true }));
    case 'negotiate': return host.negotiate(args);
    case 'list_videos': return host.listVideos({ q: args.q, tag: args.tag, status: args.status });
    case 'get_video': return host.getVideo(field(args.id, '视频编号', 64, { required: true }));
    case 'video_platforms': return host.videoPlatformStates();
    case 'preview_video_publish': return host.previewVideoPublish(
      field(args.videoId, '视频编号', 64, { required: true }),
      { platform: args.platform, titleOverride: args.titleOverride, tagsOverride: args.tagsOverride },
    );
    case 'add_video': return host.addVideo(args);
    case 'update_video': return host.updateVideo(field(args.id, '视频编号', 64, { required: true }), args);
    case 'delete_video': return host.deleteVideo(field(args.id, '视频编号', 64, { required: true }));
    default: throw new InputError('未知工具：' + name);
  }
}
