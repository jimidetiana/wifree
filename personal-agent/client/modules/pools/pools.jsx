import { useCallback, useEffect, useState } from 'react';
import {
  Check, CirclePlus, Globe, Pencil, RefreshCw, RotateCcw, Search, Trash2, Upload, Wifi,
} from 'lucide-react';
import { api, dateLabel } from '../core/index.js';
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

function DirectoryConfigModal({ config, onClose, onSaved, onReset }) {
  const [url, setUrl] = useState(config?.url ?? '');
  const { busy, feedback, setFeedback, perform } = useAction();
  const close = () => { if (!busy) onClose(); };

  function submit(event) {
    event.preventDefault();
    void perform('save', async () => {
      const next = await api('pools/directory-config', { method: 'PUT', body: { url } });
      await onSaved(next);
    });
  }

  function reset() {
    if (busy || !config?.isCustom) return;
    void perform('reset', async () => {
      const next = await api('pools/directory-config', { method: 'DELETE' });
      await onReset(next);
    });
  }

  return (
    <Modal
      title="修改目录地址"
      description="这是默认目录，可改成任何兼容 WiFree 协议的目录服务；目录只登记公开池元数据，不介入业务。"
      onClose={close}
    >
      <form onSubmit={submit}>
        <div className="dialog-body fields">
          <Field label="目录服务地址" hint={'默认目录：' + (config?.defaultUrl || '')}>
            <input required autoFocus type="url" inputMode="url" spellCheck={false} maxLength={500}
              placeholder={config?.defaultUrl || 'http://118.89.137.41:4187'} value={url}
              onChange={(event) => { setFeedback(null); setUrl(event.target.value); }} />
          </Field>
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={close} busy={busy} label="保存目录地址">
          <Button
            variant="secondary"
            icon={RotateCcw}
            busy={busy === 'reset'}
            disabled={Boolean(busy) || !config?.isCustom}
            onClick={reset}
          >
            恢复默认
          </Button>
        </EditorFooter>
      </form>
    </Modal>
  );
}

function RegisterPoolModal({ directoryUrl, onClose, onRegistered }) {
  const [draft, setDraft] = useState({
    name: '',
    url: '',
    description: '',
    region: '',
    category: '',
    access: 'open',
    operatorContact: '',
  });
  const { busy, feedback, setFeedback, perform } = useAction();
  const close = () => { if (!busy) onClose(); };

  function update(fields) {
    setFeedback(null);
    setDraft((current) => ({ ...current, ...fields }));
  }

  function submit(event) {
    event.preventDefault();
    void perform('register', async () => {
      const result = await api('pools/directory-register', {
        method: 'POST',
        body: {
          name: draft.name,
          url: draft.url,
          description: draft.description,
          region: draft.region,
          category: draft.category,
          access: draft.access,
          operatorContact: draft.operatorContact,
          visibility: 'public',
        },
      });
      onRegistered(result);
    });
  }

  return (
    <Modal
      title="注册公开池到目录"
      description="开放注册、注册时目录会自动探活目标池健康接口；私有池不要注册，管理令牌将加密保存在本机。"
      onClose={close}
    >
      <form onSubmit={submit}>
        <div className="dialog-body fields">
          <p className="field-hint">目标目录：{directoryUrl || '默认目录'}</p>
          <Field label="池子名称" hint="1–60 字，用于目录展示。">
            <input required autoFocus maxLength={60} placeholder="例如 社区互助共享池"
              value={draft.name} onChange={(event) => update({ name: event.target.value })} />
          </Field>
          <Field label="池子网址" hint="完整 HTTP/HTTPS 地址，不要带查询参数或用户名密码。">
            <input required type="url" inputMode="url" spellCheck={false} maxLength={500}
              placeholder="https://pool.example.com" value={draft.url}
              onChange={(event) => update({ url: event.target.value })} />
          </Field>
          <Field label="简介（可选）" hint="最多 200 字，介绍池子主题或覆盖范围。">
            <textarea rows={2} maxLength={200} placeholder="例如 面向周边社区的闲置与互助池"
              value={draft.description} onChange={(event) => update({ description: event.target.value })} />
          </Field>
          <div className="field-grid">
            <Field label="区域（可选）">
              <input maxLength={60} placeholder="例如 杭州 / 全国" value={draft.region}
                onChange={(event) => update({ region: event.target.value })} />
            </Field>
            <Field label="分类（可选）">
              <input maxLength={60} placeholder="例如 社区 / 技能" value={draft.category}
                onChange={(event) => update({ category: event.target.value })} />
            </Field>
          </div>
          <div className="field-grid">
            <Field label="接入方式">
              <select value={draft.access} onChange={(event) => update({ access: event.target.value })}>
                {accessOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="运营者联系方式（可选）">
              <input maxLength={200} placeholder="邮箱或主页" value={draft.operatorContact}
                onChange={(event) => update({ operatorContact: event.target.value })} />
            </Field>
          </div>
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={close} busy={busy} label="提交注册" />
      </form>
    </Modal>
  );
}

function UnregisterDialog({ registration, onClose, onUnregistered }) {
  const { busy, feedback, perform } = useAction();
  return (
    <Modal title="注销目录记录" onClose={onClose}>
      <div className="dialog-body fields">
        <p className="confirm-text">
          确定从目录注销「{registration.name}」（{registration.url}）？
          注销会通知对应目录服务移除元数据，并清除本机保存的管理令牌。
        </p>
        <Notice {...feedback} />
      </div>
      <div className="dialog-footer">
        <Button variant="quiet" onClick={onClose}>取消</Button>
        <Button icon={Trash2} variant="danger" busy={busy === 'unregister'} onClick={() => void perform('unregister', async () => {
          await api('pools/directory-registrations/' + registration.id, { method: 'DELETE' });
          await onUnregistered();
        })}>确认注销</Button>
      </div>
    </Modal>
  );
}

function DirectorySection({ poolsCount, refresh, flash }) {
  const [config, setConfig] = useState(null);
  const [discovered, setDiscovered] = useState([]);
  const [registrations, setRegistrations] = useState([]);
  const [loading, setLoading] = useState(false);
  const [discoverError, setDiscoverError] = useState('');
  const [query, setQuery] = useState('');
  const [joiningUrl, setJoiningUrl] = useState('');
  const [resetting, setResetting] = useState(false);
  const [editingConfig, setEditingConfig] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [unregistering, setUnregistering] = useState(null);

  const loadDirectory = useCallback(async () => {
    setLoading(true);
    setDiscoverError('');
    try {
      const [cfg, regs] = await Promise.all([
        api('pools/directory-config'),
        api('pools/directory-registrations'),
      ]);
      setConfig(cfg);
      setRegistrations(Array.isArray(regs?.registrations) ? regs.registrations : []);
      try {
        const result = await api('pools/discover');
        setConfig(result.directory ?? cfg);
        setDiscovered(Array.isArray(result.pools) ? result.pools : []);
      } catch (failure) {
        setDiscovered([]);
        setDiscoverError(failure.message || '无法连接到目录服务。');
      }
    } catch (failure) {
      setDiscoverError(failure.message || '无法加载目录配置。');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDirectory();
  }, [loadDirectory, poolsCount]);

  async function resetDefault() {
    setResetting(true);
    setDiscoverError('');
    try {
      await api('pools/directory-config', { method: 'DELETE' });
      flash?.('已恢复默认目录地址。');
      await loadDirectory();
    } catch (failure) {
      setDiscoverError(failure.message);
    } finally {
      setResetting(false);
    }
  }

  async function joinPool(entry) {
    setJoiningUrl(entry.url);
    setDiscoverError('');
    try {
      const saved = await api('pools', {
        method: 'POST',
        body: {
          url: entry.url,
          name: entry.name,
          visibility: 'public',
          access: entry.access || 'open',
        },
      });
      await refresh();
      await loadDirectory();
      if (saved?.alreadyJoined) {
        flash?.('「' + entry.name + '」已在我的池子中。');
      } else {
        flash?.('已加入「' + entry.name + '」，请在下方「我的池子」中点「编辑」填写交换密钥后再连接。');
      }
    } catch (failure) {
      setDiscoverError(failure.message);
    } finally {
      setJoiningUrl('');
    }
  }

  const keyword = query.trim().toLowerCase();
  const filtered = keyword
    ? discovered.filter((entry) =>
      [entry.name, entry.url, entry.region, entry.category, entry.description]
        .some((value) => String(value ?? '').toLowerCase().includes(keyword)))
    : discovered;

  return (
    <section className="panel directory-panel">
      <div className="panel-heading">
        <div>
          <h2>公开池目录</h2>
          <p>这是默认目录，可改成任何目录服务；目录只登记池子元数据，私有池不注册、不进目录。</p>
        </div>
        <div className="directory-heading-actions">
          <Button variant="secondary" icon={Upload} onClick={() => setRegistering(true)}>注册池子</Button>
          <Button variant="quiet" icon={RefreshCw} busy={loading} onClick={() => void loadDirectory()}>刷新</Button>
        </div>
      </div>

      <div className="directory-config-bar">
        <div className="directory-config-info">
          <div className="directory-config-url">
            <Globe size={15} aria-hidden="true" />
            <code>{config?.url || '加载中…'}</code>
            {config && <Badge label={config.isCustom ? '自定义目录' : '默认目录'} tone={config.isCustom ? 'blue' : 'neutral'} />}
          </div>
          <span className="directory-config-note">目录仅提供公开池黄页与定期探活，不保存密钥、不转发业务流量。</span>
        </div>
        <div className="directory-config-actions">
          <Button variant="quiet" icon={Pencil} onClick={() => setEditingConfig(true)}>修改</Button>
          {config?.isCustom && (
            <Button variant="quiet" icon={RotateCcw} busy={resetting} onClick={() => void resetDefault()}>恢复默认</Button>
          )}
        </div>
      </div>

      <div className="directory-toolbar">
        <label className="directory-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" placeholder="按名称、区域或分类筛选目录中的公开池…"
            value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
      </div>

      {discoverError ? (
        <div className="directory-error">
          <Notice message={discoverError} />
          <Button variant="secondary" icon={RefreshCw} busy={loading} onClick={() => void loadDirectory()}>重试</Button>
        </div>
      ) : !filtered.length ? (
        <EmptyState icon={Globe}
          title={loading ? '正在加载目录…' : (keyword ? '没有匹配的公开池' : '目录里暂时还没有公开池')}
          description={keyword ? '换个关键词试试，或清空搜索框查看全部。' : '你可以点击「注册池子」将自己的公开池登记到目录，或切换其他目录地址。'}
          compact />
      ) : (
        <div className="pool-list">
          {filtered.map((entry) => (
            <article key={entry.id || entry.url} className="pool-row">
              <div className="pool-copy">
                <div className="pool-title">
                  <strong>{entry.name}</strong>
                  <Badge label={entry.alive ? '在线' : '离线'} tone={entry.alive ? 'green' : 'neutral'} />
                  {entry.version && <Badge label={'v' + entry.version} tone="blue" />}
                </div>
                <span className="pool-url">{entry.url}</span>
                {entry.description && <span className="directory-desc">{entry.description}</span>}
                <div className="pool-tags">
                  {entry.region && <Badge label={entry.region} tone="neutral" />}
                  {entry.category && <Badge label={entry.category} tone="neutral" />}
                  <Badge label={accessLabels[entry.access] ?? entry.access ?? '开放接入'} tone="neutral" />
                </div>
              </div>
              <div className="pool-actions">
                {entry.joined ? (
                  <Button variant="quiet" icon={Check} disabled>已加入</Button>
                ) : (
                  <Button variant="secondary" icon={CirclePlus}
                    busy={joiningUrl === entry.url}
                    disabled={Boolean(joiningUrl)}
                    onClick={() => void joinPool(entry)}>加入</Button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}

      {registrations.length > 0 && (
        <>
          <div className="directory-subhead">
            <h3>我的注册</h3>
            <span>{registrations.length} 条</span>
          </div>
          <div className="pool-list">
            {registrations.map((reg) => (
              <article key={reg.id} className="pool-row">
                <div className="pool-copy">
                  <div className="pool-title">
                    <strong>{reg.name}</strong>
                    <Badge label="已登记" tone="green" />
                  </div>
                  <span className="pool-url">{reg.url}</span>
                  <span className="pool-health">
                    目录 {reg.directoryUrl} · 注册于 {dateLabel(reg.registeredAt)}
                  </span>
                </div>
                <div className="pool-actions">
                  <Button variant="quiet" icon={Trash2} className="pool-delete"
                    onClick={() => setUnregistering(reg)}>注销</Button>
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      {editingConfig && (
        <DirectoryConfigModal
          config={config}
          onClose={() => setEditingConfig(false)}
          onSaved={async () => {
            setEditingConfig(false);
            flash?.('目录地址已保存。');
            await loadDirectory();
          }}
          onReset={async () => {
            setEditingConfig(false);
            flash?.('已恢复默认目录地址。');
            await loadDirectory();
          }}
        />
      )}
      {registering && (
        <RegisterPoolModal
          directoryUrl={config?.url}
          onClose={() => setRegistering(false)}
          onRegistered={async (result) => {
            setRegistering(false);
            flash?.('「' + (result?.pool?.name || '池子') + '」已收录到目录。');
            await loadDirectory();
          }}
        />
      )}
      {unregistering && (
        <UnregisterDialog
          registration={unregistering}
          onClose={() => setUnregistering(null)}
          onUnregistered={async () => {
            setUnregistering(null);
            flash?.('已从目录注销。');
            await loadDirectory();
          }}
        />
      )}
    </section>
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
    <div className="pools-layers">
      <DirectorySection poolsCount={pools.length} refresh={refresh} flash={flash} />
      <section className="panel pools-panel">
        <div className="panel-heading">
          <div>
            <h2>我的池子</h2>
            <p>手动填写或从上方目录加入的池子。当前选中的池子优先于环境变量配置；密钥只加密保存在本机。</p>
          </div>
          <Button icon={CirclePlus} onClick={() => setEditor({})}>添加池子</Button>
        </div>
        {error && <div className="panel-note"><Notice message={error} /></div>}
        {!pools.length ? (
          <>
            <EmptyState icon={CirclePlus} title="还没有添加池子"
              description="填写共享池的网址或从上方公开池目录一键加入，配置密钥后即可搜索、发布和接收对接消息。仍可通过环境变量配置池子。"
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
    </div>
  );
}
