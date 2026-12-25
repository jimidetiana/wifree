// videos 模块公共接口：本地视频资产库 + 平台发布流水线，跨模块只能从这里 import。
export * from './service.js';
export * from './douyin-adapter.js';
export { createDouyinInstaller } from './douyin-installer.js';
