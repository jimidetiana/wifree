// 本平台嵌入池插件核心：工作站与外部智能体共用同一份池对接代码。
import { createPoolClient, createPoolPlugin } from '@wifree/pool-plugin/core.js';

export function createExchangeClient(options, request) {
  const client = createPoolClient(options, request);
  // 保留构造配置（不可枚举，不进 JSON/日志），供工作站据此构造内嵌池插件。
  Object.defineProperty(client, 'config', { value: { ...options, request } });
  return client;
}

// 工作站自带池插件：与外部 agent 独立安装的是同一核心（pool-plugin/core.js）。
// 个人 agent 的池工具、个人端发布、池子页全部经这个插件实例调用需求池，
// 不再有第二套 exchange 协议路径；插件也可独立安装给外部 agent，同一协议。
export function createEmbeddedPoolPlugin({ id, name, url, key, token, clientName, profileUrl, contactEmail, desiredStatePath, request }) {
  return createPoolPlugin({
    pools: [{ id: id || 'default', name: name || '共享池', url, key, token, clientName, profileUrl, contactEmail }],
    options: { desiredStatePath },
    ...(request ? { request } : {}),
  });
}
