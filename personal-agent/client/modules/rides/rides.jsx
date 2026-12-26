import { useEffect, useState } from 'react';
import { ArrowRight, CarFront, ChevronRight, ClipboardList, Clock3, MapPin, Search, ShieldCheck, Users } from 'lucide-react';
import { api, Badge, Button, Mark, Notice, PageHeader, Switch, useAction } from '../core/index.js';
import { PersonalSubmenu } from '../personal/index.js';
import { RideForm, timeRange, yuan } from './form.jsx';
import { MyTrips } from './trips.jsx';
import './rides.css';

export const ridesTabs = [
  { id: 'search', label: '找车', icon: Search },
  { id: 'request', label: '发布需求', icon: ClipboardList },
  { id: 'my-requests', label: '我的需求', icon: ClipboardList },
  { id: 'driver', label: '发布行程', icon: CarFront },
  { id: 'requests', label: '接单', icon: Search },
  { id: 'trips', label: '我的行程', icon: ClipboardList },
];
const passengerTabs = ridesTabs.slice(0, 3);
const driverTabs = ridesTabs.slice(3);
const roleKey = 'wifree.rides.role';
function savedRole(tab) {
  if (driverTabs.some(({ id }) => id === tab)) return 'driver';
  if (passengerTabs.some(({ id }) => id === tab)) return 'passenger';
  try { return localStorage.getItem(roleKey) === 'driver' ? 'driver' : 'passenger'; } catch { return 'passenger'; }
}

export function RidesSettings({ enabled, refresh, navigate, role = 'passenger', onRole }) {
  const { perform, busy, feedback, setFeedback } = useAction();
  function change(next) {
    if (!next && !window.confirm('关闭后将撤回未选定的行程，保留历史记录。已选定的行程需重新开启后处理。确认关闭？')) return;
    void perform('settings', async () => {
      const result = await api('rides/settings', { method: 'PUT', body: { enabled: next } });
      await refresh();
      if (result.pending) setFeedback({ message: result.pending + ' 条发布未能核对，请连接原池后重试撤回。' });
      else if (result.selected) setFeedback({ message: '有 ' + result.selected + ' 条已选定行程，请重新开启后处理。' });
    });
  }
  return (
    <section className="panel rides-card rides-settings">
      <div className="rides-row">
        <h2><Mark icon={CarFront} /> 出行服务</h2>
        <Switch label="开启出行服务" checked={enabled} disabled={Boolean(busy)} onChange={change} />
      </div>
      <p>开启后可在「出行」查找杭州顺风车、分享顺路空座。关闭后隐藏入口并撤回未选定的行程，保留本地记录。</p>
      <div className="rides-role-switch" role="tablist" aria-label="出行角色">
        <button type="button" role="tab" aria-selected={role === 'passenger'} className={role === 'passenger' ? 'active' : ''} onClick={() => onRole?.('passenger')}>我是乘客</button>
        <button type="button" role="tab" aria-selected={role === 'driver'} className={role === 'driver' ? 'active' : ''} onClick={() => onRole?.('driver')}>我是司机</button>
      </div>
      <p>{role === 'driver' ? '当前司机模式：出行页发布行程、接单。' : '当前乘客模式：出行页找车、发布需求。'}入口选过后不再弹出，可在这里随时切换。</p>
      <Notice {...feedback} />
      <div className="rides-actions">
        {enabled && <Button icon={ArrowRight} onClick={() => navigate('rides')}>进入出行</Button>}
        {!enabled && feedback && <Button variant="secondary" disabled={Boolean(busy)} onClick={() => change(false)}>重试撤回</Button>}
      </div>
    </section>
  );
}

function RulePanel({ rules, role }) {
  const rate = Math.floor(rules.taxiCentsPerKm * rules.shareBps / 10000);
  return (
    <aside className="rides-stack">
      <section className="panel rides-card rides-rules">
        <h2><ShieldCheck size={19} /> 杭州合乘规则</h2>
        <div className="rides-limits">
          <div><strong>{rules.maxTripsPerDay}</strong> 次 / 日<p>每日合乘上限</p></div>
          <div><strong>{yuan(rate)}</strong> / 公里<p>整组分摊上限</p></div>
        </div>
        <p>仅按里程计费，不计时。每公里最多分摊巡游出租车运价的 {rules.shareBps / 100}%。当前基准为 {yuan(rules.taxiCentsPerKm)}/公里。</p>
        <p>{rules.configuredFare ? '使用工作站配置的基准，请核对行程所在区域的适用运价。' : '默认参考杭州市区运价。临安、桐庐、淳安和建德未配置当地运价时只开放免费同行。'}</p>
        <p>按杭州最早出发日计数。发布占用一次，取消释放，完成仍计次。其他平台的次数请自行合并核对。</p>
        <small>{rules.version} · {rules.effectiveFrom} 起生效</small>
      </section>
      <section className="panel rides-card">
        <h2><CarFront size={19} /> 专业打车 · {role === 'driver' ? '司机端' : '乘客端'}</h2>
        <p>{role === 'driver' ? '需网约车驾驶员证与车辆运输证，资质审核暂未开放。' : '需营运资质平台运营，暂未开放叫车。'}</p>
      </section>
    </aside>
  );
}

function PassengerSearch({ rules, connected, flash }) {
  const { perform, busy, feedback } = useAction();
  const [page, setPage] = useState(null);
  const [invited, setInvited] = useState([]);
  function search(filters) {
    return perform('search', async () => {
      setPage(null);
      const result = await api('rides/search', { method: 'POST', body: filters });
      setPage({ ...result, filters });
    });
  }
  function invite(ride) {
    void perform(ride.publicationId, async () => {
      await api('rides/invites', { method: 'POST', body: {
        ...page.filters, poolId: page.poolId, publicationId: ride.publicationId, amountCents: ride.amountCents,
      } });
      setInvited((previous) => [...previous, ride.publicationId]);
      flash('已发送邀请，可在池子的「定向联系」查看进度。');
    });
  }
  return (
    <div className="rides-stack">
      <RideForm rules={rules} connected={connected} onSave={search} searching={busy === 'search'} />
      <Notice {...feedback} />
      {page && <section className="rides-stack" aria-live="polite">
        <h2>搜索结果 · {page.items.length} 条</h2>
        {page.items.length === 0 && <p className="panel rides-card">本页没有匹配的座位，试试其他区域或时间。</p>}
        {page.items.length > 0 && <p>邀请会附带联系卡，司机选定后可看到你的邮箱或智能体地址。请先在<a href="#personal/profile">个人信息</a>填写邮箱。</p>}
        {page.items.map((ride) => {
          const sent = invited.includes(ride.publicationId);
          return <article className="panel rides-card" key={ride.publicationId}>
            <div className="rides-row"><h2>{ride.origin} <ArrowRight size={16} /> {ride.destination}</h2><Badge label="顺风车" tone="green" /></div>
            <p><Clock3 size={15} /> {timeRange(ride)}</p>
            <p><Users size={15} /> 可乘 {ride.seatCount} 人 · 仅一组 · 本次 {page.filters.seatCount} 人同行</p>
            <div className="rides-row">
              <strong className="rides-price">{yuan(ride.amountCents)} / 组</strong>
              <Button busy={busy === ride.publicationId} disabled={sent || Boolean(busy)} onClick={() => invite(ride)}>{sent ? '已邀请' : '按一口价邀请'}</Button>
            </div>
          </article>;
        })}
        {page.nextCursor && <Button variant="secondary" onClick={() => search({ ...page.filters, cursor: page.nextCursor })}>下一页</Button>}
      </section>}
    </div>
  );
}

function DriverRequests({ rules, connected, flash }) {
  const { perform, busy, feedback } = useAction();
  const [page, setPage] = useState(null);
  const [invited, setInvited] = useState([]);
  function search(filters) {
    return perform('search', async () => {
      setPage(null);
      const result = await api('rides/requests/search', { method: 'POST', body: { ...filters, seatCount: 6 } });
      setPage({ ...result, filters });
    });
  }
  function invite(request) {
    void perform(request.publicationId, async () => {
      await api('rides/requests/invites', { method: 'POST', body: {
        ...page.filters, seatCount: 6, poolId: page.poolId, publicationId: request.publicationId,
      } });
      setInvited((previous) => [...previous, request.publicationId]);
      flash('已发送接单邀请，乘客选定后可在池子的「定向联系」查看进度。');
    });
  }
  return (
    <div className="rides-stack">
      <RideForm rules={rules} connected={connected} onSave={search} searching={busy === 'search'} />
      <Notice {...feedback} />
      {page && <section className="rides-stack" aria-live="polite">
        <h2>乘客需求 · {page.items.length} 条</h2>
        {page.items.length === 0 && <p className="panel rides-card">本页没有匹配的乘客需求，试试其他区域或时间。</p>}
        {page.items.map((request) => {
          const sent = invited.includes(request.publicationId);
          return <article className="panel rides-card" key={request.publicationId}>
            <div className="rides-row"><h2>{request.origin} <ArrowRight size={16} /> {request.destination}</h2><Badge label="乘客需求" tone="green" /></div>
            <p><Clock3 size={15} /> {timeRange(request)}</p>
            <p><Users size={15} /> {request.seatCount} 人同行 · 整组一口价，选定后交换精确上下车点</p>
            <div className="rides-actions">
              <Button busy={busy === request.publicationId} disabled={sent || Boolean(busy)} onClick={() => invite(request)}>{sent ? '已邀请接单' : '邀请接单'}</Button>
            </div>
          </article>;
        })}
        {page.nextCursor && <Button variant="secondary" onClick={() => search({ ...page.filters, cursor: page.nextCursor })}>下一页</Button>}
      </section>}
    </div>
  );
}

export function RidesPage({ tab, pool, connected, inbox, navigate, flash }) {
  const [rules, setRules] = useState(null);
  const [error, setError] = useState('');
  const [role, setRole] = useState(() => savedRole(tab));
  useEffect(() => { setRole(savedRole(tab)); }, [tab]);
  function switchRole(next) {
    setRole(next);
    try { localStorage.setItem(roleKey, next); localStorage.setItem('wifree.entry.roleChosen', '1'); } catch { /* 隐私模式 */ }
    navigate(next === 'driver' ? 'rides/driver' : 'rides/search');
  }
  useEffect(() => {
    const controller = new AbortController();
    api('rides/rules', { signal: controller.signal }).then(setRules).catch((err) => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, []);
  async function create(body) {
    await api('rides/trips', { method: 'POST', body });
    flash(body.role === 'passenger' ? '已保存到我的需求。预览池中摘要后即可发布。' : '已保存到我的行程。预览池中摘要后即可发布。');
    navigate(body.role === 'passenger' ? 'rides/my-requests' : 'rides/trips');
  }
  return (
    <div className="rides-page">
      <div className="rides-role-switch" role="tablist" aria-label="出行角色">
        <button type="button" role="tab" aria-selected={role === 'passenger'} className={role === 'passenger' ? 'active' : ''} onClick={() => switchRole('passenger')}>我是乘客</button>
        <button type="button" role="tab" aria-selected={role === 'driver'} className={role === 'driver' ? 'active' : ''} onClick={() => switchRole('driver')}>我是司机</button>
      </div>
      <PersonalSubmenu section="rides" active={tab} tabs={role === 'driver' ? driverTabs : passengerTabs} label="出行分类" />
      <PageHeader title={role === 'driver' ? '杭州顺风车 · 司机' : '杭州顺风车 · 乘客'} description={role === 'driver' ? '发布顺路行程，或接乘客需求。整组一口价。' : '找顺路车，或发布需求等司机接单。整组一口价。'}>
        <a className="rides-pool" href="#pool"><MapPin size={16} />{pool?.name || (connected ? '当前共享池' : '连接共享池')}<ChevronRight size={15} /></a>
      </PageHeader>
      <Notice message={error} />
      {rules && <div className="rides-layout">
        {tab === 'search' && <PassengerSearch key={pool?.id} {...{ rules, connected, flash }} />}
        {tab === 'request' && <RideForm rules={rules} request onSave={create} />}
        {tab === 'my-requests' && <MyTrips role="passenger" {...{ rules, connected, inbox, pool, flash }} />}
        {tab === 'driver' && <RideForm rules={rules} driver onSave={create} />}
        {tab === 'requests' && <DriverRequests key={pool?.id} {...{ rules, connected, flash }} />}
        {tab === 'trips' && <MyTrips role="driver" {...{ rules, connected, inbox, pool, flash }} />}
        <RulePanel rules={rules} role={role} />
      </div>}
    </div>
  );
}
