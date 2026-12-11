import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell, Bot, Cable, CalendarClock, ChevronRight, CircleAlert, CircleCheck, Database, Handshake, LayoutGrid, MessageCircle, Orbit, RefreshCw, Search, UserRound,
} from 'lucide-react';
import { api } from './api.js';
import { Dashboard } from './dashboard.jsx';
import { AgentEditor, DeleteEditor, NotificationEditor, ProviderEditor, ScheduleEditor } from './editors.jsx';
import { ExchangePage } from './exchange.jsx';
import { AgentsPage, ConnectionsPage, InboxPage, SchedulesPage } from './pages.jsx';
import { PersonalPage, PersonalShortcuts, personalLinks } from './personal.jsx';
import { PublicationStatusDialog } from './publication.jsx';
import { Button, IconButton, PageHeader } from './ui.jsx';
import { ChatPage, RunDialog } from './workspace.jsx';

const workspaceSections = [
  { id: 'overview', label: '概览', icon: LayoutGrid },
  { id: 'chat', label: '对话', icon: MessageCircle },
  { id: 'exchange', label: 'Agent 对接', shortLabel: '对接', icon: Handshake },
  { id: 'connections', label: 'API 接入', icon: Cable },
  { id: 'agents', label: 'Agent', icon: Bot },
  { id: 'schedules', label: '定时任务', icon: CalendarClock },
  { id: 'inbox', label: '消息中心', icon: Bell },
];
const personalHome = { id: 'personal', label: '个人管理', shortLabel: '个人', icon: UserRound };
const sections = [...workspaceSections, personalHome, ...personalLinks];
const initialState = {
  providers: [], agents: [], schedules: [], runs: [], notifications: [], unread: 0,
  settings: { enabled: false, hasUrl: false, channel: 'generic', chatId: '' },
  personalCounts: {},
  exchangeEnabled: false,
};
const desktopKey = 'agent-desk-browser-notifications';
const savedMessages = {
  provider: 'API 连接已保存。', agent: 'Agent 已保存。', schedule: '定时任务已保存。',
  notifications: '通知设置已保存。', delete: '已删除。',
};

function readHash() {
  const [section, id] = window.location.hash.slice(1).split('/');
  if (!sections.some((item) => item.id === section)) return { section: 'overview', id: null };
  if (section === 'agents' && id) return { section: 'chat', id };
  return { section, id: section === 'chat' ? id || null : null };
}

function NavigationLink({ item: { id, label, shortLabel, icon: Icon }, section, parentActive = false, className = '' }) {
  const current = section === id;
  return (
    <a className={'nav-item ' + className + (current || parentActive ? ' active' : '')} href={'#' + id}
      aria-label={shortLabel ? label : undefined} aria-current={current ? 'page' : parentActive ? 'location' : undefined}>
      <Icon size={19} strokeWidth={1.8} /><span>{shortLabel ?? label}</span>
    </a>
  );
}

function Sidebar({ section, isPersonal }) {
  return (
    <aside className="sidebar">
      <a className="brand" href="#overview" aria-label="Agent Desk 概览">
        <span className="brand-icon"><Orbit size={25} strokeWidth={1.9} /></span>
        <span>Agent Desk</span>
      </a>
      <nav className="side-navigation" aria-label="工作区">
        <div className="nav-group">
          <span className="nav-heading">工作区</span>
          {workspaceSections.map((item) => <NavigationLink key={item.id} item={item} section={section} />)}
          <NavigationLink item={personalHome} section={section} parentActive={isPersonal} className="nav-personal-entry" />
        </div>
        <div className="nav-group personal-nav">
          <a href="#personal" className="nav-heading nav-heading-link" aria-current={section === 'personal' ? 'page' : undefined}>个人管理</a>
          {personalLinks.map((item) => <NavigationLink key={item.id} item={item} section={section} />)}
        </div>
      </nav>
      <div className="sidebar-bottom">
        <div className="local-card"><Database size={19} /><div><strong>本地存储</strong><small>数据保存在此设备</small></div></div>
      </div>
    </aside>
  );
}

function Topbar({ section, agent, connection, unread, navigate }) {
  const current = sections.find((item) => item.id === section);
  const connectionLabel = { connected: '本地运行', connecting: '正在连接', offline: '服务离线' }[connection];
  return (
    <header className="topbar">
      <div className="breadcrumbs" aria-label="当前位置">
        <a href="#overview" className="crumb-home">工作台</a><ChevronRight size={14} />
        {agent ? <><a href="#chat">对话</a><ChevronRight size={14} /><strong>{agent.name}</strong></> : <strong>{current.label}</strong>}
      </div>
      <div className="topbar-actions">
        <span className={'connection-state ' + connection}><span />{connectionLabel}</span>
        <span className="topbar-divider" />
        <IconButton icon={Bell} label={unread ? '消息中心，' + unread + ' 条未读' : '打开消息中心'} className="topbar-bell" onClick={() => navigate('inbox')}>
          {unread > 0 && <span className="bell-indicator" />}
        </IconButton>
      </div>
    </header>
  );
}

export function App() {
  const [route, setRoute] = useState(readHash);
  const [state, setState] = useState(initialState);
  const [connection, setConnection] = useState('connecting');
  const [modal, setModal] = useState(null);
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
        window.location.hash = 'inbox';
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
      navigate('schedules');
      setModal((current) => current === modal ? { kind: 'schedule', selectedAgentId: saved.id } : current);
    } else {
      setModal((current) => current === modal ? null : current);
      if (modal.kind === 'provider') navigate('connections');
      if (modal.kind === 'agent' && !modal.item) navigate('chat/' + saved.id);
      if (modal.kind === 'schedule') navigate('schedules');
      if (modal.kind === 'delete' && modal.resource === 'agent' && route.id === modal.item.id) navigate('agents');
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

  const { section, id } = route;
  const isPersonal = personalLinks.some((item) => item.id === section);
  const agent = section === 'chat' ? state.agents.find((item) => item.id === id)
    ?? state.agents.find((item) => state.providers.some((provider) => provider.id === item.providerId))
    ?? state.agents[0] : undefined;
  const common = { edit, remove, navigate, refresh, flash, openPublication };
  const editorProps = { item: modal?.item, onClose, onSaved };
  const ToastIcon = toast?.error ? CircleAlert : CircleCheck;

  return (
    <div className="shell">
      <Sidebar section={section} isPersonal={isPersonal} />
      <div className="main-shell">
        <Topbar {...{ section, agent, connection, navigate }} unread={state.unread} />
        <main className="content">
          {connection === 'offline' && (
            <div className="offline-banner" role="alert"><CircleAlert size={18} />
              <span>无法连接到本地服务。</span><Button variant="quiet" icon={RefreshCw} onClick={refresh}>重试</Button>
            </div>
          )}
          {section === 'overview' && <Dashboard state={state} navigate={navigate} edit={edit} openRun={openRun} />}
          {section === 'chat' && <ChatPage agents={state.agents} providers={state.providers} schedules={state.schedules}
            agent={agent} exchangeEnabled={state.exchangeEnabled} {...common} />}
          {section === 'exchange' && <ExchangePage />}
          {section === 'connections' && <ConnectionsPage providers={state.providers} {...common} />}
          {section === 'agents' && <AgentsPage agents={state.agents} providers={state.providers} {...common} />}
          {section === 'schedules' && <SchedulesPage state={state} {...common} />}
          {section === 'inbox' && <InboxPage state={state} openRun={openRun} {...common} />}
          {section === 'personal' && <>
            <PageHeader title="个人管理">
              <Button icon={Search} variant="secondary" onClick={() => openPublication()}>查询发布状态</Button>
            </PageHeader>
            <PersonalShortcuts counts={state.personalCounts} />
          </>}
          {isPersonal && <PersonalPage key={section} kind={section} {...common} />}
        </main>
      </div>
      {modal?.kind === 'provider' && <ProviderEditor {...editorProps} />}
      {modal?.kind === 'agent' && <AgentEditor {...editorProps} providers={state.providers} />}
      {modal?.kind === 'schedule' && <ScheduleEditor {...editorProps} agents={state.agents} selectedAgentId={modal.selectedAgentId} />}
      {modal?.kind === 'notifications' && <NotificationEditor {...editorProps} settings={state.settings} desktop={desktop} changeDesktop={changeDesktop} />}
      {modal?.kind === 'delete' && <DeleteEditor {...editorProps} kind={modal.resource} />}
      {modal?.kind === 'run' && <RunDialog id={modal.id} onClose={onClose} />}
      {modal?.kind === 'publication' && <PublicationStatusDialog publicationId={modal.id} onClose={onClose} />}
      {toast && <div className={'toast' + (toast.error ? ' toast-error' : '')} role="status"><ToastIcon size={19} /><span>{toast.message}</span></div>}
    </div>
  );
}
