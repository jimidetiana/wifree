import { useEffect, useState } from 'react';
import {
  ArrowRight, Bell, Bot, CalendarClock, Cable, CheckCheck, ChevronRight, Pencil, Play, Plus, Trash2,
} from 'lucide-react';
import { api } from '../core/index.js';
import {
  AgentMark, Button, EmptyState, IconButton, Mark, PageHeader, ProviderMark, Status, Switch,
  dateLabel, displayAddress, formats, timingLabel,
} from '../core/index.js';

export function ConnectionsPage({ providers, edit, remove }) {
  return (
    <>
      <PageHeader title="模型连接" description="配置模型端点，供个人 AI 使用。">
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
      <PageHeader title="个人 AI" description="配置个人 AI 的模型与系统提示词。">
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
                  <Button icon={ArrowRight} variant="secondary" onClick={() => navigate('chat/' + agent.id)}>打开对话</Button>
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

export function InboxPage({ state, openRun, refresh, flash }) {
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
    <section className="panel inbox-panel">
      <div className="panel-heading messages-heading">
        <div><h2>任务通知</h2><p>{state.unread ? state.unread + ' 条未读通知' : '查看定时任务发送的结果。'}</p></div>
        {state.unread > 0 && <Button icon={CheckCheck} variant="quiet" busy={reading} onClick={markAll}>全部已读</Button>}
      </div>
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
          <EmptyState icon={Bell} title="暂无任务通知" description="可在「设置」中配置推送渠道。" compact />
        )}
    </section>
  );
}

// 地图服务：地址自动解析坐标。配高德 key 用高德（国内地址准），
// 没配用 OpenStreetMap 免 key 兜底（门牌精度有限）。key 只存个人端加密。
export function GeocodeSettingsPage({ flash }) {
  const [settings, setSettings] = useState(null);
  const [key, setKey] = useState('');
  const [testAddress, setTestAddress] = useState('');
  const [testResult, setTestResult] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('settings/geocode').then(setSettings).catch((error) => flash(error.message, true));
  }, []);
  async function save(body) {
    setBusy(true);
    try {
      setSettings(await api('settings/geocode', { method: 'PUT', body }));
      setKey('');
      flash('地图服务设置已保存。');
    } catch (error) { flash(error.message, true); } finally { setBusy(false); }
  }
  async function test() {
    setBusy(true);
    try {
      const result = await api('geocode', { method: 'POST', body: { addressText: testAddress } });
      setTestResult('解析成功：' + (result.formattedAddress || testAddress)
        + '（' + result.lat + ', ' + result.lng + '，来源 '
        + (result.provider === 'amap' ? '高德' : 'OpenStreetMap')
        + (result.precision ? '，精度 ' + result.precision : '') + '）');
    } catch (error) { setTestResult(error.message); } finally { setBusy(false); }
  }
  return (
    <>
      <PageHeader title="地图服务" description="填地址自动解析经纬度，下单和配送判定不用手填坐标。" />
      <section className="panel">
        <p className="muted">
          当前：{settings ? settings.providerLabel : '加载中…'}。
          高德地图个人开发者可免费申请 WebService key，国内小区/门牌地址解析更准；
          没配 key 时用 OpenStreetMap 免 key 兜底。地址只发给所选地图服务解析，不进共享池。
        </p>
        <div className="shop-form-stack">
          <label className="field"><span>高德 WebService key</span>
            <input type="password" value={key} placeholder={settings?.hasAmapKey ? '已保存（留空不改）' : '粘贴高德 key'}
              onChange={(e) => setKey(e.target.value)} /></label>
          <div className="shop-form-actions">
            <Button busy={busy} disabled={!key.trim()} onClick={() => void save({ amapKey: key })}>保存 key</Button>
            {settings?.hasAmapKey && (
              <Button variant="quiet" busy={busy} onClick={() => void save({ clear: true })}>清除 key，改用免 key 兜底</Button>
            )}
          </div>
          <label className="field"><span>试解析一条地址</span>
            <input value={testAddress} placeholder="例如 杭州市西湖区文三路 100 号"
              onChange={(e) => setTestAddress(e.target.value)} /></label>
          <div className="shop-form-actions">
            <Button variant="secondary" busy={busy} disabled={!testAddress.trim()} onClick={() => void test()}>解析</Button>
            {testResult && <span className="muted">{testResult}</span>}
          </div>
        </div>
      </section>
    </>
  );
}
