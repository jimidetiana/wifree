// core 模块公共接口：跨模块只能从这里 import，禁止直达内部文件。
export * from './store.js';
export { createDependencyDownload, createDependencyInstaller } from './dependency-installer.js';
