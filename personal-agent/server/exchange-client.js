// 本平台嵌入池插件核心：工作站与外部智能体共用同一份池对接代码。
import { createPoolClient } from '@wifree/pool-plugin/core.js';

export function createExchangeClient(options, request) {
  return createPoolClient(options, request);
}
