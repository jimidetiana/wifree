import { useEffect, useState } from 'react';
import { Award, ChevronRight, ClipboardList, HandHelping, Package, Pencil, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { personalLimits, personalModules } from '../shared/personal.js';
import { api, save } from './api.js';
import { DeleteEditor, EditorFooter, useAction } from './editors.jsx';
import { Badge, Button, EmptyState, Field, IconButton, Mark, Modal, Notice, PageHeader, dateLabel } from './ui.jsx';

const views = {
  needs: { icon: ClipboardList, tone: 'green', description: '记录想解决的问题、预算和截止日期。', example: '例如 更换家里的路由器' },
  skills: { icon: Award, tone: 'lavender', description: '整理你擅长的技能、经验和熟练度。', example: '例如 插画设计' },
  products: { icon: Package, tone: 'peach', description: '管理商品信息、价格和库存。', example: '例如 手工帆布包' },
  services: { icon: HandHelping, tone: 'blue', description: '整理可提供的服务与计价方式。', example: '例如 家庭网络上门调试' },
};

export const personalLinks = Object.entries(personalModules).map(([id, { label }]) => ({ id, label, ...views[id] }));

const tones = {
  pending: 'neutral', active: 'blue', completed: 'green',
  beginner: 'neutral', proficient: 'blue', expert: 'green',
  draft: 'neutral', available: 'green', paused: 'neutral',
};

const currency = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });
const quantity = new Intl.NumberFormat('zh-CN');

function amountInput(cents) {
  if (cents == null) return '';
  const digits = String(cents).padStart(3, '0');
  return digits.slice(0, -2) + '.' + digits.slice(-2);
}

function parseAmount(value) {
  if (!value) return null;
  const [whole, decimal = ''] = value.split('.');
  return Number((whole || '0') + decimal.padEnd(2, '0'));
}

const moneyField = {
  input: { type: 'text', inputMode: 'decimal', pattern: '[0-9]+([.][0-9]{0,2})?|[.][0-9]{1,2}', maxLength: 17, placeholder: '例如 199.00' },
  fromValue: amountInput,
  parse: parseAmount,
  format: (cents) => currency.format(amountInput(cents)),
};

const detailFields = {
  budgetCents: { ...moneyField, label: '预算', inputLabel: '预算（元，可选）' },
  priceCents: { ...moneyField, label: '价格', inputLabel: '价格（元，可选）' },
  stock: {
    label: '库存', inputLabel: '库存（可选）',
    input: { type: 'number', min: 0, step: 1, max: Number.MAX_SAFE_INTEGER, placeholder: '例如 10' },
    parse: (value) => value === '' ? null : Number(value),
    format: (value) => quantity.format(value),
  },
  deadline: { label: '截止日期', inputLabel: '截止日期（可选）', input: { type: 'date', min: '0001-01-01', max: '9999-12-31' } },
  unit: { label: '计价单位', inputLabel: '计价单位（可选）', input: { maxLength: personalLimits.unit, placeholder: '例如 次、小时' } },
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

function PersonalEditor({ kind, item, resource, onClose, onSaved }) {
  const module = personalModules[kind];
  const { busy, feedback, perform } = useAction();
  const [draft, setDraft] = useState(() => ({
    title: item?.title ?? '',
    category: item?.category ?? '',
    description: item?.description ?? '',
    status: item?.status ?? Object.keys(module.statuses)[0],
    details: Object.fromEntries(module.fields.map((key) => {
      const value = item?.details[key];
      const fromValue = detailFields[key].fromValue;
      return [key, fromValue ? fromValue(value) : String(value ?? '')];
    })),
  }));
  const update = (key, value) => setDraft((previous) => ({ ...previous, [key]: value }));

  function submit(event) {
    event.preventDefault();
    if (busy) return;
    void perform('save', async () => {
      const details = Object.fromEntries(module.fields.map((key) => {
        const parse = detailFields[key].parse;
        return [key, parse ? parse(draft.details[key]) : draft.details[key]];
      }));
      onSaved(await save(resource, { ...draft, details }, item?.id));
    });
  }

  return (
    <Modal title={(item ? '编辑' : '添加') + module.singular} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-body fields">
          <Field label={module.singular + '名称'}>
            <input required autoFocus maxLength={personalLimits.title} placeholder={views[kind].example} value={draft.title} onChange={(event) => update('title', event.target.value)} />
          </Field>
          <div className="field-grid">
            <Field label="分类（可选）">
              <input maxLength={personalLimits.category} value={draft.category} onChange={(event) => update('category', event.target.value)} />
            </Field>
            <Field label={module.statusLabel}>
              <select value={draft.status} onChange={(event) => update('status', event.target.value)}>
                {Object.entries(module.statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
          </div>
          {module.fields.length > 0 && (
            <div className="field-grid">
              {module.fields.map((key) => {
                const { inputLabel, input } = detailFields[key];
                return (
                  <Field label={inputLabel} key={key}>
                    <input {...input} value={draft.details[key]} onChange={(event) => update('details', { ...draft.details, [key]: event.target.value })} />
                  </Field>
                );
              })}
            </div>
          )}
          <Field label="说明（可选）">
            <textarea rows={4} maxLength={personalLimits.description} value={draft.description} onChange={(event) => update('description', event.target.value)} />
          </Field>
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={onClose} busy={busy} label={'保存' + module.singular} />
      </form>
    </Modal>
  );
}

function PersonalCard({ kind, item, onEdit, onDelete }) {
  const module = personalModules[kind];
  const { icon, tone } = views[kind];
  const filled = module.fields.filter((key) => item.details[key] != null && item.details[key] !== '');
  return (
    <article className="panel item-card">
      <div className="item-card-heading personal-card-heading">
        <Mark icon={icon} tone={tone} />
        <div><h2>{item.title}</h2>{item.category && <p>{item.category}</p>}</div>
        <Badge label={module.statuses[item.status]} tone={tones[item.status]} />
      </div>
      {item.description && <p className="item-description personal-description">{item.description}</p>}
      {filled.length > 0 && (
        <dl className="item-data personal-card-data">
          {filled.map((key) => {
            const { label, format } = detailFields[key];
            return <div key={key}><dt>{label}</dt><dd>{format ? format(item.details[key]) : item.details[key]}</dd></div>;
          })}
        </dl>
      )}
      <div className="item-card-footer">
        <span>更新于 {dateLabel(item.updatedAt)}</span>
        <div className="personal-actions">
          <Button icon={Pencil} variant="secondary" aria-label={'编辑 ' + item.title} onClick={onEdit}>编辑</Button>
          <IconButton icon={Trash2} label={'删除 ' + item.title} className="danger-icon" onClick={onDelete} />
        </div>
      </div>
    </article>
  );
}

export function PersonalPage({ kind, refresh, flash }) {
  const module = personalModules[kind];
  const { icon, description } = views[kind];
  const resource = 'personal/' + kind;
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [dialog, setDialog] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api(resource, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setItems(result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [resource, attempt]);

  const keyword = query.trim().toLocaleLowerCase();
  const visible = items.filter((item) => (!status || item.status === status) && (
    !keyword || [item.title, item.category, item.description].some((value) => value.toLocaleLowerCase().includes(keyword))
  ));
  const close = () => setDialog(null);
  function complete(message) {
    close();
    void refresh();
    flash(message);
  }

  return (
    <>
      <PageHeader title={module.label} description={description}>
        <Button icon={Plus} disabled={loading || Boolean(error)} onClick={() => setDialog({ mode: 'edit' })}>添加{module.singular}</Button>
      </PageHeader>
      {!loading && !error && items.length > 0 && (
        <div className="personal-filters">
          <label className="personal-search">
            <Search size={17} aria-hidden="true" />
            <input type="search" aria-label={'搜索' + module.singular} placeholder={'搜索' + module.singular} value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <select aria-label={module.statusLabel + '筛选'} value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">全部{module.statusLabel}</option>
            {Object.entries(module.statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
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
        <div className="item-grid">
          {visible.map((item) => <PersonalCard key={item.id} kind={kind} item={item}
            onEdit={() => setDialog({ mode: 'edit', item })} onDelete={() => setDialog({ mode: 'delete', item })} />)}
        </div>
      ) : (
        <section className="panel">
          <EmptyState icon={items.length ? Search : icon} title={items.length ? '没有匹配的' + module.singular : '还没有' + module.singular}>
            {items.length > 0 && <Button variant="secondary" onClick={() => { setQuery(''); setStatus(''); }}>清除筛选</Button>}
          </EmptyState>
        </section>
      ))}
      {dialog?.mode === 'edit' && <PersonalEditor kind={kind} item={dialog.item} resource={resource} onClose={close} onSaved={(item) => {
        setItems((current) => [item, ...current.filter(({ id }) => id !== item.id)]);
        setQuery('');
        setStatus('');
        complete(module.singular + '已保存。');
      }} />}
      {dialog?.mode === 'delete' && <DeleteEditor item={dialog.item} definition={{ resource, label: module.singular }} onClose={close} onSaved={() => {
        setItems((current) => current.filter(({ id }) => id !== dialog.item.id));
        complete(module.singular + '已删除。');
      }} />}
    </>
  );
}
