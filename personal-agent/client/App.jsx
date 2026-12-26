import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell, CarFront, CircleAlert, CircleCheck, Clapperboard, Database, Handshake, MessageCircle, Orbit, RefreshCw, Settings2, Store, UserRound,
} from 'lucide-react';
import { api } from './modules/core/index.js';
import { AgentInboxPage } from './modules/agent-inbox/index.js';
import { AgentEditor, DeleteEditor, NotificationEditor, ProviderEditor, ScheduleEditor } from './modules/core/index.js';
import { useExchangeInbox } from './modules/exchange/index.js';
import { ExchangePage, poolTabs } from './modules/exchange/index.js';
import { AgentsPage, ConnectionsPage, GeocodeSettingsPage, InboxPage, SchedulesPage } from './modules/workspace/index.js';
import { PersonalPage, personalTabs, shopTabs } from './modules/personal/index.js';
import { PublicationStatusDialog } from './modules/exchange/index.js';
import { Button, SectionTabs, UnreadCount } from './modules/core/index.js';
import { ChatPage, RunDialog } from './modules/workspace/index.js';
import { ShopStorefront } from './modules/shop/index.js';
import { VideosPage } from './modules/videos/index.js';
import { PairingPage } from './modules/pairing/index.js';
import { RidesPage, RidesSettings, ridesTabs } from './modules/rides/index.js';

const sections = [
  { id: 'chat', label: '对话', icon: MessageCircle },
  { id: 'personal', label: '我的', icon: UserRound },
  { id: 'shop', label: '店铺', icon: Store },
  { id: 'videos', label: '视频', icon: Clapperboard },
  { id: 'rides', label: '出行', icon: CarFront },
  { id: 'pool', label: '池子', icon: Handshake },
  { id: 'settings', label: '设置', icon: Settings2 },
];
const settingsTabs = [
  { id: 'connections', label: '模型连接' },
  { id: 'agents', label: '个人 AI' },
  { id: 'schedules', label: '定时任务' },
  { id: 'agent', label: '智能体收件箱' },
  { id: 'map', label: '地图服务' },
  { id: 'pairing', label: 'App 配对' },
  { id: 'rides', label: '出行服务' },
];
const sectionTabs = { personal: personalTabs, shop: shopTabs, rides: ridesTabs, pool: poolTabs, settings: settingsTabs };
const legacyRoutes = {
  overview: 'chat', needs: 'personal/needs', skills: 'personal/abilities', services: 'personal/abilities',
  products: 'shop/products', exchange: 'pool', inbox: 'pool/messages',
  connections: 'settings/connections', agents: 'settings/agents', schedules: 'settings/schedules',
};
const initialState = {
  providers: [], agents: [], schedules: [], runs: [], notifications: [], unread: 0,
  settings: { enabled: false, hasUrl: false, channel: 'generic', chatId: '' },
  exchangeEnabled: false, pools: [], currentPoolId: null,
};
const desktopKey = 'agent-desk-browser-notifications';
const savedMessages = {
  provider: 'API 连接已保存。', agent: 'Agent 已保存。', schedule: '定时任务已保存。',
  notifications: '通知设置已保存。', delete: '已删除。',
};

function readHash() {
  const [name, detail] = window.location.hash.slice(1).split('/');
  if (name === 'agents' && detail) return { section: 'chat', id: detail };
  const legacyShopTabs = { products: 'products', shop: 'storefront', 'shop-manage': 'manage' };
  const [section, tab] = name === 'personal' && Object.hasOwn(legacyShopTabs, detail)
    ? ['shop', legacyShopTabs[detail]]
    : Object.hasOwn(legacyRoutes, name) ? legacyRoutes[name].split('/') : [name, detail];
  if (Object.hasOwn(sectionTabs, section)) {
    const tabs = sectionTabs[section];
    return { section, tab: tabs.find(({ id }) => id === tab)?.id ?? tabs[0].id };
  }
  if (section === 'videos') return { section: 'videos' };
  return { section: 'chat', id: section === 'chat' && detail ? detail : null };
}

const entryRoleKey = 'wifree.rides.role';
const entryChosenKey = 'wifree.entry.roleChosen';
function savedEntryRole() {
  try { return localStorage.getItem(entryRoleKey) === 'driver' ? 'driver' : 'passenger'; } catch { return 'passenger'; }
}
function entryRoleChosen() {
  try { return localStorage.getItem(entryChosenKey) === '1'; } catch { return true; }
}

function EntryRoleDialog({ open, onChoose }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open ]);
  if (!open) return null;
  return (
    <dialog ref={ref} className="dialog entry-role-dialog" aria-labelledby="entry-role-title"
      onCancel={(event) => { event.preventDefault(); onChoose('passenger'); }}>
      <div className="dialog-heading"><div>
        <h2 id="entry-role-title">你主要以什么身份出行？</h2>
        <p>选好后作为默认身份，之后点「出行」直接进入该身份界面；要换身份在「设置 → 出行服务」里切换。</p>
      </div></div>
      <div className="dialog-body entry-role-body">
        <button type="button" className="entry-role-card" onClick={() => onChoose('passenger')}>
          <UserRound size={26} /><strong>我是乘客</strong><span>找顺风车、发布出行需求，等司机接单</span>
        </button>
        <button type="button" className="entry-role-card" onClick={() => onChoose('driver')}>
          <CarFront size={26} /><strong>我是司机</strong><span>发布顺路行程、搜索乘客需求接单</span>
        </button>
        <button type="button" className="entry-role-skip" onClick={() => onChoose('passenger')}>先跳过，默认乘客</button>
      </div>
    </dialog>
  );
}

function Sidebar({ section, tab, unread, ridesEnabled, rideRole }) {
  return (
    <aside className="sidebar">
      <a className="brand" href="#chat" aria-label="Agent Desk 对话">
        <span className="brand-icon"><Orbit size={25} strokeWidth={1.9} /></span>
        <span>Agent Desk</span>
      </a>
      <nav className="side-navigation" aria-label="工作区">
        {sections.filter(({ id }) => id !== 'rides' || ridesEnabled).map(({ id, label, icon: Icon }) => (
          <div key={id} className="nav-entry">
            <a className={'nav-item' + (section === id ? ' active' : '')} href={'#' + id}
              aria-current={section === id ? 'page' : undefined}>
              <Icon size={19} strokeWidth={1.8} /><span>{id === 'rides' ? label + ' · ' + (rideRole === 'driver' ? '司机' : '乘客') : label}</span>
              {id === 'pool' && <UnreadCount count={unread} />}
            </a>
            {sectionTabs[id] && id !== 'pool' && id !== 'settings' && section === id && (
              <nav className="nav-submenu" aria-label={label + '子菜单'}>
                {sectionTabs[id].map(({ id: subId, label: subLabel, icon: SubIcon }) => (
                  <a key={subId} href={'#' + id + '/' + subId}
                    className={'nav-subitem' + (tab === subId ? ' active' : '')}
                    aria-current={tab === subId ? 'page' : undefined}>
                    <SubIcon size={15} strokeWidth={1.8} /><span>{subLabel}</span>
                  </a>
                ))}
              </nav>
            )}
          </div>
        ))}
      </nav>
      <div className="sidebar-bottom">
        <div className="local-card"><Database size={18} /><div><strong>本地运行</strong><small>数据在自己手里</small></div></div>
      </div>
    </aside>
  );
}

function Topbar({ section, connection }) {
  const current = sections.find((item) => item.id === section);
  const connectionLabel = { connected: '本地运行', connecting: '正在连接', offline: '服务离线' }[connection];
  return (
    <header className="topbar">
      <strong>{current.label}</strong>
      <span className={'connection-state ' + connection}><span />{connectionLabel}</span>
    </header>
  );
}

function WorkstationApp() {
  const [route, setRoute] = useState(readHash);
  const [state, setState] = useState(initialState);
  const currentPool = (state.pools ?? []).find((pool) => pool.id === state.currentPoolId);
  const inbox = useExchangeInbox(state.exchangeEnabled, state.currentPoolId, currentPool?.updatedAt ?? null);
  const [connection, setConnection] = useState('connecting');
  const [modal, setModal] = useState(null);
  const [rideRole, setRideRole] = useState(savedEntryRole);
  const [entryOpen, setEntryOpen] = useState(false);
  // 第一次点击「出行」才选身份作为默认；选过之后直接进该角色界面，不再弹。
  useEffect(() => {
    if (route.section === 'rides' && !entryRoleChosen()) setEntryOpen(true);
  }, [route.section]);
  function chooseEntryRole(role) {
    setRideRole(role);
    setEntryOpen(false);
    try {
      localStorage.setItem(entryRoleKey, role);
      localStorage.setItem(entryChosenKey, '1');
    } catch { /* 隐私模式 */ }
    // 在出行页选的身份直接落到该角色首页；设置里切换不跳页。
    if (route.section === 'rides') {
      window.location.hash = role === 'driver' ? '#rides/driver' : '#rides/search';
    }
  }
  const [toast, setToast] = useState(null);
  const [desktop, setDesktop] = useState(() => 'Notification' in window
    && Notification.permission === 'granted' && localStorage.getItem(desktopKey) === 'true');
  const requestNumber = useRef(0);
  const snapshotNumber = useRef(0);
  const previousNotices = useRef(null);

  const refresh = useCallback(async () => {
    const number = ++requestNumber.current;
    try {
      const snapshot = await api('state');
      if (number >= snapshotNumber.current) {
        snapshotNumber.current = number;
        setState(snapshot);
        setConnection('connected');
      }
    } catch {
      if (number >= snapshotNumber.current) {
        snapshotNumber.current = number;
        setConnection('offline');
      }
    }
  }, []);

  useEffect(() => {
    function onHash() {
      setRoute(readHash());
      window.scrollTo(0, 0);
    }
    window.addEventListener('hashchange', onHash);
    window.addEventListener('focus', refresh);
    void refresh();
    const timer = setInterval(refresh, 3500);
    return () => {
      clearInterval(timer);
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);

  useEffect(() => {
    if (connection !== 'connected') return;
    const known = previousNotices.current;
    previousNotices.current = new Set(state.notifications.map(({ id }) => id));
    if (!known || !desktop || Notification.permission !== 'granted') return;
    const newest = state.notifications.find((notice) => notice.readAt == null && !known.has(notice.id));
    if (!newest) return;
    try {
      const notification = new Notification(newest.title, { body: newest.message, tag: newest.id });
      notification.onclick = () => {
        window.focus();
        window.location.hash = 'pool/messages';
        notification.close();
      };
    } catch {
      // The result is already saved in the inbox when system notifications are unavailable.
    }
  }, [connection, desktop, state.notifications]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4200);
    return () => clearTimeout(timer);
  }, [toast]);

  function navigate(destination) {
    window.location.hash = destination;
  }

  function flash(message, error = false) {
    setToast({ message, error });
  }

  function edit(kind, item, selectedAgentId) {
    if (kind === 'schedule' && !item && !state.agents.length) {
      setModal({ kind: 'agent', after: 'schedule' });
    } else {
      setModal({ kind, item, selectedAgentId });
    }
  }

  function remove(kind, item) {
    setModal({ kind: 'delete', resource: kind, item });
  }

  function openRun(id) {
    setModal({ kind: 'run', id });
  }

  function openPublication(id) {
    setModal({ kind: 'publication', id });
  }

  const onClose = () => setModal(null);

  async function onSaved(saved) {
    await refresh();
    if (modal.after === 'schedule') {
      navigate('settings/schedules');
      setModal((current) => current === modal ? { kind: 'schedule', selectedAgentId: saved.id } : current);
    } else {
      setModal((current) => current === modal ? null : current);
      if (modal.kind === 'provider') navigate('settings/connections');
      if (modal.kind === 'agent' && !modal.item) navigate('chat/' + saved.id);
      if (modal.kind === 'schedule') navigate('settings/schedules');
      if (modal.kind === 'delete' && modal.resource === 'agent' && route.id === modal.item.id) navigate('settings/agents');
    }
    flash(savedMessages[modal.kind]);
  }

  async function changeDesktop(enabled) {
    if (enabled && (!('Notification' in window) || await Notification.requestPermission() !== 'granted')) {
      throw new Error('浏览器未授权系统通知，请检查网站通知权限。');
    }
    setDesktop(enabled);
    localStorage.setItem(desktopKey, String(enabled));
  }

  const { section, tab, id } = route.section === 'rides' && !state.ridesEnabled ? { section: 'chat' } : route;
  const agent = section === 'chat' ? state.agents.find((item) => item.id === id)
    ?? state.agents.find((item) => state.providers.some((provider) => provider.id === item.providerId))
    ?? state.agents[0] : undefined;
  const common = { edit, remove, navigate, refresh, flash, openPublication };
  const editorProps = { item: modal?.item, onClose, onSaved };
  const ToastIcon = toast?.error ? CircleAlert : CircleCheck;
  const unread = state.unread + inbox.unread;

  return (
    <div className="shell">
      <Sidebar section={section} tab={tab} unread={unread} ridesEnabled={state.ridesEnabled} rideRole={rideRole} />
      <div className="main-shell">
        <Topbar section={section} connection={connection} />
        <main className="content">
          {connection === 'offline' && (
            <div className="offline-banner" role="alert"><CircleAlert size={18} />
              <span>无法连接到本地服务。</span><Button variant="quiet" icon={RefreshCw} onClick={refresh}>重试</Button>
            </div>
          )}
          {section === 'chat' && <ChatPage agents={state.agents} providers={state.providers} schedules={state.schedules}
            agent={agent} exchangeEnabled={state.exchangeEnabled} {...common} />}
          {section === 'personal' && <PersonalPage key={tab} tab={tab} providers={state.providers} {...common} />}
          {section === 'shop' && <PersonalPage key={tab} tab={tab} section="shop" tabs={shopTabs} providers={state.providers} {...common} />}
          {section === 'videos' && <VideosPage flash={flash} />}
          {section === 'rides' && <RidesPage tab={tab} pool={currentPool} connected={state.exchangeEnabled} inbox={inbox} {...common} />}
          {section === 'pool' && <ExchangePage tab={tab} inbox={inbox} unread={unread}
            state={state} refresh={refresh} flash={flash}>
            <InboxPage state={state} openRun={openRun} {...common} />
          </ExchangePage>}
          {section === 'settings' && <>
            <div className="section-switcher">
              <SectionTabs section="settings" label="设置分类" active={tab} tabs={settingsTabs} />
              <Button icon={Bell} variant="quiet" onClick={() => edit('notifications')}>通知设置</Button>
            </div>
            {tab === 'connections' && <ConnectionsPage providers={state.providers} {...common} />}
            {tab === 'agents' && <AgentsPage agents={state.agents} providers={state.providers} {...common} />}
            {tab === 'schedules' && <SchedulesPage state={state} {...common} />}
            {tab === 'agent' && <AgentInboxPage {...common} />}
            {tab === 'map' && <GeocodeSettingsPage {...common} />}
            {tab === 'pairing' && <PairingPage flash={flash} />}
            {tab === 'rides' && <RidesSettings enabled={Boolean(state.ridesEnabled)} role={rideRole} onRole={chooseEntryRole} {...common} />}
          </>}
        </main>
      </div>
      {modal?.kind === 'provider' && <ProviderEditor {...editorProps} />}
      {modal?.kind === 'agent' && <AgentEditor {...editorProps} providers={state.providers} />}
      {modal?.kind === 'schedule' && <ScheduleEditor {...editorProps} agents={state.agents} selectedAgentId={modal.selectedAgentId} />}
      {modal?.kind === 'notifications' && <NotificationEditor {...editorProps} settings={state.settings} desktop={desktop} changeDesktop={changeDesktop} />}
      {modal?.kind === 'delete' && <DeleteEditor {...editorProps} kind={modal.resource} />}
      {modal?.kind === 'run' && <RunDialog id={modal.id} onClose={onClose} />}
      {modal?.kind === 'publication' && <PublicationStatusDialog publicationId={modal.id} onClose={onClose} />}
      <EntryRoleDialog open={entryOpen} onChoose={chooseEntryRole} />
      {toast && <div className={'toast' + (toast.error ? ' toast-error' : '')} role="status"><ToastIcon size={19} /><span>{toast.message}</span></div>}
    </div>
  );
}

// 店铺独立网页：/shop 只渲染顾客店铺页，不带工作站导航，可单独分享给顾客。
// 当前预览部署仍由预览口令在服务端整体保护；真实对外时只公开此页与下单接口，
// 工作站其余页面和 API 继续要求口令/本地访问。
export function App() {
  if (window.location.pathname === '/shop' || window.location.pathname === '/shop/') {
    return (
      <main className="standalone-shop">
        <ShopStorefront standalone />
      </main>
    );
  }
  return <WorkstationApp />;
}
