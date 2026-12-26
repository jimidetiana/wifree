import { useState } from 'react';
import { ArrowLeftRight, CarFront, Route, Save, Search } from 'lucide-react';
import { api, Button, Field, Notice, spacetimeForm, spacetimeFromForm, useAction } from '../core/index.js';

export const yuan = (cents) => '¥' + (cents / 100).toFixed(2);
const format = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const timeRange = (trip) => format.formatRange(trip.startsAt, trip.endsAt);

export function RideForm({ rules, driver = false, request = false, trip, onSave, onCancel, searching, connected }) {
  const [form, setForm] = useState(() => {
    const times = spacetimeForm({ ...trip, timezone: rules.timezone });
    return {
      origin: trip?.origin.regionCode ?? '', destination: trip?.destination.regionCode ?? '',
      originAddress: trip?.exactOrigin?.addressText ?? '', destinationAddress: trip?.exactDestination?.addressText ?? '',
      originPoint: trip?.exactOrigin?.lat != null ? trip.exactOrigin : null,
      destinationPoint: trip?.exactDestination?.lat != null ? trip.exactDestination : null,
      startsAt: times.startsAt, endsAt: times.endsAt, seatCount: trip?.seatCount ?? 1,
      distance: trip ? trip.distanceMeters / 1000 : '', rate: trip ? trip.centsPerKm / 100 : '',
    };
  });
  const { perform, busy, feedback } = useAction();
  const bind = (name) => ({ value: form[name], onChange: (e) => setForm({ ...form, [name]: e.target.value }) });
  const distanceMeters = Math.round(Number(form.distance) * 1000);
  const centsPerKm = Math.round(Number(form.rate) * 100);
  const limit = Math.floor(rules.taxiCentsPerKm * rules.shareBps / 10000);
  const total = Math.floor(distanceMeters * centsPerKm / 1000);
  const districtCenters = { 330102: [30.242, 120.169], 330105: [30.320, 120.142], 330106: [30.259, 120.130],
    330108: [30.208, 120.212], 330109: [30.183, 120.264], 330110: [30.418, 120.298], 330111: [30.049, 119.963],
    330112: [30.234, 119.724], 330113: [30.418, 120.298], 330114: [30.314, 120.520], 330122: [29.797, 119.689],
    330127: [29.604, 119.043], 330182: [29.472, 119.279] };
  function nearestCode(lat, lng) {
    return Object.entries(districtCenters).sort((a, b) =>
      ((a[1][0] - lat) ** 2 + (a[1][1] - lng) ** 2) - ((b[1][0] - lat) ** 2 + (b[1][1] - lng) ** 2))[0][0];
  }
  function endpoint(name, label) {
    const addressName = name + 'Address';
    const pointName = name + 'Point';
    async function parseAddress() {
      const text = form[addressName].trim();
      if (!text) return;
      try {
        const result = await api('geocode', { method: 'POST', body: { addressText: '杭州市' + text } });
        setForm({ ...form, [name]: nearestCode(result.lat, result.lng),
          [pointName]: { lat: result.lat, lng: result.lng, crs: result.crs } });
      } catch { /* 解析失败保留手选区县 */ }
    }
    function useCurrent() {
      navigator.geolocation?.getCurrentPosition(({ coords }) => {
        setForm({ ...form, [name]: nearestCode(coords.latitude, coords.longitude),
          [pointName]: { lat: coords.latitude, lng: coords.longitude, crs: 'wgs84' },
          [addressName]: form[addressName] || '当前位置' });
      }, () => {}, { timeout: 10000 });
    }
    return <div className="rides-endpoint">
      <Field label={label + '（具体地址）'} hint="池中只显示区县，精确地址选定后交换">
        <input placeholder="搜索地点/输入具体地址，如西湖文化广场" value={form[addressName]}
          onChange={(e) => setForm({ ...form, [addressName]: e.target.value })} onBlur={parseAddress} />
      </Field>
      <div className="rides-actions">
        {name === 'origin' && <Button type="button" variant="secondary" onClick={useCurrent}>用当前位置</Button>}
        <Button type="button" variant="secondary" onClick={parseAddress}>解析地址</Button>
      </div>
      <Field label={label + '区县'}><select required={driver || request} {...bind(name)}>
        <option value="">{driver || request ? '选择区域' : '杭州全市'}</option>
        {rules.areas.map(({ regionCode, label: areaLabel }) => <option key={regionCode} value={regionCode}>{areaLabel}</option>)}
      </select></Field>
    </div>;
  }
  function endpointPayload(name) {
    const point = form[name + 'Point'];
    return { regionCode: form[name], addressText: form[name + 'Address'].trim(),
      ...(point ? { lat: point.lat, lng: point.lng, crs: point.crs } : {}) };
  }
  function submit(event) {
    event.preventDefault();
    void perform('submit', async () => {
      const { origin, destination, seatCount } = form;
      const { startsAt, endsAt } = spacetimeFromForm({ ...form, timezone: rules.timezone });
      await onSave(driver ? {
        role: 'driver', origin: endpointPayload('origin'), destination: endpointPayload('destination'), startsAt, endsAt,
        seatCount: Number(seatCount), distanceMeters, centsPerKm,
      } : request ? {
        role: 'passenger', origin: endpointPayload('origin'), destination: endpointPayload('destination'), startsAt, endsAt,
        seatCount: Number(seatCount),
      } : { origin, destination, from: startsAt, to: endsAt, seatCount: Number(seatCount) });
    });
  }
  return (
    <form className="panel rides-card rides-form" onSubmit={submit}>
      <h2>{driver ? <CarFront size={20} /> : <Route size={20} />}{driver ? (trip ? '编辑行程' : '我是司机 · 发布行程') : request ? (trip ? '编辑需求' : '我是乘客 · 发布需求') : '我是乘客 · 找车'}</h2>
      <p>{driver ? '填写本人原定行程。池中只展示模糊区域，精确地址只存个人端、选定后交换，池中只展示区县。' : request ? '发布后司机可搜索到你的需求并邀请接单。池中只展示模糊区域，精确上下车点选定后交换。' : '选择出发和到达区域，也可以直接查找全市的顺路车辆。'}</p>
      <div className="rides-route">
        {endpoint('origin', '出发地')}
        <button className="rides-swap" type="button" aria-label="交换起终点" onClick={() => setForm({ ...form, origin: form.destination, destination: form.origin })}><ArrowLeftRight size={16} /></button>
        {endpoint('destination', '目的地')}
      </div>
      <div className="rides-fields">
        <Field label="最早出发（北京时间）"><input type="datetime-local" required={driver || request} {...bind('startsAt')} /></Field>
        <Field label="最晚出发（北京时间）"><input type="datetime-local" required={driver || request} {...bind('endsAt')} /></Field>
        <Field label={driver ? '空余座位' : '同行人数'}><select {...bind('seatCount')}>
          {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n} {driver ? '座' : '人'}</option>)}
        </select></Field>
        {driver && <>
          <Field label="合乘里程（公里）"><input required type="number" inputMode="decimal" min="0.001" max="10000" step="0.001" placeholder="例如 12.5" {...bind('distance')} /></Field>
          <Field label="整组分摊价（元/公里）" hint={'最高 ' + yuan(limit) + '，免费同行填 0'}><input required type="number" inputMode="decimal" step="0.01" min="0" max={limit / 100} placeholder="例如 0.80" {...bind('rate')} /></Field>
          <div className="rides-total" aria-live="polite">整组一口价<strong>{distanceMeters && form.rate !== '' ? yuan(total) : '待计算'}</strong></div>
        </>}
      </div>
      {!driver && !request && !connected && <p>请先<a href="#pool">连接共享池</a>，再搜索顺风车。</p>}
      <Notice {...feedback} />
      <div className="rides-actions">
        <Button type="submit" icon={driver || request ? Save : Search} disabled={!driver && !request && !connected} busy={busy || searching}>
          {driver || request ? '保存草稿' : '查找顺风车'}
        </Button>
        {onCancel && <Button variant="quiet" onClick={onCancel}>取消编辑</Button>}
      </div>
    </form>
  );
}
