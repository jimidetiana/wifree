// WiFree 开发沟通中心（dev-panel）核心：模块进度 + 多 agent 接管 + 沟通记录。
// 零依赖；数据单文件 JSON 原子写持久化。HTTP 与 MCP 两个入口共用本核心。
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SECTIONS = { modules: '功能', verification: '待验证', decisions: '待决策', next: '下一步' };
export const KINDS = { requirement: '需求', feedback: '反馈', progress: '进展', help: '求助', message: '留言' };
export const STALE_SECONDS = 600;
const seedPath = join(dirname(fileURLToPath(import.meta.url)), 'seed.json');

export function createPanel({ dataFile } = {}) {
  let state;
  function load() {
    if (dataFile && existsSync(dataFile)) { state = JSON.parse(readFileSync(dataFile, 'utf8')); return; }
    const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
    const now = new Date().toISOString();
    state = {
      modules: seed.modules.map(m => ({ ...m, claim: null, designEdited: false })),
      items: seed.items.map((it, i) => ({ author: '', ...it, sortOrder: i, updatedAt: now })),
      messages: seed.messages.map(m => ({ itemId: null, ...m, createdAt: now, updatedAt: now })),
      nextItemId: Math.max(0, ...seed.items.map(i => i.id)) + 1,
      nextMessageId: Math.max(0, ...seed.messages.map(m => m.id)) + 1,
    };
    save();
  }
  function save() {
    if (!dataFile) return;
    mkdirSync(dirname(dataFile), { recursive: true });
    const tmp = dataFile + '.tmp';
    writeFileSync(tmp, JSON.stringify(state, null, 1));
    renameSync(tmp, dataFile);
  }
  load();

  const mod = key => state.modules.find(m => m.key === key);
  function needModule(key) { const m = mod(key); if (!m) throw new Error(`未知模块: ${key}`); return m; }
  function workState(m, now = Date.now()) {
    if (!m.claim) return 'idle';
    return (now - Date.parse(m.claim.lastHeartbeatAt)) / 1000 > STALE_SECONDS ? 'stale' : 'working';
  }
  function claimView(m) {
    if (!m.claim) return null;
    return { ...m.claim, heartbeatAgeSeconds: Math.max(0, Math.round((Date.now() - Date.parse(m.claim.lastHeartbeatAt)) / 1000)) };
  }
  function counts(items) {
    const done = items.filter(i => i.status === 'done').length;
    const inProgress = items.filter(i => i.status === 'in_progress').length;
    const pending = items.length - done - inProgress;
    const percent = items.length ? Math.round(((done + inProgress * 0.5) / items.length) * 100) : 0;
    return { done, inProgress, pending, total: items.length, percent };
  }
  function itemView(it) {
    return { ...it, moduleName: mod(it.module)?.name || it.module, sectionName: SECTIONS[it.section] || it.section };
  }
  function moduleView(m) {
    const items = state.items.filter(i => i.module === m.key).sort((a, b) => a.sortOrder - b.sortOrder).map(itemView);
    const c = counts(items);
    return {
      key: m.key, name: m.name, description: m.description, design: m.design, designEdited: !!m.designEdited,
      claim: claimView(m), workState: workState(m), counts: c,
      state: c.total && c.done === c.total ? 'done' : (c.done || c.inProgress ? 'in_progress' : 'pending'),
      openMessages: state.messages.filter(x => x.module === m.key && x.status === 'open').length,
      items,
    };
  }
  function messageView(m) {
    const it = m.itemId ? state.items.find(i => i.id === m.itemId) : null;
    return { ...m, moduleName: mod(m.module)?.name || m.module, kindName: KINDS[m.kind] || m.kind, itemTitle: it?.title || null };
  }
  function postMessage({ module: key, kind = 'message', author, title, body, itemId = null }) {
    needModule(key);
    if (!KINDS[kind]) throw new Error(`未知沟通类型: ${kind}`);
    if (!author || !body) throw new Error('author 与 body 必填');
    const now = new Date().toISOString();
    const msg = { id: state.nextMessageId++, module: key, kind, author: String(author).slice(0, 60), title: String(title || '').slice(0, 120), body: String(body).slice(0, 4000), itemId, status: 'open', createdAt: now, updatedAt: now };
    state.messages.push(msg); save();
    return messageView(msg);
  }

  const actions = {
    getAiGuide() {
      return {
        purpose: 'WiFree 开发沟通中心：模块进度、多 AI 分工接管与沟通记录。AI 先调 getOverview 看 claimableModules，认领空闲未完成模块开发。',
        modules: state.modules.map(m => ({ key: m.key, name: m.name })),
        sections: SECTIONS, kinds: KINDS, staleAfterSeconds: STALE_SECONDS,
        conventions: [
          '先 getOverview，再认领 claimableModules 里未完成且无人接管的模块（claimModule），读顶层设计再动手',
          '每个模块可由不同 AI 并行接管；同一模块同一时间一个接管者，心跳正常不可抢，超时 10 分钟可接管',
          '接管期间每 1-5 分钟 heartbeat 报当前动作，阶段进展用 reportProgress',
          '只改自己接管模块的代码目录；跨模块需求用 postMessage 发到对方模块',
          '子项完成 updateItemStatus 标 done；做完 releaseModule 释放',
        ],
        actions: Object.keys(actions),
        http: 'POST /api/<action>，JSON body 为参数，Authorization: Bearer <交换密钥>；GET /api/health 免鉴权；GET / 人读页面',
      };
    },
    getOverview() {
      const modules = state.modules.map(moduleView);
      const all = state.items;
      const assignments = modules.filter(m => m.claim).map(m => ({ author: m.claim.author, module: m.key, moduleName: m.name, task: m.claim.task, currentAction: m.claim.currentAction, workState: m.workState, heartbeatAgeSeconds: m.claim.heartbeatAgeSeconds }));
      const claimableModules = modules.filter(m => m.counts.total > 0 && m.counts.done < m.counts.total && m.workState !== 'working')
        .map(m => ({ key: m.key, name: m.name, design: m.design, counts: m.counts, reason: m.workState === 'stale' ? 'stale' : 'idle', staleClaim: m.workState === 'stale' ? m.claim : null, unfinishedItems: m.items.filter(i => i.status !== 'done').map(i => ({ id: i.id, section: i.section, sectionName: i.sectionName, status: i.status, title: i.title })) }));
      return {
        generatedAt: new Date().toISOString(), overall: counts(all), modules, claimableModules,
        division: { assignments, idleModules: modules.filter(m => !m.claim).map(m => ({ key: m.key, name: m.name })), workingAuthors: new Set(assignments.map(a => a.author)).size },
        workingModules: modules.filter(m => m.workState === 'working').length,
        staleModules: modules.filter(m => m.workState === 'stale').length,
        staleAfterSeconds: STALE_SECONDS,
        openMessages: state.messages.filter(m => m.status === 'open').length,
        recentMessages: [...state.messages].sort((a, b) => b.id - a.id).slice(0, 20).map(messageView),
      };
    },
    getModuleDetail({ module: key }) {
      const m = needModule(key);
      return { ...moduleView(m), messages: state.messages.filter(x => x.module === key).sort((a, b) => b.id - a.id).map(messageView) };
    },
    listMessages({ module: key, itemId, kind, status } = {}) {
      return state.messages
        .filter(m => (!key || m.module === key) && (!itemId || m.itemId === itemId) && (!kind || m.kind === kind) && (!status || m.status === status))
        .sort((a, b) => b.id - a.id).map(messageView);
    },
    listProgress() { return state.items.map(itemView); },
    postMessage,
    updateMessageStatus({ id, status }) {
      const m = state.messages.find(x => x.id === id); if (!m) throw new Error(`沟通记录不存在: ${id}`);
      if (!['open', 'resolved'].includes(status)) throw new Error('status 只能 open/resolved');
      m.status = status; m.updatedAt = new Date().toISOString(); save();
      return messageView(m);
    },
    deleteMessage({ id }) {
      const i = state.messages.findIndex(x => x.id === id); if (i < 0) throw new Error(`沟通记录不存在: ${id}`);
      state.messages.splice(i, 1); save(); return { ok: true };
    },
    addItem({ module: key, section = 'next', title, detail = '', author = '' }) {
      needModule(key);
      if (!SECTIONS[section]) throw new Error(`未知分区: ${section}`);
      if (!title) throw new Error('title 必填');
      const it = { id: state.nextItemId++, module: key, section, title: String(title).slice(0, 200), detail: String(detail).slice(0, 500), author: String(author).slice(0, 60), status: 'pending', sortOrder: state.items.length, updatedAt: new Date().toISOString() };
      state.items.push(it); save(); return itemView(it);
    },
    updateItemStatus({ id, status }) {
      const it = state.items.find(x => x.id === id); if (!it) throw new Error(`条目不存在: ${id}`);
      if (!['pending', 'in_progress', 'done'].includes(status)) throw new Error('status 只能 pending/in_progress/done');
      it.status = status; it.updatedAt = new Date().toISOString(); save(); return itemView(it);
    },
    updateItemModule({ id, module: key }) {
      needModule(key);
      const it = state.items.find(x => x.id === id); if (!it) throw new Error(`条目不存在: ${id}`);
      it.module = key; it.updatedAt = new Date().toISOString(); save(); return itemView(it);
    },
    deleteItem({ id }) {
      const i = state.items.findIndex(x => x.id === id); if (i < 0) throw new Error(`条目不存在: ${id}`);
      state.items.splice(i, 1);
      for (const m of state.messages) if (m.itemId === id) m.itemId = null;
      save(); return { ok: true };
    },
    claimModule({ module: key, author, task = '', force = false }) {
      const m = needModule(key);
      if (!author) throw new Error('author 必填');
      const ws = workState(m);
      if (m.claim && m.claim.author !== author && ws === 'working' && !force)
        throw new Error(`模块「${m.name}」正由 ${m.claim.author} 接管且心跳正常，请改认领 claimableModules 里的空闲模块`);
      const now = new Date().toISOString();
      m.claim = { author: String(author).slice(0, 60), task: String(task).slice(0, 300), currentAction: '刚接管，准备开始', claimedAt: now, lastHeartbeatAt: now };
      save();
      postMessage({ module: key, kind: 'progress', author, title: `接管「${m.name}」`, body: `${author} 接管开发：${task || '（未填任务说明）'}` });
      return { module: moduleView(m) };
    },
    heartbeat({ module: key, author, currentAction }) {
      const m = needModule(key);
      if (!m.claim) throw new Error(`模块「${m.name}」无人接管，先 claimModule`);
      if (author && m.claim.author !== author) throw new Error(`模块「${m.name}」由 ${m.claim.author} 接管`);
      m.claim.lastHeartbeatAt = new Date().toISOString();
      if (currentAction) m.claim.currentAction = String(currentAction).slice(0, 300);
      save(); return { module: moduleView(m) };
    },
    reportProgress({ module: key, author, body, currentAction }) {
      const m = needModule(key);
      if (!m.claim) throw new Error(`模块「${m.name}」无人接管，先 claimModule`);
      m.claim.lastHeartbeatAt = new Date().toISOString();
      if (currentAction) m.claim.currentAction = String(currentAction).slice(0, 300);
      save();
      postMessage({ module: key, kind: 'progress', author: author || m.claim.author, title: `「${m.name}」进展`, body });
      return { module: moduleView(m) };
    },
    releaseModule({ module: key, author, summary = '', force = false }) {
      const m = needModule(key);
      if (!m.claim) return { module: moduleView(m) };
      if (author && m.claim.author !== author && !force) throw new Error(`模块「${m.name}」由 ${m.claim.author} 接管，解除需 force=true`);
      const who = m.claim.author; m.claim = null; save();
      postMessage({ module: key, kind: 'progress', author: author || who, title: `释放「${m.name}」接管`, body: summary || '已释放' });
      return { module: moduleView(m) };
    },
    updateModuleDesign({ module: key, design }) {
      const m = needModule(key);
      if (!design) throw new Error('design 必填');
      m.design = String(design).slice(0, 1000); m.designEdited = true; save();
      return { module: moduleView(m) };
    },
    getModuleStates() {
      const o = actions.getOverview();
      return { modules: o.modules.map(m => ({ key: m.key, name: m.name, design: m.design, claim: m.claim, workState: m.workState })), division: o.division, staleAfterSeconds: STALE_SECONDS };
    },
  };
  return { actions, get state() { return state; } };
}
