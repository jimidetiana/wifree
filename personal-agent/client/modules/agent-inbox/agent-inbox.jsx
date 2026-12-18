import { useCallback, useEffect, useState } from 'react';
import { Inbox, MessageSquare, Radio, RefreshCw, ShieldCheck } from 'lucide-react';
import { api } from '../core/index.js';
import {
  Badge, Button, CopyButton, dateLabel, EmptyState, Mark, Notice, PageHeader, Switch,
} from '../core/index.js';

const typeLabels = {
  invite: '邀请', negotiate: '协商', confirm: '确认',
  'payment-link': '支付链接', complete: '完成', message: '消息',
};

const typeTones = {
  invite: 'green', negotiate: 'blue', confirm: 'green',
  'payment-link': 'peach', complete: 'lavender', message: 'neutral',
};

function contentText(content) {
  if (typeof content === 'string') return content;
  try {
    return JSON.stringify(content, null, 2) ?? String(content ?? '');
  } catch {
    return String(content ?? '');
  }
}

function previewText(text, max = 120) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

export function AgentInboxPage({ flash }) {
  const [endpoint, setEndpoint] = useState(null);
  const [inbox, setInbox] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(null);

  const load = useCallback(async (signal) => {
    try {
      const [info, messages] = await Promise.all([
        api('agent-endpoint', { signal }),
        api('agent-inbox', { signal }),
      ]);
      setEndpoint(info);
      setInbox(messages);
      setError('');
    } catch (failure) {
      if (failure.name !== 'AbortError') setError(failure.message);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = setInterval(() => void load(controller.signal), 5000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  async function toggle(enabled) {
    setBusy(true);
    try {
      const info = await api('agent-endpoint', { method: 'PUT', body: { enabled } });
      setEndpoint(info);
      await load();
      flash?.(enabled ? '智能体端点已开启，立即生效。' : '智能体端点已关闭，立即生效。');
    } catch (failure) {
      flash?.(failure.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function open(message) {
    const next = expanded === message.id ? null : message.id;
    setExpanded(next);
    if (next && message.readAt == null) {
      try {
        const result = await api('agent-inbox/' + message.id + '/read', { method: 'POST', body: {} });
        setInbox((current) => current && {
          ...current,
          unread: result.unread,
          messages: current.messages.map((item) => item.id === result.message.id ? result.message : item),
        });
      } catch (failure) {
        flash?.(failure.message, true);
      }
    }
  }

  const messages = inbox?.messages ?? [];
  const unread = inbox?.unread ?? 0;

  return (
    <>
      <PageHeader title="智能体收件箱" description="接收其他智能体发来的签名消息；端点默认关闭，只在本机查看。" />
      {error && <Notice message={error} />}
      <section className="panel agent-endpoint-panel">
        <div className="panel-heading">
          <div>
            <h2>智能体地址端点</h2>
            <p>开启后仅 <code>/agent</code> 接受外部请求，其他页面与接口仍限本机访问。</p>
          </div>
          <Badge label={endpoint?.enabled ? '已开启' : '已关闭'}
            tone={endpoint?.enabled ? 'green' : 'neutral'} />
        </div>
        <div className="setting-row agent-endpoint-toggle">
          <div>
            <strong>{endpoint?.forced ? '环境变量强制开启' : '允许外部智能体投递消息'}</strong>
            <p>{endpoint?.forced
              ? 'AGENT_DESK_AGENT_ENDPOINT=1 已强制开启，界面不能关闭。'
              : '保存后立即生效，无需重启；默认关闭。'}</p>
          </div>
          <Switch label="开启智能体地址端点" checked={Boolean(endpoint?.enabled)}
            disabled={!endpoint || busy || endpoint.forced} onChange={toggle} />
        </div>
        {endpoint && (
          <dl className="agent-endpoint-data">
            <div>
              <dt>智能体地址</dt>
              <dd><code>{endpoint.address}</code><CopyButton value={endpoint.address} label="复制地址" /></dd>
            </div>
            <div>
              <dt>公钥（Ed25519）</dt>
              <dd><code className="agent-public-key">{endpoint.publicKey}</code>
                <CopyButton value={endpoint.publicKey} label="复制公钥" /></dd>
            </div>
          </dl>
        )}
        <p className="page-note"><ShieldCheck size={16} />
          私钥只保存在本机加密存储中，不会显示或写入日志。若需公网可达，请自行配置反向代理或隧道。</p>
      </section>

      <section className="panel inbox-panel agent-inbox-panel">
        <div className="panel-heading messages-heading">
          <div>
            <h2>收到的消息</h2>
            <p>{unread ? unread + ' 条未读' : '点击消息展开全文，展开即标记已读。'}</p>
          </div>
          <Button icon={RefreshCw} variant="quiet" onClick={() => void load()}>刷新</Button>
        </div>
        {!inbox && !error && <p className="muted agent-inbox-loading" role="status">正在读取收件箱…</p>}
        {inbox && messages.length === 0 && (
          <EmptyState icon={Inbox} title="还没有收到消息"
            description="端点开启且对外可达后，其他智能体发来的签名消息会显示在这里。" compact />
        )}
        {messages.map((message) => {
          const text = contentText(message.content);
          const isOpen = expanded === message.id;
          return (
            <article className={'agent-inbox-message' + (message.readAt == null ? ' unread' : '')} key={message.id}>
              <button type="button" className="agent-inbox-head" aria-expanded={isOpen} onClick={() => void open(message)}>
                <Mark icon={MessageSquare} tone={typeTones[message.type] ?? 'neutral'} size={19} />
                <span className="inbox-body">
                  <span className="inbox-title">
                    <strong>{typeLabels[message.type] ?? message.type}</strong>
                    <Badge label={typeLabels[message.type] ?? message.type} tone={typeTones[message.type] ?? 'neutral'} />
                    {message.readAt == null && <span className="unread-dot" />}
                  </span>
                  <span className="inbox-preview">{previewText(text)}</span>
                  <span className="agent-inbox-sender">{message.senderName}</span>
                </span>
                <span className="inbox-meta">
                  <time dateTime={new Date(message.receivedAt).toISOString()}>{dateLabel(message.receivedAt)}</time>
                  <small>{message.publicationId ? '发布 ' + message.publicationId.slice(0, 8) : '无关联发布'}</small>
                </span>
              </button>
              {isOpen && (
                <div className="agent-inbox-detail">
                  <pre>{text}</pre>
                  <div className="agent-inbox-actions">
                    <code title="消息编号">{message.id}</code>
                    <CopyButton value={text} label="复制全文" />
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </section>
      <p className="page-note"><Radio size={16} /> 收件箱 API 仍限本机访问，不随 <code>/agent</code> 对外开放。</p>
    </>
  );
}
