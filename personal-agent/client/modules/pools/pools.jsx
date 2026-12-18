import { useState } from 'react';
import { CirclePlus, Pencil, Trash2, Wifi } from 'lucide-react';
import { api } from '../core/index.js';
import { EditorFooter, useAction } from '../core/index.js';
import { Badge, Button, EmptyState, Field, Modal, Notice } from '../core/index.js';

const visibilityLabels = {
  public: '公开', unlisted: '不公开列出', private: '私有',
};
const accessLabels = {
  open: '开放接入', invite: '邀请制', organization: '组织内',
};
const visibilityOptions = Object.entries(visibilityLabels);
const accessOptions = Object.entries(accessLabels);

function poolStatus(pool) {
  if (!pool.hasKey) return { label: '未配置密钥', tone: 'red' };
  if (!pool.verified) return { label: '未验证', tone: 'peach' };
  const version = pool.health?.version;
  return { label: version ? '已验证 · ' + version : '已验证', tone: 'green' };
}

function PoolRow({ pool, busy, onSelect, onEdit, onRemove }) {
  const status = poolStatus(pool);
  return (
    <article className={'pool-row' + (pool.isCurrent ? ' current' : '')}>
      <div className="pool-copy">
        <div className="pool-title">
          <strong>{pool.name}</strong>
          {pool.isCurrent && <Badge label="当前" tone="green" />}
          <Badge label={status.label} tone={status.tone} />
        </div>
        <span className="pool-url">{pool.url}</span>
        <div className="pool-tags">
          <Badge label={visibilityLabels[pool.visibility] ?? pool.visibility} tone="neutral" />
          <Badge label={accessLabels[pool.access] ?? pool.access} tone="neutral" />
          {pool.health?.protocolVersion != null && <Badge label={'协议 v' + pool.health.protocolVersion} tone="blue" />}
        </div>
        {!pool.hasKey && <span className="pool-health">未配置交换密钥，暂时不能连接。填写密钥后才能发布和搜索。</span>}
        {pool.hasKey && !pool.verified && <span className="pool-health">上次探活未通过{pool.health?.error ? '：' + pool.health.error : '。'}</span>}
        {pool.verified && pool.health?.gridMeters != null && (
          <span className="pool-health">坐标披露网格 {pool.health.gridMeters} 米</span>
        )}
      </div>
      <div className="pool-actions">
        {!pool.isCurrent && (
          <Button variant="secondary" busy={busy === 'select'} disabled={Boolean(busy)} onClick={onSelect}>切换</Button>
        )}
        <Button variant="quiet" icon={Pencil} disabled={Boolean(busy)} onClick={onEdit}>编辑</Button>
        <Button variant="quiet" icon={Trash2} className="pool-delete" disabled={Boolean(busy)} onClick={onRemove}>删除</Button>
      </div>
    </article>
  );
}

function PoolEditor({ pool, onClose, onSaved }) {
  const editing = Boolean(pool?.id);
  const [draft, setDraft] = useState(() => ({
    url: pool?.url ?? '',
    name: pool?.name ?? '',
    key: '',
    clearKey: false,
    visibility: pool?.visibility ?? 'unlisted',
    access: pool?.access ?? 'open',
  }));
  const [probe, setProbe] = useState(null);
  const [probing, setProbing] = useState(false);
  const { busy, feedback, setFeedback, perform } = useAction();
  const retainsKey = editing && Boolean(pool?.hasKey);
  const close = () => { if (!busy && !probing) onClose(); };

  function update(fields) {
    setFeedback(null);
    setProbe(null);
    setDraft((current) => ({ ...current, ...fields }));
  }

  function submit(event) {
    event.preventDefault();
    void perform('save', async () => {
      const saved = await api('pools' + (editing ? '/' + pool.id : ''), {
        method: editing ? 'PUT' : 'POST',
        body: {
          url: draft.url, name: draft.name, key: draft.key, clearKey: draft.clearKey,
          visibility: draft.visibility, access: draft.access,
        },
      });
      onSaved(saved);
    });
  }

  async function check() {
    if (probing) return;
    setProbing(true);
    setProbe(null);
    try {
      setProbe(await api('pools/probe', { method: 'POST', body: { url: draft.url } }));
    } catch (error) {
      setProbe({ reachable: false, error: error.message });
    } finally {
      setProbing(false);
    }
  }

  return (
    <Modal
      title={editing ? '编辑池子' : '添加池子'}
      description="填写池子网址，保存时会自动探活。私有池只在本机标记，不注册、不出现在任何目录。"
      onClose={close}
    >
      <form onSubmit={submit}>
        <div className="dialog-body fields">
          <Field label="池子网址" hint="完整 HTTP/HTTPS 地址，不要带查询参数或用户名密码。">
            <input required autoFocus type="url" inputMode="url" spellCheck={false} maxLength={500}
              placeholder="http://127.0.0.1:4180" value={draft.url}
              onChange={(event) => update({ url: event.target.value })} />
          </Field>
          <Field label="名称（可选）" hint="留空时使用网址主机名。">
            <input maxLength={60} placeholder="例如 本地共享池" value={draft.name}
              onChange={(event) => update({ name: event.target.value })} />
          </Field>
          <Field label="交换密钥（可选）"
            hint="64 位小写十六进制。编辑时留空保留原密钥；没有密钥的池子可以保存，但不能连接。">
            <input type="password" autoComplete="new-password" maxLength={64} value={draft.key}
              disabled={draft.clearKey}
              placeholder={retainsKey ? '已保存，留空保留' : '不填则暂不连接'}
              onChange={(event) => update({ key: event.target.value })} />
          </Field>
          {retainsKey && (
            <label className="checkbox-label">
              <input type="checkbox" checked={draft.clearKey}
                onChange={(event) => update({ clearKey: event.target.checked, key: '' })} />
              清除已保存的密钥
            </label>
          )}
          <div className="field-grid">
            <Field label="可见性">
              <select value={draft.visibility} onChange={(event) => update({ visibility: event.target.value })}>
                {visibilityOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="接入控制">
              <select value={draft.access} onChange={(event) => update({ access: event.target.value })}>
                {accessOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
          </div>
          {draft.visibility === 'private' && (
            <p className="field-hint">私有池不注册、不出现在目录。</p>
          )}
          <div className="pool-probe">
            <Button variant="secondary" icon={Wifi} busy={probing} disabled={Boolean(busy) || !draft.url.trim()}
              onClick={check}>检测连接</Button>
            {probe?.reachable && (
              <Notice success message={'探活成功' + (probe.version ? ' · 版本 ' + probe.version : '')
                + (probe.gridMeters != null ? ' · 网格 ' + probe.gridMeters + ' 米' : '')} />
            )}
            {probe && !probe.reachable && <Notice message={probe.error || '池子不可达。'} />}
          </div>
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={close} busy={busy} label={editing ? '保存修改' : '添加池子'} />
      </form>
    </Modal>
  );
}

function RemovePoolDialog({ pool, onClose, onRemoved }) {
  const { busy, feedback, perform } = useAction();
  return (
    <Modal title="删除池子" onClose={onClose}>
      <div className="dialog-body fields">
        <p className="confirm-text">确定删除「{pool.name}」？{
          pool.isCurrent ? '删除后会切换到剩余的第一个池子；没有剩余池子时断开连接。' : '删除后无法再连接这个池子。'
        }</p>
        <Notice {...feedback} />
      </div>
      <div className="dialog-footer">
        <Button variant="quiet" onClick={onClose}>取消</Button>
        <Button icon={Trash2} variant="danger" busy={busy === 'delete'} onClick={() => void perform('delete', async () => {
          await api('pools/' + pool.id, { method: 'DELETE' });
          await onRemoved();
        })}>确认删除</Button>
      </div>
    </Modal>
  );
}

export function PoolsPanel({ state = {}, refresh, flash }) {
  const [editor, setEditor] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const pools = Array.isArray(state.pools) ? state.pools : [];

  async function select(pool) {
    setBusy('select');
    setError('');
    try {
      await api('pools/' + pool.id + '/select', { method: 'POST', body: {} });
      await refresh();
      flash?.('已切换到「' + pool.name + '」。');
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  }

  async function saved() {
    await refresh();
    setEditor(null);
    flash?.('池子已保存。');
  }

  async function removed() {
    await refresh();
    setRemoving(null);
    flash?.('池子已删除。');
  }

  return (
    <section className="panel pools-panel">
      <div className="panel-heading">
        <div>
          <h2>我的池子</h2>
          <p>手动填写池子网址。当前选中的池子优先于环境变量配置；密钥只加密保存在本机。</p>
        </div>
        <Button icon={CirclePlus} onClick={() => setEditor({})}>添加池子</Button>
      </div>
      {error && <div className="panel-note"><Notice message={error} /></div>}
      {!pools.length ? (
        <>
          <EmptyState icon={CirclePlus} title="还没有添加池子"
            description="填写共享池的网址即可搜索、发布和接收对接消息。仍可通过环境变量配置池子。"
            compact>
            <Button icon={CirclePlus} onClick={() => setEditor({})}>添加池子</Button>
          </EmptyState>
          {state.exchangeEnabled && <p className="page-note panel-note">当前使用环境变量配置的池子。</p>}
        </>
      ) : (
        <div className="pool-list">
          {pools.map((pool) => (
            <PoolRow key={pool.id} pool={pool} busy={busy}
              onSelect={() => void select(pool)}
              onEdit={() => setEditor(pool)}
              onRemove={() => setRemoving(pool)} />
          ))}
        </div>
      )}
      {editor && <PoolEditor pool={editor.id ? editor : null} onClose={() => setEditor(null)} onSaved={saved} />}
      {removing && <RemovePoolDialog pool={removing} onClose={() => setRemoving(null)} onRemoved={removed} />}
    </section>
  );
}
