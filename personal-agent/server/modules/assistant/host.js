import { normalizeContactCard } from '@wifree/shared/pool-summary.js';
import { field, InputError } from '@wifree/shared/validation.js';
import { pointToWgs84 } from '../delivery/index.js';

// 助手工具宿主：把各数据域操作收拢成一个接口给 assistant 模块执行器。
export function createAssistantHost(deps, publish) {
  return {
    profile: () => deps.profile(),
    saveProfile: (input) => deps.saveProfile(input),
    memorySearch: (query, options) => deps.searchMemory(query, options),
    memorySave: (input) => deps.addMemory(input),
    memoryList: (options) => deps.listMemories(options ?? {}),
    memoryDelete: (id) => deps.deleteMemory(id),
    listVideos: (options) => deps.listVideos(options),
    getVideo: (id) => deps.getVideo(id),
    addVideo: (input) => deps.addVideo(input),
    updateVideo: (id, input) => deps.updateVideo(id, input),
    deleteVideo: (id) => deps.deleteVideo(id),
    videoPlatformStates: () => deps.videoPlatformStates(),
    // 助手只到发布预览为止：确认与真发布是主人的对外动作，不进工具面。
    previewVideoPublish: (videoId, input) => {
      const publication = deps.createVideoPublication(videoId, input ?? {});
      return deps.previewVideoPublication(publication.id);
    },
    memoryContext: (prompt) => deps.memory.contextFor(prompt),
    memoryCounts: () => deps.memory.counts(),
    addresses: () => deps.addresses(),
    saveAddress: (input, id) => deps.saveAddress(input, id),
    deleteAddress: (id) => deps.deleteAddress(id),
    listPersonal: (kind) => deps.listPersonal(kind),
    getPersonal: (kind, id) => deps.getPersonal(kind, id),
    savePersonal: (kind, input, id) => deps.savePersonal(kind, input, id),
    deletePersonal: (kind, id) => deps.deletePersonal(kind, id),
    setPersonalSolved: (kind, id, solved) => deps.setPersonalSolved(kind, id, solved),
    shop: () => deps.shop(),
    rideTrips: () => deps.rides.list().slice(0, 50),
    rideRules: () => deps.rides.rules(),
    ridePreview: (id) => deps.rides.preview(id),
    rideCreateDraft: (input) => deps.rides.formDraft(input),
    ridePublish: (id) => deps.rides.publish(id),
    saveShop: (input) => deps.saveShop(input),
    shopOrders: () => deps.shopOrders(),
    updateShopOrder: (id, input) => deps.updateShopOrder(id, input),
    listPools: () => deps.listPools(),
    directoryConfig: () => deps.directoryConfig(),
    saveDirectoryConfig: (input) => deps.saveDirectoryConfig(input),
    resetDirectoryConfig: () => deps.resetDirectoryConfig(),
    discoverPools: (filters) => deps.discoverPools(filters),
    registerPoolToDirectory: (input) => deps.registerPoolToDirectory(input),
    listDirectoryRegistrations: () => deps.listDirectoryRegistrations(),
    unregisterFromDirectory: (id) => deps.unregisterFromDirectory(id),
    judgeDelivery: (args) => deps.judgeDelivery(args),
    agentInbox: () => deps.agentInbox(),
    readAgentMessage: (id) => deps.readAgentMessage(id),
    listDevPages: () => deps.listDevPages(),
    getDevPage: (id) => {
      const { versions, ...detail } = deps.getDevPage(id);
      return { ...detail, versions: versions.map(({ html, ...version }) => version) };
    },
    showcaseInfo: () => deps.showcaseInfo(),
    settingsOverview: () => deps.settingsOverview(),
    publishItem: async (kind, id) => {
      // 助手建条目时只写地址不写经纬度：发布前自动解析坐标回填，
      // 不让模型编造坐标（2026-12-23 实测模型自编经纬度）。
      const item = deps.getPersonal(kind, id);
      const location = item.details?.spacetime?.location;
      if (location?.addressText && location.latitude == null && location.mode !== 'online') {
        const resolved = await deps.tryGeocode(location.addressText);
        if (resolved) {
          const point = pointToWgs84({ lat: resolved.lat, lng: resolved.lng, crs: resolved.crs });
          deps.savePersonal(kind, {
            ...item,
            details: {
              ...item.details,
              spacetime: {
                ...item.details.spacetime,
                location: { ...location, latitude: point.lat, longitude: point.lng },
              },
            },
          }, id);
        }
      }
      return publish({ kind, id });
    },
    // 个人 agent 池工具全部经内嵌池插件核心，与外部 agent 同一协议。
    poolMyPublications: () => deps.requirePoolPlugin().myPublications(),
    poolInbox: () => deps.requirePoolPlugin().inbox(),
    poolSearch: (args) => deps.requirePoolPlugin().search({
      q: args.q, kind: args.kind, category: args.category, cursor: args.cursor,
      limit: Math.min(Math.max(Number(args.limit) || 5, 1), 20),
    }),
    poolManage: (args) => {
      const action = field(args.action, '操作', 20, { required: true });
      const publicationId = field(args.publicationId, '发布编号', 64, { required: true });
      if (deps.rides?.ownsPublication(publicationId)) throw new InputError('顺风车仅支持助手查询和预览，请在出行页操作。', 403);
      if (!['withdraw', 'complete', 'reopen', 'select', 'decline'].includes(action)) {
        throw new InputError('action 应为 withdraw、complete、reopen、select 或 decline。');
      }
      return deps.requirePoolPlugin().myPublications({
        action,
        publicationId,
        ...(action === 'select' || action === 'decline'
          ? { inviteId: field(args.inviteId, '邀请编号', 64, { required: true }) } : {}),
      });
    },
    negotiate: (args) => deps.negotiate(args),
    poolInvite: (args) => {
      const profile = deps.profile();
      const card = normalizeContactCard({
        name: deps.poolIdentityName(),
        profileUrl: profile.website || undefined,
        contacts: deps.poolContacts(profile),
        intro: profile.bio,
        areaLabel: profile.region,
        ...(args.card ?? {}),
      });
      return deps.requirePoolPlugin().invite({
        publicationId: field(args.publicationId, '发布编号', 64, { required: true }),
        card,
        message: field(args.message, '来意', 500),
      });
    },
  };
}
