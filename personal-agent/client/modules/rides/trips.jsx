import { useEffect, useState } from 'react';
import { ArrowRight, Check, Clock3, Eye, KeyRound, Pencil, Plus, Send, Users } from 'lucide-react';
import { api, Badge, Button, Field, Notice, useAction } from '../core/index.js';
import { RideForm, timeRange, yuan } from './form.jsx';

const labels = { draft: '草稿', publishing: '待核对', published: '已发布', cancelled: '已取消', completed: '已完成' };

function LocationRoom({ path }) {
  const [room, setRoom] = useState(null);
  const [code, setCode] = useState('');
  const { perform, busy, feedback } = useAction();
  useEffect(() => {
    void perform('read', async () => setRoom((await api(path)).locationRoom));
  }, [path]);
  function bind(body) {
    void perform('bind', async () => {
      const result = await api(path + '/location-room', { method: 'POST', body });
      setRoom(result.locationRoom);
      setCode('');
    });
  }
  return (
    <form className="rides-inset" onSubmit={(event) => { event.preventDefault(); bind({ locationRoomId: code }); }}>
      <h3><KeyRound size={16} /> 4188 定位房间</h3>
      <p>仅保存加入码，不会建房或开启定位。请在 4188 App 建房后绑定实际加入码。</p>
      {room && <strong>{room.source === 'local' ? '本地预留码' : '已绑定加入码'}　{room.code}</strong>}
      <Field label="App 加入码"><input required maxLength={6} pattern="[0-9]{6}" inputMode="numeric" placeholder="6 位数字" value={code} onChange={(e) => setCode(e.target.value)} /></Field>
      <Notice {...feedback} />
      <div className="rides-actions">
        <Button type="submit" variant="secondary" disabled={Boolean(busy)}>绑定加入码</Button>
        {!room && <Button variant="quiet" disabled={Boolean(busy)} onClick={() => bind({})}>生成预留码</Button>}
      </div>
    </form>
  );
}

function TripCard({ trip, rules, reload, flash, connected, inbox, pool, role = 'driver' }) {
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState(null);
  const { busy, perform, feedback } = useAction();
  const path = 'rides/trips/' + trip.id;
  const active = trip.status === 'published';
  const draft = trip.status === 'draft';
  const current = trip.poolId === (pool?.id ?? 'default');
  const invites = current ? inbox.contacts.filter((entry) => entry.direction === 'received'
    && entry.publicationId === trip.publicationId && entry.status !== 'expired') : [];
  const selected = invites.find((entry) => entry.status === 'selected');
  async function save(body) {
    await api(path, { method: 'PUT', body });
    setEditing(false);
    setPreview(null);
    await reload();
  }
  function mutate(method, body, label) {
    if (label && !window.confirm('确认' + label + '这条行程？')) return;
    void perform(method, async () => {
      try {
        await api(path + (method === 'POST' ? '/publish' : ''), { method, body });
        flash('行程已' + (label || '发布'));
      } finally {
        setPreview(null);
        await reload();
      }
    });
  }
  function accept(invite) {
    void perform('accept', async () => {
      const result = await api('exchange/contacts/' + invite.id + '/accept', { method: 'POST', body: {} });
      inbox.update(result);
      inbox.markRead(result, 0);
    });
  }
  if (editing) return <RideForm driver={role === 'driver'} request={role === 'passenger'} {...{ rules, trip }} onSave={save} onCancel={() => setEditing(false)} />;
  return (
    <article className="panel rides-card">
      <div className="rides-row">
        <h2>{trip.origin.label} <ArrowRight size={16} /> {trip.destination.label}</h2>
        <Badge label={labels[trip.status]} tone={active ? 'green' : 'neutral'} />
      </div>
      <p><Clock3 size={15} /> {timeRange(trip)}</p>
      <p><Users size={15} /> {role === 'passenger' ? trip.seatCount + ' 人同行' : trip.seatCount + ' 座 · ' + (trip.distanceMeters / 1000) + ' 公里 · ' + yuan(trip.centsPerKm) + '/公里'}</p>
      <div className="rides-row">
        <strong className="rides-price">{role === 'passenger' ? '等待司机接单' : yuan(trip.amountCents) + ' / 组'}</strong>
        {trip.rules && <small>杭州 {trip.ruleVersion} · 分摊上限 {yuan(trip.maxAmountCents)}</small>}
      </div>
      {draft && preview && <div className="rides-inset">
        <h3>池中将看到的内容</h3>
        <strong>{preview.summary.title}{preview.summary.price ? ' · ' + yuan(preview.summary.price.amountCents) + '/组' : ''}</strong>
        <p>{timeRange(preview.summary.timeWindow)} · {preview.summary.summary}</p>
        <p>地点按 1 公里网格模糊。{preview.daily ? '当天已占用 ' + preview.daily.count + '/' + preview.rules.maxTripsPerDay + ' 次，分摊上限 ' + yuan(preview.maxAmountCents) + '。发布后不可改价。' : '精确上下车点选定后交换。'}</p>
        {!connected && <p>请先<a href="#pool">连接共享池</a>。</p>}
        <div className="rides-actions"><Button icon={Send} disabled={!connected || Boolean(busy)} onClick={() => mutate('POST', preview.confirmation)}>确认发布</Button></div>
      </div>}
      {active && !trip.poolActive && <p>池中摘要已关闭，请核对行程后完成或取消。</p>}
      {active && trip.poolActive && <>
        {!current && <p>请切回<a href="#pool">原发布池</a>查看邀请。</p>}
        {current && !invites.length && <p>{role === 'passenger' ? '等待司机接单邀请，选定后可绑定定位房间。' : '等待乘客邀请，选定后可绑定定位房间。'}</p>}
        {!selected && invites.map((invite) => <div key={invite.id} className="rides-row">
          {invite.requester.name}
          <Button variant="secondary" icon={Check} disabled={Boolean(busy)} onClick={() => accept(invite)}>{role === 'passenger' ? '选定司机' : '选定乘客'}</Button>
        </div>)}
        {selected && <>
          <p>已选定 {selected.requester.name} · {selected.card?.contacts?.map((c) => c.value).join('、')}</p>
          <LocationRoom path={path} />
        </>}
      </>}
      <Notice {...feedback} />
      <div className="rides-actions">
        {draft && <>
          {!preview && <Button icon={Eye} disabled={Boolean(busy)} onClick={() => perform('preview', async () => setPreview(await api(path + '/preview')))}>预览发布</Button>}
          <Button variant="secondary" icon={Pencil} disabled={Boolean(busy)} onClick={() => setEditing(true)}>编辑</Button>
        </>}
        {trip.status === 'publishing' && <Button disabled={Boolean(busy)} onClick={() => mutate('POST', {})}>核对并重试发布</Button>}
        {active && <Button variant="secondary" disabled={Boolean(busy)} onClick={() => mutate('PATCH', { status: 'completed' }, '完成')}>完成行程</Button>}
        {(active || trip.status === 'publishing') && <Button variant="quiet" disabled={Boolean(busy)} onClick={() => mutate('PATCH', { status: 'cancelled' }, '取消')}>取消行程</Button>}
        {(draft || trip.status === 'cancelled') && <Button variant="quiet" disabled={Boolean(busy)} onClick={() => mutate('DELETE', undefined, '删除')}>删除</Button>}
      </div>
    </article>
  );
}

export function MyTrips(props) {
  const role = props.role ?? 'driver';
  const [trips, setTrips] = useState(null);
  const { busy, perform, feedback } = useAction();
  async function reload() { setTrips(await api('rides/trips/role/' + role)); }
  useEffect(() => { void perform('load', reload); }, []);
  return (
    <section className="rides-stack">
      <div className="rides-row"><h2>{role === 'passenger' ? '我的需求' : '我的行程'}</h2><a className="rides-link" href={role === 'passenger' ? '#rides/request' : '#rides/driver'}><Plus size={16} /> {role === 'passenger' ? '发布需求' : '新建行程'}</a></div>
      <Notice {...feedback} />
      {busy && <p>正在读取行程…</p>}
      {trips?.length === 0 && <p className="panel rides-card">{role === 'passenger' ? '暂无需求。发布需求后，可以在这里预览摘要并发布，等待司机接单。' : '暂无行程。新建行程后，可以在这里预览摘要并发布。'}</p>}
      {trips?.map((trip) => <TripCard key={trip.id} trip={trip} reload={reload} {...props} />)}
    </section>
  );
}
