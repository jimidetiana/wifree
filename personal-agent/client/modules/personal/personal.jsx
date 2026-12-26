import { useEffect, useRef, useState } from 'react';
import {
  Award, Brain, ChevronRight, Circle, CircleCheck, ClipboardList, CodeXml, Eye, Globe, HandHelping, MapPin, Package, Pencil, Plus,
  RefreshCw, Search, Send, Settings2, Store, Trash2, UserRound,
} from 'lucide-react';
import { defaultPublicationTtlHours, formatCents, personalLimits, personalModules, personalPublications, publicationMessage } from '@wifree/shared/personal.js';
import { formatSpacetimeWindow, spacetimeLocationLabel, spacetimeModes } from '@wifree/shared/spacetime.js';
import { api, save } from '../core/index.js';
import { DeleteEditor, EditorFooter, useAction } from '../core/index.js';
import { spacetimeForm, spacetimeFromForm } from '../core/index.js';
import { ShowcasePanel } from './showcase.jsx';
import { ShopManagePanel, ShopStorefront } from '../shop/index.js';
import { DevPagePanel } from '../dev/index.js';
import { PublicPagePanel } from '../public-page/index.js';
import { Badge, Button, EmptyState, Field, Mark, Modal, Notice, PageHeader } from '../core/index.js';

const views = {
  needs: { icon: ClipboardList, tone: 'green', label: '需求', example: '例如 更换家里的路由器' },
  skills: { icon: Award, tone: 'lavender', label: '特长', example: '例如 咖啡拉花' },
  products: { icon: Package, tone: 'peach', label: '商品', example: '例如 手工帆布包' },
  services: { icon: HandHelping, tone: 'blue', label: '服务', example: '例如 家庭网络上门调试' },
};

const personalLinks = Object.entries(views).map(([id, { icon, tone }]) => ({ id, icon, tone, label: personalModules[id].label }));

// 「我的」子菜单：每个板块独立一页，不堆叠。商品/店铺/店铺管理已移到最外层「店铺」菜单下。
export const personalTabs = [
  { id: 'profile', label: '个人信息', kinds: [], icon: UserRound, description: '姓名、联系方式与常用地址，只存个人端，助手可读。' },
  { id: 'memory', label: '记忆', kinds: [], icon: Brain, description: '助手对你的长期记忆：偏好、决定、关系、待办、禁忌。对你完全透明，可改可删。' },
  { id: 'needs', label: '需求', kinds: ['needs'], icon: ClipboardList, description: '我需要的帮助，发布后到池子里匹配。' },
  { id: 'abilities', label: '能力', kinds: ['skills', 'services'], icon: HandHelping, description: '我的特长与能提供的服务。' },
  { id: 'showcase', label: '展示页', kinds: [], icon: Eye, description: '生成我的对外展示页。' },
  { id: 'public', label: '对外主页', kinds: [], icon: Globe, description: '公开主页、可见性开关与访客对话；公开层只出脱敏摘要。' },
  { id: 'dev', label: '开发', kinds: [], icon: CodeXml, description: '一句话生成页面，沙箱预览。' },
];

// 最外层「店铺」菜单的子菜单：优先展示顾客店铺页，商品放最下方。
// 点最外层「店铺」（#shop）时 App 取第一项，因此默认进入店铺页。
export const shopTabs = [
  { id: 'storefront', label: '店铺', title: '店铺', kinds: [], icon: Store, description: '顾客看到的店铺页：店招、商品与联系入口。' },
  { id: 'manage', label: '店铺管理', title: '店铺管理', kinds: [], icon: Settings2, description: '开关店、上架、配送范围与发布。' },
  { id: 'products', label: '商品', title: '店铺 · 商品', kinds: ['products'], icon: Package, description: '我要出售的商品。' },
];

// 窄屏页内子菜单（桌面用侧栏子菜单，CSS 控制显隐）。
export function PersonalSubmenu({ active, section = 'personal', tabs = personalTabs, label = '我的子菜单' }) {
  return (
    <nav className="personal-submenu" aria-label={label}>
      {tabs.map(({ id, label: tabLabel, icon: Icon }) => (
        <a key={id} href={'#' + section + '/' + id} className={id === active ? 'active' : ''}
          aria-current={id === active ? 'page' : undefined}><Icon size={15} />{tabLabel}</a>
      ))}
    </nav>
  );
}

const currency = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });

function parseAmount(value) {
  if (!value) return null;
  const [whole, decimal = ''] = value.split('.');
  return Number((whole || '0') + decimal.padEnd(2, '0'));
}

const moneyField = {
  input: { type: 'text', inputMode: 'decimal', pattern: '[0-9]+([.][0-9]{0,2})?|[.][0-9]{1,2}', maxLength: 17, placeholder: '例如 199.00' },
  fromValue: formatCents,
  parse: parseAmount,
};

const detailFields = {
  budgetCents: { ...moneyField, label: '预算', inputLabel: '预算（元，可选）' },
  priceCents: { ...moneyField, label: '价格', inputLabel: '价格（元，可选）' },
  stock: {
    inputLabel: '库存（可选）',
    input: { type: 'number', min: 0, step: 1, max: Number.MAX_SAFE_INTEGER, placeholder: '例如 10' },
    parse: (value) => value === '' ? null : Number(value),
  },
  deadline: { inputLabel: '截止日期（可选）', input: { type: 'date', min: '0001-01-01', max: '9999-12-31' } },
  unit: { inputLabel: '计价单位（可选）', input: { maxLength: personalLimits.unit, placeholder: '例如 次、小时' } },
};

export function PersonalShortcuts({ counts = {} }) {
  return (
    <div className="personal-shortcut-grid">
      {personalLinks.map(({ id, label, icon, tone }) => (
        <a className="panel personal-shortcut" href={'#' + id} key={id}>
          <Mark icon={icon} tone={tone} size={19} className="mark-small" />
          <span className="personal-shortcut-copy"><strong>{label}</strong><small>{counts[id] ?? 0} 条记录</small></span>
          <ChevronRight size={16} className="row-chevron" aria-hidden="true" />
        </a>
      ))}
    </div>
  );
}

function publishItem(kind, id, hours, item) {
  return api('publications', {
    method: 'POST', body: { kind, id, item, ttlSeconds: Number(hours) * 3600 },
  });
}

function RetentionField({ hours, setHours }) {
  return (
    <Field label="后台保留时间（小时）">
      <input required type="number" min="1" step="1" value={hours} onChange={(event) => setHours(event.target.value)} />
    </Field>
  );
}

const basicSpacetimeFields = {
  startsAt: { label: '开始时间', type: 'datetime-local', step: 'any' },
  endsAt: { label: '结束时间', type: 'datetime-local', step: 'any' },
  label: { label: '地点名称', maxLength: 80, placeholder: '例如 西湖区文三路一带' },
  mode: { label: '方式' },
};

const advancedSpacetimeFields = {
  timezone: { label: '时区（IANA）', maxLength: 80, placeholder: '例如 Asia/Shanghai' },
  flexibilityMinutes: { label: '灵活度（分钟）', type: 'number', min: 0, max: 10_080, step: 1, placeholder: '0' },
  latitude: { label: '纬度', type: 'number', min: -90, max: 90, step: 'any' },
  longitude: { label: '经度', type: 'number', min: -180, max: 180, step: 'any' },
  precisionMeters: { label: '披露精度（米）', type: 'number', min: 1, max: 50_000, step: 1, placeholder: '500' },
  regionCode: { label: '区域编码', inputMode: 'numeric', pattern: '[0-9]{2,12}', maxLength: 12, placeholder: '例如 330106' },
  radiusKm: { label: '可达半径（公里）', type: 'number', min: 0.1, max: 500, step: 'any', placeholder: '5' },
};

function SpacetimeFields({ fields, values, onChange }) {
  return (
    <div className="field-grid spacetime-grid">
      {Object.entries(fields).map(([key, { label, ...input }]) => (
        <Field label={label} key={key}>
          {key === 'mode' ? (
            <select value={values.mode} onChange={(event) => onChange(key, event.target.value)}>
              <option value="">请选择方式</option>
              {Object.entries(spacetimeModes).map(([mode, text]) => <option value={mode} key={mode}>{text}</option>)}
            </select>
          ) : <input {...input} value={values[key]} onChange={(event) => onChange(key, event.target.value)} />}
        </Field>
      ))}
    </div>
  );
}

export function PersonalEditor({ kind, item, publicationDraft, resource, onClose, onSaved }) {
  const module = personalModules[kind];
  const source = item ?? publicationDraft;
  const publication = publicationDraft && personalPublications[kind];
  const coreFields = module.fields.filter((key) => key !== 'deadline');
  const { busy, feedback, perform } = useAction();
  const [hours, setHours] = useState(String(defaultPublicationTtlHours));
  const [spacetime, setSpacetime] = useState(() => spacetimeForm(source?.details?.spacetime));
  const [draft, setDraft] = useState(() => ({
    title: source?.title ?? '',
    category: source?.category ?? '',
    description: source?.description ?? '',
    details: Object.fromEntries(module.fields.map((key) => {
      const value = source?.details?.[key];
      const fromValue = detailFields[key].fromValue;
      return [key, fromValue ? fromValue(value) : String(value ?? '')];
    })),
  }));
  const update = (key, value) => setDraft((previous) => ({ ...previous, [key]: value }));
  const updateSpacetime = (key, value) => setSpacetime((previous) => ({ ...previous, [key]: value }));
  const close = () => { if (!busy) onClose(); };

  function detailInput(key) {
    const { inputLabel, input } = detailFields[key];
    return (
      <Field label={inputLabel} key={key}>
        <input {...input} value={draft.details[key]} onChange={(event) => update('details', { ...draft.details, [key]: event.target.value })} />
      </Field>
    );
  }

  function submit(event) {
    event.preventDefault();
    if (busy) return;
    void perform('save', async () => {
      const details = Object.fromEntries(module.fields.map((key) => {
        const parse = detailFields[key].parse;
        return [key, parse ? parse(draft.details[key]) : draft.details[key]];
      }));
      const tag = spacetimeFromForm(spacetime, source?.details?.spacetime);
      if (tag) details.spacetime = tag;
      // 商品详情在店铺管理里维护，这里保存时原样带回，不丢弃。
      if (source?.details?.productInfo) details.productInfo = source.details.productInfo;
      const values = { ...draft, status: source?.status ?? Object.keys(module.statuses)[0], details };
      const saved = publication
        ? await publishItem(kind, publicationDraft.id, hours, values)
        : await save(resource, values, item?.id);
      onSaved(saved);
    });
  }

  return (
    <Modal title={publication ? module.singular + '草稿' : (item ? '编辑' : '添加') + module.singular}
      description={publication ? '确认后保存到本机并发布到任务后台。' : undefined} onClose={close}>
      <form onSubmit={submit}>
        <div className="dialog-body fields">
          <Field label={module.singular + '名称'}>
            <input required autoFocus maxLength={personalLimits.title} placeholder={views[kind].example} value={draft.title} onChange={(event) => update('title', event.target.value)} />
          </Field>
          <Field label="说明（可选）">
            <textarea rows={3} maxLength={personalLimits.description} value={draft.description} onChange={(event) => update('description', event.target.value)} />
          </Field>
          <Field label="分类（可选）">
            <input maxLength={personalLimits.category} value={draft.category} onChange={(event) => update('category', event.target.value)} />
          </Field>
          <SpacetimeFields fields={basicSpacetimeFields} values={spacetime} onChange={updateSpacetime} />
          <p className="field-hint">可先存草稿。发布前须补全时间和地点方式；现场与配送还须在「高级」中填写经纬度。</p>
          {coreFields.length > 0 && <div className="field-grid">{coreFields.map(detailInput)}</div>}
          <details className="form-disclosure" onInvalidCapture={(event) => { event.currentTarget.open = true; }}>
            <summary>高级</summary>
            <div className="fields">
              <p className="field-hint">地点名称与区域会公开，坐标对外至少按 500 米网格模糊。</p>
              <SpacetimeFields fields={advancedSpacetimeFields} values={spacetime} onChange={updateSpacetime} />
              {kind === 'needs' && detailInput('deadline')}
              {publication && <RetentionField hours={hours} setHours={setHours} />}
            </div>
          </details>
        </div>
        {feedback && <div className="personal-editor-feedback"><Notice {...feedback} /></div>}
        <EditorFooter onClose={close} busy={busy} icon={publication ? Send : undefined}
          label={publication ? publication.confirm : '保存' + module.singular} />
      </form>
    </Modal>
  );
}

function PublishPersonalDialog({ kind, item, onClose, onPublished }) {
  const { busy, feedback, perform } = useAction();
  const [hours, setHours] = useState(String(defaultPublicationTtlHours));
  const publication = personalPublications[kind];
  const close = () => { if (!busy) onClose(); };

  function submit(event) {
    event.preventDefault();
    if (!busy) void perform('save', async () => onPublished(await publishItem(kind, item.id, hours)));
  }

  return (
    <Modal title={kind === 'needs' ? '发布需求' : publication.action} description={item.title} onClose={close}>
      <form onSubmit={submit}>
        <div className="dialog-body fields">
          <RetentionField hours={hours} setHours={setHours} />
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={close} busy={busy} icon={Send} label={publication.confirm} />
      </form>
    </Modal>
  );
}

function PersonalCard({ item, onEdit, onDelete, onPublish, onToggleSolved, solving, openPublication }) {
  const { kind, details } = item;
  const { icon, tone, label } = views[kind];
  const category = [kind === 'skills' || kind === 'services' ? label : '', item.category].filter(Boolean).join(' · ');
  const published = Boolean(item.publicationTaskId);
  const publishLabel = (published ? '重新' : '') + (kind === 'products' ? '上架' : '发布');
  const publicationId = item.lastPublicationId ?? item.publicationTaskId;
  const timeWindow = formatSpacetimeWindow(details.spacetime);
  const place = spacetimeLocationLabel(details.spacetime?.location);
  const price = details.priceCents ?? details.budgetCents;
  return (
    <article className="panel item-card">
      <div className="item-card-heading personal-card-heading">
        <Mark icon={icon} tone={tone} />
        <div><h2>{item.title}</h2>{category && <p>{category}</p>}</div>
        <div className="personal-card-status">
          <Badge label={item.solved ? '已解决' : '未解决'} tone={item.solved ? 'green' : 'neutral'} />
          <Badge label={published ? '已发布' : '未发布'} tone={published ? 'green' : 'neutral'} />
        </div>
      </div>
      {(timeWindow || place || price != null) && (
        <dl className="item-data personal-card-data">
          {timeWindow && <div><dt>时间窗</dt><dd>{timeWindow}</dd></div>}
          {place && <div><dt>地点</dt><dd>{place}</dd></div>}
          {price != null && <div><dt>{kind === 'needs' ? '预算' : '价格'}</dt>
            <dd>{currency.format(formatCents(price))}{details.unit && ' / ' + details.unit}</dd>
          </div>}
        </dl>
      )}
      <div className="item-card-footer personal-card-footer">
        <div className="personal-actions">
          <Button icon={item.solved ? Circle : CircleCheck} variant="quiet" busy={solving}
            aria-label={(item.solved ? '恢复未解决 ' : '标记已解决 ') + item.title}
            onClick={onToggleSolved}>{item.solved ? '恢复未解决' : '标记已解决'}</Button>
          <Button icon={Send} variant="quiet" aria-label={publishLabel + ' ' + item.title} onClick={onPublish}>{publishLabel}</Button>
          {publicationId && <Button icon={Search} variant="quiet" onClick={() => openPublication(publicationId)}>查询状态</Button>}
          <Button icon={Pencil} variant="secondary" aria-label={'编辑 ' + item.title} onClick={onEdit}>编辑</Button>
          <Button icon={Trash2} variant="quiet" className="personal-delete" aria-label={'删除 ' + item.title} onClick={onDelete}>删除</Button>
        </div>
      </div>
    </article>
  );
}

// 个人信息：只存个人端；电话/邮箱/精确地址不进池摘要，发布/下单/展示页复用，助手可读。
export function ProfilePanel({ flash }) {
  const [form, setForm] = useState(null);
  const [addresses, setAddresses] = useState([]);
  const [addressForm, setAddressForm] = useState({ label: '', addressText: '', lat: '', lng: '', crs: 'gcj02' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    Promise.all([api('profile'), api('addresses')]).then(([profile, list]) => {
      if (!alive) return;
      setForm(profile); setAddresses(list);
    }).catch((failure) => { if (alive) setError(failure.message); });
    return () => { alive = false; };
  }, []);

  if (error) return <section className="panel personal-feedback"><Notice message={error} /></section>;
  if (!form) return <section className="panel personal-feedback"><p className="muted" role="status">正在加载…</p></section>;

  const set = (key) => (event) => setForm({ ...form, [key]: event.target.value });
  async function saveProfile() {
    setBusy(true);
    try {
      setForm(await api('profile', { method: 'PUT', body: form }));
      flash('个人信息已保存（只存个人端）。');
    } catch (failure) { flash(failure.message, true); } finally { setBusy(false); }
  }
  async function addAddress() {
    setBusy(true);
    try {
      const body = { ...addressForm, lat: addressForm.lat === '' ? null : Number(addressForm.lat), lng: addressForm.lng === '' ? null : Number(addressForm.lng) };
      const saved = await api('addresses', { method: 'POST', body });
      setAddresses([...addresses, saved]);
      setAddressForm({ label: '', addressText: '', lat: '', lng: '', crs: 'gcj02' });
      flash('地址已保存（精确地址只存个人端）。');
    } catch (failure) { flash(failure.message, true); } finally { setBusy(false); }
  }
  async function removeAddress(id) {
    try {
      await api('addresses/' + id, { method: 'DELETE' });
      setAddresses(addresses.filter((address) => address.id !== id));
    } catch (failure) { flash(failure.message, true); }
  }

  return (
    <>
      <section className="panel profile-panel">
        <div className="panel-heading"><h2>基本信息</h2></div>
        <p className="muted">助手能读到这些信息帮你办事；电话、邮箱、精确地址不会进共享池摘要，选定对接后才互换联系方式。</p>
        <div className="profile-grid">
          <Field label="姓名"><input maxLength={60} value={form.name} onChange={set('name')} placeholder="例如 张三" /></Field>
          <Field label="称呼"><input maxLength={60} value={form.displayName} onChange={set('displayName')} placeholder="助手和对外怎么称呼你" /></Field>
          <Field label="电话"><input maxLength={30} value={form.phone} onChange={set('phone')} placeholder="例如 13800000000" /></Field>
          <Field label="邮箱"><input maxLength={200} value={form.email} onChange={set('email')} placeholder="you@example.com" /></Field>
          <Field label="个人网址"><input maxLength={500} value={form.website} onChange={set('website')} placeholder="https://…" /></Field>
          <Field label="所在地区"><input maxLength={80} value={form.region} onChange={set('region')} placeholder="例如 杭州西湖区" /></Field>
          <Field label="简介" className="profile-wide"><textarea maxLength={500} rows={3} value={form.bio} onChange={set('bio')} placeholder="一句话介绍自己，邀请别人时附在信息卡上" /></Field>
        </div>
        <Button busy={busy} onClick={() => void saveProfile()}>保存个人信息</Button>
      </section>
      <section className="panel profile-panel">
        <div className="panel-heading"><h2>常用地址</h2></div>
        <p className="muted">只填详细地址即可，保存时自动解析坐标（经纬度留空自动填）；多条精确地址只存个人端，下单和配送判定复用。</p>
        {addresses.length ? (
          <ul className="profile-address-list">
            {addresses.map((address) => (
              <li key={address.id}>
                <MapPin size={15} />
                <span><strong>{address.label}</strong><small>{address.addressText}</small></span>
                <Button icon={Trash2} variant="quiet" onClick={() => void removeAddress(address.id)}>删除</Button>
              </li>
            ))}
          </ul>
        ) : <p className="muted">还没有常用地址。</p>}
        <div className="profile-grid">
          <Field label="标签"><input maxLength={40} value={addressForm.label} placeholder="家 / 公司"
            onChange={(e) => setAddressForm({ ...addressForm, label: e.target.value })} /></Field>
          <Field label="详细地址"><input maxLength={200} value={addressForm.addressText} placeholder="小区、楼栋、门牌"
            onChange={(e) => setAddressForm({ ...addressForm, addressText: e.target.value })} /></Field>
          <Field label="纬度（可选，自动解析）"><input type="number" step="any" value={addressForm.lat}
            onChange={(e) => setAddressForm({ ...addressForm, lat: e.target.value })} /></Field>
          <Field label="经度（可选，自动解析）"><input type="number" step="any" value={addressForm.lng}
            onChange={(e) => setAddressForm({ ...addressForm, lng: e.target.value })} /></Field>
        </div>
        <Button icon={Plus} busy={busy} disabled={!addressForm.label || !addressForm.addressText}
          onClick={() => void addAddress()}>添加地址</Button>
      </section>
    </>
  );
}

const memoryCategoryLabels = {
  preference: '偏好', decision: '决定', relationship: '关系', todo: '待办', taboo: '禁忌', fact: '事实',
};
const memorySourceLabels = { chat: '对话抽取', owner: '主人明说', tool: '工具写入' };

// 记忆：助手长期记忆对主人透明，可查看/搜索/编辑/删除，被取代的历史单独看。
export function MemoryPanel({ flash }) {
  const [items, setItems] = useState(null);
  const [query, setQuery] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [form, setForm] = useState({ content: '', category: 'fact' });
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load(nextQuery = query, history = showHistory) {
    try {
      const params = new URLSearchParams({ status: history ? 'all' : 'active' });
      if (nextQuery.trim()) params.set('q', nextQuery.trim());
      const { results } = await api('memories?' + params);
      setItems(results);
      setError('');
    } catch (failure) { setError(failure.message); }
  }
  useEffect(() => { void load('', false); }, []);

  async function submit() {
    setBusy(true);
    try {
      if (editing) {
        await api('memories/' + editing, { method: 'PUT', body: form });
        flash('记忆已更新。');
      } else {
        await api('memories', { method: 'POST', body: form });
        flash('已记下。');
      }
      setForm({ content: '', category: 'fact' });
      setEditing(null);
      await load();
    } catch (failure) { flash(failure.message, true); } finally { setBusy(false); }
  }
  async function remove(id) {
    try {
      await api('memories/' + id, { method: 'DELETE' });
      flash('记忆已删除。');
      await load();
    } catch (failure) { flash(failure.message, true); }
  }

  if (error) return <section className="panel personal-feedback"><Notice message={error} /></section>;
  if (!items) return <section className="panel personal-feedback"><p className="muted" role="status">正在加载…</p></section>;

  return (
    <>
      <section className="panel profile-panel">
        <div className="panel-heading"><h2>{editing ? '编辑记忆' : '记一条'}</h2></div>
        <p className="muted">对话里说「记住…」或助手抽取的长期事实都会存到这里，只存个人端。记错了直接改或删。</p>
        <div className="profile-grid">
          <Field label="内容" className="profile-wide">
            <input maxLength={500} value={form.content} placeholder="例如 不吃香菜"
              onChange={(e) => setForm({ ...form, content: e.target.value })} />
          </Field>
          <Field label="类别">
            <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
              {Object.entries(memoryCategoryLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </Field>
        </div>
        <div className="memory-actions">
          <Button icon={Plus} busy={busy} disabled={!form.content.trim()} onClick={() => void submit()}>
            {editing ? '保存修改' : '记下'}
          </Button>
          {editing && <Button variant="quiet" onClick={() => { setEditing(null); setForm({ content: '', category: 'fact' }); }}>取消编辑</Button>}
        </div>
      </section>
      <section className="panel profile-panel">
        <div className="panel-heading"><h2>全部记忆</h2></div>
        <div className="memory-toolbar">
          <label className="personal-search">
            <Search size={17} aria-hidden="true" />
            <input type="search" aria-label="搜索记忆" placeholder="搜索记忆" value={query}
              onChange={(e) => { setQuery(e.target.value); void load(e.target.value); }} />
          </label>
          <label className="memory-history-toggle">
            <input type="checkbox" checked={showHistory}
              onChange={(e) => { setShowHistory(e.target.checked); void load(query, e.target.checked); }} />
            显示已被取代的历史
          </label>
        </div>
        {items.length ? (
          <ul className="memory-list">
            {items.map((item) => (
              <li key={item.id} className={item.status === 'superseded' ? 'memory-superseded' : ''}>
                <span className="memory-main">
                  <strong>{item.content}</strong>
                  <small>
                    {memoryCategoryLabels[item.category] ?? item.category} · {memorySourceLabels[item.source] ?? item.source}
                    {' · '}{new Date(item.updatedAt).toLocaleString('zh-CN')}
                    {item.status === 'superseded' && ' · 已被取代'}
                  </small>
                </span>
                {item.status === 'active' && (
                  <>
                    <Button icon={Pencil} variant="quiet" onClick={() => {
                      setEditing(item.id); setForm({ content: item.content, category: item.category });
                    }}>编辑</Button>
                    <Button icon={Trash2} variant="quiet" onClick={() => void remove(item.id)}>删除</Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : <p className="muted">还没有记忆。对话里说「记住我不吃香菜」试试。</p>}
      </section>
    </>
  );
}

export function PersonalPage({ tab, section = 'personal', tabs = personalTabs, providers = [], refresh, flash, navigate, openPublication }) {
  const { kinds, label, title, icon, description } = tabs.find(({ id }) => id === tab);
  const pageTitle = title ?? ('我的 · ' + label);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState(null);
  const [solvingId, setSolvingId] = useState(null);
  const listVersion = useRef(0);

  useEffect(() => {
    // 「开发」是独立面板，不读取个人条目。
    if (!kinds.length) return undefined;
    const controller = new AbortController();
    async function load(initial = false) {
      const version = ++listVersion.current;
      const isCurrent = () => !controller.signal.aborted && version === listVersion.current;
      try {
        const lists = await Promise.all(kinds.map((kind) => api('personal/' + kind, { signal: controller.signal })));
        if (isCurrent()) {
          setItems(lists.flat().sort((first, second) => second.updatedAt - first.updatedAt));
          setError('');
        }
      } catch (failure) {
        if (initial && isCurrent()) setError(failure.message);
      } finally {
        if (isCurrent()) setLoading(false);
      }
    }
    setLoading(true);
    setError('');
    void load(true);
    const timer = setInterval(() => void load(), 5000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [kinds, attempt]);

  const keyword = query.trim().toLocaleLowerCase();
  const visible = items.filter((item) => (
    !keyword || [item.title, item.category, item.description].some((value) => value.toLocaleLowerCase().includes(keyword))
  ));
  const module = personalModules[dialog?.kind];
  const resource = 'personal/' + dialog?.kind;
  const close = () => setDialog(null);
  function complete(message) {
    listVersion.current += 1;
    close();
    void refresh();
    flash(message);
  }

  async function toggleSolved(item) {
    setSolvingId(item.id);
    try {
      const updated = await api('personal/' + item.kind + '/' + item.id + '/solved', {
        method: 'PATCH', body: { solved: !item.solved },
      });
      setItems((current) => current.map((entry) => (
        entry.kind === item.kind && entry.id === item.id ? updated : entry
      )));
      flash(updated.solved ? '已标记为已解决（仅本地，不会发布到池子）。' : '已恢复为未解决。');
    } catch (failure) {
      flash(failure.message, true);
    } finally {
      setSolvingId(null);
    }
  }

  // 店铺 / 展示页 / 开发各是子菜单独立一页。
  if (!kinds.length) {
    return (
      <>
        <PageHeader title={pageTitle} description={description} />
        <PersonalSubmenu active={tab} section={section} tabs={tabs} label={section === 'shop' ? '店铺子菜单' : '我的子菜单'} />
        {tab === 'profile' && <ProfilePanel flash={flash} />}
        {tab === 'memory' && <MemoryPanel flash={flash} />}
        {tab === 'storefront' && <ShopStorefront />}
        {tab === 'manage' && <ShopManagePanel onPublishItem={(kind, item) => setDialog({ mode: 'publish', kind, item })} />}
        {tab === 'showcase' && <ShowcasePanel />}
        {tab === 'public' && <PublicPagePanel flash={flash} />}
        {tab === 'dev' && <DevPagePanel providers={providers} navigate={navigate} refresh={refresh} flash={flash} />}
        {dialog?.mode === 'publish' && <PublishPersonalDialog kind={dialog.kind} item={dialog.item} onClose={close} onPublished={(result) => {
          complete(publicationMessage(dialog.kind, result));
        }} />}
      </>
    );
  }

  return (
    <>
      <PageHeader title={pageTitle} description={description}>
        <Button icon={Search} variant="quiet" onClick={() => openPublication()}>查询发布状态</Button>
      </PageHeader>
      <PersonalSubmenu active={tab} section={section} tabs={tabs} label={section === 'shop' ? '店铺子菜单' : '我的子菜单'} />
      <div className="section-switcher">
        <div className="page-actions">
          {kinds.map((kind, index) => <Button icon={Plus} key={kind} variant={index === 0 ? 'primary' : 'secondary'}
            disabled={loading || Boolean(error)} onClick={() => setDialog({ mode: 'edit', kind })}>新建{views[kind].label}</Button>)}
        </div>
      </div>
      {!loading && !error && items.length > 0 && (
        <div className="personal-filters">
          <label className="personal-search">
            <Search size={17} aria-hidden="true" />
            <input type="search" aria-label={'搜索' + label} placeholder={'搜索' + label} value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <span className="personal-results" role="status">{visible.length} 条记录</span>
        </div>
      )}
      {loading && <div className="panel personal-feedback"><p className="muted" role="status">正在加载…</p></div>}
      {error && (
        <div className="panel personal-feedback">
          <Notice message={error} />
          <Button icon={RefreshCw} variant="secondary" onClick={() => setAttempt(attempt + 1)}>重试</Button>
        </div>
      )}
      {!loading && !error && (visible.length ? (
        <div className="item-grid personal-item-grid">
          {visible.map((item) => <PersonalCard key={item.kind + '/' + item.id} item={item}
            openPublication={openPublication} solving={solvingId === item.id}
            onToggleSolved={() => void toggleSolved(item)}
            onEdit={() => setDialog({ mode: 'edit', kind: item.kind, item })} onDelete={() => setDialog({ mode: 'delete', kind: item.kind, item })}
            onPublish={() => setDialog({ mode: 'publish', kind: item.kind, item })} />)}
        </div>
      ) : (
        <section className="panel">
          <EmptyState icon={items.length ? Search : icon} title={items.length ? '没有匹配的' + label : '还没有' + label}>
            {items.length > 0 && <Button variant="secondary" onClick={() => setQuery('')}>清除搜索</Button>}
          </EmptyState>
        </section>
      ))}
      {dialog?.mode === 'edit' && <PersonalEditor kind={dialog.kind} item={dialog.item} resource={resource} onClose={close} onSaved={(item) => {
        setItems((current) => [item, ...current.filter(({ id }) => id !== item.id)]);
        setQuery('');
        complete(module.singular + '已保存。');
      }} />}
      {dialog?.mode === 'delete' && <DeleteEditor item={dialog.item} definition={{ resource, label: module.singular }} onClose={close} onSaved={() => {
        setItems((current) => current.filter(({ id }) => id !== dialog.item.id));
        complete(module.singular + '已删除。');
      }} />}
      {dialog?.mode === 'publish' && <PublishPersonalDialog kind={dialog.kind} item={dialog.item} onClose={close} onPublished={(result) => {
        setItems((current) => [result.item, ...current.filter(({ id }) => id !== result.item.id)]);
        complete(publicationMessage(dialog.kind, result));
      }} />}
    </>
  );
}
