import { useState } from 'react';
import {
  ArrowRight, Bell, Bot, CalendarClock, Cable, CheckCheck, ChevronRight, Pencil, Play, Plus, Settings2, Trash2,
} from 'lucide-react';
import { api } from './api.js';
import {
  AgentMark, Button, EmptyState, IconButton, Mark, PageHeader, ProviderMark, Status, Switch,
  dateLabel, displayAddress, formats, timingLabel,
} from './ui.jsx';

export function ConnectionsPage({ providers, edit, remove }) {
  return (
    <>
      <PageHeader title="API 接入" description="配置模型端点，在 Agent 中复用连接。">
        <Button icon={Plus} onClick={() => edit('provider')}>添加连接</Button>
      </PageHeader>
      {providers.length ? (
        <div className="item-grid">
          {providers.map((provider) => (
            <article className="panel item-card" key={provider.id}>
              <div className="item-card-heading">
                <ProviderMark format={provider.format} />
                <div><h2>{provider.name}</h2><p>{formats[provider.format]?.name}</p></div>
                <IconButton icon={Trash2} label={'删除 ' + provider.name} className="danger-icon" onClick={() => remove('provider', provider)} />
              </div>
              <dl className="item-data">
                <div><dt>模型</dt><dd>{provider.model || '由请求配置决定'}</dd></div>
                <div><dt>端点</dt><dd title={displayAddress(provider.endpoint)}>{displayAddress(provider.endpoint)}</dd></div>
              </dl>
              <div className="item-card-footer">
                <span>{provider.hasKey ? '已保存密钥' : '未配置密钥'}</span>
                <Button variant="secondary" icon={Pencil} onClick={() => edit('provider', provider)}>配置</Button>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <section className="panel">
          <EmptyState icon={Cable} title="添加你的第一个 API 连接" description="支持 OpenAI 兼容接口、Anthropic、Gemini 和自定义 HTTP。">
            <Button icon={Plus} onClick={() => edit('provider')}>添加连接</Button>
          </EmptyState>
        </section>
      )}
    </>
  );
}

export function AgentsPage({ agents, providers, edit, remove, navigate }) {
  return (
    <>
      <PageHeader title="Agent" description="为每个 Agent 配置模型与系统提示词。">
        <Button icon={Plus} onClick={() => edit('agent')}>新建 Agent</Button>
      </PageHeader>
      {agents.length ? (
        <div className="item-grid">
          {agents.map((agent, index) => {
            const provider = providers.find((item) => item.id === agent.providerId);
            return (
              <article className="panel item-card" key={agent.id}>
                <div className="item-card-heading">
                  <AgentMark index={index} />
                  <div><h2>{agent.name}</h2><p>{provider?.name || '待配置 API 连接'}</p></div>
                  <IconButton icon={Trash2} label={'删除 ' + agent.name} className="danger-icon" onClick={() => remove('agent', agent)} />
                </div>
                {agent.description && <p className="item-description">{agent.description}</p>}
                <div className="item-card-footer">
                  <Button icon={Pencil} variant="quiet" onClick={() => edit('agent', agent)}>编辑</Button>
                  <Button icon={ArrowRight} variant="secondary" onClick={() => navigate('agents/' + agent.id)}>打开 Agent</Button>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <section className="panel">
          <EmptyState icon={Bot} title="创建你的第一个 Agent" description="给它一个角色、一组指令和一个模型。">
            <Button icon={Plus} onClick={() => edit('agent')}>新建 Agent</Button>
          </EmptyState>
        </section>
      )}
    </>
  );
}

export function SchedulesPage({ state, edit, remove, refresh, flash }) {
  const [busyId, setBusyId] = useState(null);
  async function action(schedule, mode, enabled) {
    setBusyId(schedule.id);
    try {
      const path = 'schedules/' + schedule.id;
      await (mode === 'run'
        ? api(path + '/run', { method: 'POST', body: {} })
        : api(path, { method: 'PATCH', body: { enabled } }));
      await refresh();
      flash(mode === 'run' ? '任务已开始运行。' : enabled ? '任务已启用。' : '任务已停用。');
    } catch (error) {
      flash(error.message, true);
    } finally {
      setBusyId(null);
    }
  }
  return (
    <>
      <PageHeader title="定时任务" description="让 Agent 按本机时间执行指令，并发送结果。">
        <Button icon={Plus} onClick={() => edit('schedule')}>新建任务</Button>
      </PageHeader>
      {state.schedules.length ? (
        <section className="panel table-panel">
          <table className="schedule-table">
            <thead><tr><th>任务</th><th>频率</th><th>下次运行</th><th>启用</th><th><span className="sr-only">操作</span></th></tr></thead>
            <tbody>
              {state.schedules.map((schedule) => {
                const agent = state.agents.find(({ id }) => id === schedule.agentId);
                const running = state.runs.some((run) => run.scheduleId === schedule.id && run.status === 'running');
                return (
                  <tr key={schedule.id}>
                    <td><div className="table-item"><Mark icon={CalendarClock} tone="peach" size={18} className="mark-small" />
                      <div><strong>{schedule.name}</strong><small>{agent?.name || '待选择 Agent'}</small></div>
                    </div></td>
                    <td>{timingLabel(schedule.timing)}</td>
                    <td>{running ? <Status value="running" /> : dateLabel(schedule.nextAt)}</td>
                    <td><Switch label={'启用 ' + schedule.name} checked={schedule.enabled} disabled={busyId != null} onChange={(enabled) => action(schedule, 'toggle', enabled)} /></td>
                    <td><div className="table-actions">
                      <IconButton icon={Play} label={'立即运行 ' + schedule.name} disabled={running || busyId != null || !agent?.providerId} onClick={() => action(schedule, 'run')} />
                      <IconButton icon={Pencil} label={'编辑 ' + schedule.name} onClick={() => edit('schedule', schedule)} />
                      <IconButton icon={Trash2} label={'删除 ' + schedule.name} className="danger-icon" onClick={() => remove('schedule', schedule)} />
                    </div></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      ) : (
        <section className="panel">
          <EmptyState icon={CalendarClock} title="还没有定时任务" description="支持单次、每日、每周和固定间隔。">
            <Button icon={Plus} onClick={() => edit('schedule')}>新建任务</Button>
          </EmptyState>
        </section>
      )}
      <p className="page-note"><CalendarClock size={16} /> 本地服务运行期间，关闭网页也会继续执行任务。</p>
    </>
  );
}

export function InboxPage({ state, edit, openRun, refresh, flash }) {
  const [reading, setReading] = useState(false);
  async function markRead(id) {
    try {
      await api('notifications/read', { method: 'POST', body: id ? { id } : {} });
      await refresh();
    } catch (error) {
      flash(error.message, true);
    }
  }
  async function markAll() {
    setReading(true);
    await markRead();
    setReading(false);
  }
  const deliveryStatus = { sent: 'delivered', pending: 'pending', failed: 'deliveryFailed' };
  return (
    <>
      <PageHeader title="消息中心" description={state.unread ? state.unread + ' 条未读消息' : '查看定时任务发送的结果。'}>
        <Button icon={Settings2} variant="secondary" onClick={() => edit('notifications')}>通知设置</Button>
        {state.unread > 0 && <Button icon={CheckCheck} variant="quiet" busy={reading} onClick={markAll}>全部已读</Button>}
      </PageHeader>
      <section className="panel inbox-panel">
        {state.notifications.length ? state.notifications.map((notice) => (
          <button className={'inbox-row' + (notice.readAt == null ? ' unread' : '')} key={notice.id} onClick={() => {
            openRun(notice.runId);
            if (notice.readAt == null) void markRead(notice.id);
          }}>
            <Mark icon={Bell} tone={notice.status === 'failed' ? 'peach' : 'green'} size={19} />
            <span className="inbox-body">
              <span className="inbox-title"><strong>{notice.title}</strong>{notice.readAt == null && <span className="unread-dot" />}</span>
              <span className="inbox-preview">{notice.message}</span>
              {notice.deliveryError && <small className="inbox-error">{notice.deliveryError}</small>}
            </span>
            <span className="inbox-meta">
              <time dateTime={new Date(notice.createdAt).toISOString()}>{dateLabel(notice.createdAt)}</time>
              {deliveryStatus[notice.delivery] && <Status value={deliveryStatus[notice.delivery]} />}
            </span>
            <ChevronRight size={17} className="row-chevron" />
          </button>
        )) : (
          <EmptyState icon={Bell} title="暂无消息" description="开启任务通知后，执行结果会发送到这里。">
            <Button icon={Settings2} variant="secondary" onClick={() => edit('notifications')}>配置推送渠道</Button>
          </EmptyState>
        )}
      </section>
    </>
  );
}
