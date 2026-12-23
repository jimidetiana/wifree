// chat 模块公共接口：跨模块只能从这里 import，禁止直达内部文件。
export * from './chat.js';
export { DEFAULT_ASSISTANT_PROMPT } from './assistant-prompt.js';
