import { useCallback, useEffect, useState } from 'react';
import { ClipboardCheck, Mail, RefreshCw } from 'lucide-react';
import { personalModules } from '@wifree/shared/personal.js';
import { api } from '../core/index.js';
import { Badge, Button, CopyButton, dateLabel, EmptyState, Notice } from '../core/index.js';

const reconcileStates = {
  published: { label: '已发布', tone: 'green' },
  missing: { label: '已消失待重发', tone: 'red' },
  solved_pending: { label: '已解决待取消', tone: 'peach' },
  solved_done: { label: '已解决（池中已无）', tone: 'neutral' },
  pending_verification: { label: '待核对归属', tone: 'neutral' },
  unverified: { label: '池未连接', tone: 'neutral' },
};

const poolStatuses = {
  open: '开放', locked: '已锁定', completed: '已完成',
  withdrawn: '已撤回', expired: '已过期', missing: '查不到',
  unknown: '待核对', unconnected: '未连接', error: '读取失败',
};

function ReconcilePanel() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (signal) => {
    try {
      const result = await api('pool-reconcile', { signal });
      setData(result);
      setError('');
    } catch (failure) {
      if (failure.name !== 'AbortError') setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const entries = data?.entries ?? [];
  // 本地已解决标记不会写入插件期望清单；有差异时明确提示，避免误以为会自动取消。
  const localOnlySolved = entries.filter((entry) => entry.localSolved && !entry.solved).length;
  return (
    <section className="panel reconcile-panel">
      <div className="panel-heading">
        <div>
          <h2>对账状态（只读）</h2>
          <p>按本地期望清单与池中发布状态比对；实际重发/取消由池插件守护执行。</p>
        </div>
        <Button icon={RefreshCw} variant="quiet" onClick={() => void load()}>刷新</Button>
      </div>
      {loading && <p className="muted panel-note" role="status">正在读取对账状态…</p>}
      {error && <div className="panel-note"><Notice message={error} /></div>}
      {!error && data && !data.connected && (
        <div className="panel-note">
          <Notice message="尚未连接共享后台，无法比对池中发布状态。" />
        </div>
      )}
      {!error && data?.connected && data.error && (
        <div className="panel-note"><Notice message={'无法比对池中发布状态：' + data.error} /></div>
      )}
      {!error && data?.connected && !data.error && entries.length === 0 && (
        <EmptyState icon={ClipboardCheck} title="期望清单里还没有可对账的发布"
          description="插件发布后会自动登记到本机期望清单。已解决/未解决标记只在本地，不会自动写入清单。" compact />
      )}
      {!error && entries.length > 0 && (
        <div className="reconcile-list">
          {entries.map((entry) => {
            const state = reconcileStates[entry.state] ?? { label: '无法判断', tone: 'neutral' };
            return (
              <article className="reconcile-row" key={entry.source + ':' + (entry.poolId ?? '') + ':' + (entry.publicationId ?? entry.localId ?? entry.title)}>
                <div className="reconcile-copy">
                  <strong>{entry.title}</strong>
                  <small>
                    {personalModules[entry.kind]?.singular ?? entry.kind ?? '条目'}
                    {(entry.poolName || entry.poolId) ? ' · 池：' + (entry.poolName || entry.poolId) : ''}
                    {' · 池中：'}{poolStatuses[entry.poolStatus] ?? entry.poolStatus}
                    {entry.localSolved ? ' · 本地已标记已解决' : ''}
                  </small>
                </div>
                <Badge label={state.label} tone={state.tone} />
              </article>
            );
          })}
        </div>
      )}
      {!error && localOnlySolved > 0 && (
        <p className="page-note">
          有 {localOnlySolved} 条本地已标记已解决，但插件期望清单仍未标记；本页只读，不会自动取消池中发布。
          请在池插件/智能体中用「标记已解决」登记。
        </p>
      )}
      {!error && data?.unregistered > 0 && (
        <p className="page-note">另有 {data.unregistered} 条本地已发布条目未登记期望清单，暂不参与比对。</p>
      )}
      {data?.desiredStatePath && <p className="page-note">期望清单：<code>{data.desiredStatePath}</code></p>}
    </section>
  );
}

function OutboxPanel() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(null);

  const load = useCallback(async (signal) => {
    try {
      const result = await api('pool-outbox', { signal });
      setData(result);
      setError('');
    } catch (failure) {
      if (failure.name !== 'AbortError') setError(failure.message);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const items = data?.items ?? [];
  return (
    <section className="panel outbox-panel">
      <div className="panel-heading">
        <div>
          <h2>邮箱发件队列（只读）</h2>
          <p>插件对邮箱联系人的回复会先写入本机队列；真实 SMTP 未接，不会自动发送。</p>
        </div>
        <Button icon={RefreshCw} variant="quiet" onClick={() => void load()}>刷新</Button>
      </div>
      {error && <div className="panel-note"><Notice message={error} /></div>}
      {!error && data?.note && <p className="page-note">{data.note}</p>}
      {!error && data && !data.exists && (
        <EmptyState icon={Mail} title="还没有待发邮件"
          description="队列文件不存在。插件生成邮箱回复后会在本机写入 pool-outbox.jsonl。"
          compact />
      )}
      {!error && data?.exists && items.length === 0 && (
        <EmptyState icon={Mail} title="发件队列是空的" description="目前没有待发送的邮件。" compact />
      )}
      {items.map((item, index) => {
        const key = (item.createdAt ?? '') + ':' + index;
        const isOpen = expanded === key;
        return (
          <article className={'outbox-item' + (isOpen ? ' open' : '')} key={key}>
            <button type="button" className="outbox-head" aria-expanded={isOpen}
              onClick={() => setExpanded(isOpen ? null : key)}>
              <span className="outbox-copy">
                <strong>{item.subject || '（无主题）'}</strong>
                <small>{item.to || '（无收件人）'} · {item.createdAt ? dateLabel(Date.parse(item.createdAt)) : '时间未知'}</small>
              </span>
              <Badge label="待发送 · SMTP 未接" tone="neutral" />
            </button>
            {isOpen && (
              <div className="outbox-detail">
                <p className="muted">{item.note || '真实 SMTP 未接：这条邮件只在本地队列中，未发送。'}</p>
                <pre>{item.body || '（无正文）'}</pre>
                <div className="agent-inbox-actions">
                  <CopyButton value={item.body || ''} label="复制正文" />
                </div>
              </div>
            )}
          </article>
        );
      })}
      {data?.truncated && <p className="page-note">队列较大，只显示最近 200 条。</p>}
      {data?.malformed > 0 && <p className="page-note">忽略了 {data.malformed} 行无法解析的内容。</p>}
      {data?.path && <p className="page-note">队列文件：<code>{data.path}</code></p>}
    </section>
  );
}

export function PoolStatusPanel() {
  return (
    <div className="pool-status-panel">
      <ReconcilePanel />
      <OutboxPanel />
    </div>
  );
}
