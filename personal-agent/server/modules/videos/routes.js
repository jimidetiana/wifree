// videos 模块路由：本地视频库 CRUD、平台连接状态、发布队列（预览→确认→发布）、平台同步。
export function routes(desk) {
  return [
    ['GET', /^\/api\/videos$/, (_, __, { query }) => desk.listVideos({
      q: query?.get('q') || '',
      tag: query?.get('tag') || '',
      status: query?.get('status') || '',
    })],
    ['POST', /^\/api\/videos$/, (_, body) => desk.addVideo(body), 201],
    ['POST', /^\/api\/videos\/platforms\/douyin\/install$/, (_, body) => desk.installVideoPlatform('douyin', body)],
    ['GET', /^\/api\/videos\/platforms\/douyin\/install\/status$/, () => desk.videoPlatformInstallStatus('douyin')],
    ['POST', /^\/api\/videos\/platforms\/douyin\/login\/begin$/, () => desk.beginVideoPlatformLogin('douyin')],
    ['GET', /^\/api\/videos\/platforms\/douyin\/login\/status$/, () => desk.videoPlatformLoginStatus('douyin')],
    ['POST', /^\/api\/videos\/platforms\/douyin\/logout$/, () => desk.logoutVideoPlatform('douyin')],
    ['GET', /^\/api\/videos\/platforms$/, () => desk.videoPlatformStates()],
    ['POST', /^\/api\/videos\/platforms\/([\w-]+)\/sync$/, (platform, body) => desk.syncVideoPlatform(platform, body ?? {})],
    ['GET', /^\/api\/videos\/([\w-]+)$/, (id) => desk.getVideo(id)],
    ['PUT', /^\/api\/videos\/([\w-]+)$/, (id, body) => desk.updateVideo(id, body)],
    ['DELETE', /^\/api\/videos\/([\w-]+)$/, (id) => desk.deleteVideo(id)],
    ['POST', /^\/api\/videos\/([\w-]+)\/publications$/, (id, body) => desk.createVideoPublication(id, body ?? {}), 201],
    ['POST', /^\/api\/videos\/publications\/([\w-]+)\/preview$/, (id) => desk.previewVideoPublication(id)],
    ['POST', /^\/api\/videos\/publications\/([\w-]+)\/confirm$/, (id) => desk.confirmVideoPublication(id)],
    ['POST', /^\/api\/videos\/publications\/([\w-]+)\/publish$/, (id) => desk.publishVideoPublication(id)],
  ];
}
