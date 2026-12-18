import { useEffect, useRef, useState } from 'react';
import {
  Award, ChevronRight, Circle, CircleCheck, ClipboardList, CodeXml, HandHelping, Package, Pencil, Plus,
  RefreshCw, Search, Send, Trash2,
} from 'lucide-react';
import { defaultPublicationTtlHours, formatCents, personalLimits, personalModules, personalPublications, publicationMessage } from '@wifree/shared/personal.js';
import { formatSpacetimeWindow, spacetimeLocationLabel, spacetimeModes } from '@wifree/shared/spacetime.js';
import { api, save } from '../core/index.js';
import { DeleteEditor, EditorFooter, useAction } from '../core/index.js';
import { spacetimeForm, spacetimeFromForm } from '../core/index.js';
import { ShowcasePanel } from './showcase.jsx';
import { ShopPanel } from '../shop/index.js';
import { DevPagePanel } from '../dev/index.js';
import { Badge, Button, EmptyState, Field, Mark, Modal, Notice, PageHeader, SectionTabs } from '../core/index.js';

const views = {
  needs: { icon: ClipboardList, tone: 'green', label: '需求', example: '例如 更换家里的路由器' },
  skills: { icon: Award, tone: 'lavender', label: '特长', example: '例如 咖啡拉花' },
  products: { icon: Package, tone: 'peach', label: '商品', example: '例如 手工帆布包' },
  services: { icon: HandHelping, tone: 'blue', label: '服务', example: '例如 家庭网络上门调试' },
};

const personalLinks = Object.entries(views).map(([id, { icon, tone }]) => ({ id, icon, tone, label: personalModules[id].label }));

export const personalTabs = [
  { id: 'needs', label: '需求', kinds: ['needs'], icon: ClipboardList },
  { id: 'abilities', label: '能力', kinds: ['skills', 'services'], icon: HandHelping },
  { id: 'products', label: '商品', kinds: ['products'], icon: Package },
  { id: 'dev', label: '开发', kinds: [], icon: CodeXml },
];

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

export function PersonalPage({ tab, providers = [], refresh, flash, navigate, openPublication }) {
  const { kinds, label, icon } = personalTabs.find(({ id }) => id === tab);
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

  // 「开发」标签使用独立面板，不展示需求/能力/商品的增删改。
  if (!kinds.length) {
    return <DevPagePanel providers={providers} tabs={personalTabs} navigate={navigate} refresh={refresh} flash={flash} />;
  }

  return (
    <>
      <PageHeader title="我的" description="管理自己的需求、能力和商品。">
        <Button icon={Search} variant="quiet" onClick={() => openPublication()}>查询发布状态</Button>
      </PageHeader>
      <div className="section-switcher">
        <SectionTabs section="personal" label="我的条目分类" active={tab} tabs={personalTabs} />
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
      <ShopPanel onPublishItem={(kind, item) => setDialog({ mode: 'publish', kind, item })} />
      <ShowcasePanel />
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
