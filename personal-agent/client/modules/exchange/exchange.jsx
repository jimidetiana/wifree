import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronDown, Handshake, Mail, Search, Send } from 'lucide-react';
import { exchangeMessageLimit } from '@wifree/shared/exchange.js';
import { formatCents, personalModules } from '@wifree/shared/personal.js';
import { formatSpacetimeWindow, spacetimeLocationLabel } from '@wifree/shared/spacetime.js';
import { api } from '../core/index.js';
import { EditorFooter, useAction } from '../core/index.js';
import { PoolsPanel } from '../pools/index.js';
import { PoolStatusPanel } from './reconcile.jsx';
import { NegotiationPanel } from './negotiation.jsx';
import { Badge, Button, dateLabel, EmptyState, Field, Modal, Notice, PageHeader, SectionTabs, UnreadCount } from '../core/index.js';

export const poolTabs = [
  { id: 'publications', label: '共享条目' },
  { id: 'messages', label: '定向联系' },
  { id: 'negotiation', label: '需求协商' },
  { id: 'reconcile', label: '对账与发件' },
];

function publicationQuery(form) {
  const values = new FormData(form);
  const query = new URLSearchParams();
  const keyword = values.get('q').trim();
  if (keyword) query.set('q', keyword);
  for (const key of ['from', 'to']) {
    const value = values.get(key);
    if (value) query.set(key, Date.parse(value));
  }
  if (query.has('from') && query.has('to') && Number(query.get('from')) > Number(query.get('to'))) {
    throw new Error('起始时间不能晚于结束时间。');
  }
  for (const key of ['region', 'lat', 'lng', 'radiusKm']) {
    const value = values.get(key);
    if (value) query.set(key, value);
  }
  const distanceInputs = ['lat', 'lng', 'radiusKm'].filter((key) => query.has(key)).length;
  if (distanceInputs && distanceInputs !== 3) throw new Error('按距离筛选时，请同时填写经度、纬度和半径。');
  return query.toString();
}

const publicationTypes = [
  { value: '', label: '全部' },
  { value: 'needs', label: '需求' },
  { value: 'abilities', label: '能力' },
  { value: 'products', label: '商品' },
];

function PublicationsPanel({ self, contacts, invite, openContact }) {
  const [type, setType] = useState('');
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [spacetimeOpen, setSpacetimeOpen] = useState(false);
  const kinds = type === 'abilities' ? ['skills', 'services'] : [type];
  const existing = new Map(contacts.filter((c) => c.direction === 'sent' || c.requester.id === self.id)
    .map((contact) => [contact.publicationId, contact]));

  function apply(event) {
    event.preventDefault();
    try {
      setQuery(publicationQuery(event.currentTarget));
      setError('');
    } catch (failure) {
      setError(failure.message);
    }
  }

  return (
    <section className="panel exchange-panel">
      <form className="exchange-search" onSubmit={apply} onReset={() => { setType(''); setQuery(''); setError(''); }}>
        <div className="exchange-search-row">
          <label className="personal-search">
            <Search size={17} aria-hidden="true" />
            <input type="search" name="q" aria-label="搜索共享条目" placeholder="搜索需求、能力或商品" maxLength={200} />
          </label>
          <div className="exchange-type-group" role="group" aria-label="共享条目类型">
            {publicationTypes.map((item) => (
              <button
                key={item.value || 'all'}
                type="button"
                className={'exchange-type-pill' + (type === item.value ? ' active' : '')}
                aria-pressed={type === item.value}
                onClick={() => setType(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <Button type="submit" variant="secondary">筛选</Button>
          <Button
            type="button"
            variant="secondary"
            className={'exchange-spacetime-toggle' + (spacetimeOpen ? ' open' : '')}
            aria-expanded={spacetimeOpen}
            aria-controls="exchange-spacetime-panel"
            onClick={() => setSpacetimeOpen((open) => !open)}
          >
            时空筛选
            <ChevronDown size={15} aria-hidden="true" />
          </Button>
        </div>
        <div
          id="exchange-spacetime-panel"
          className="exchange-spacetime"
          hidden={!spacetimeOpen}
          onInvalidCapture={(event) => {
            event.currentTarget.hidden = false;
            setSpacetimeOpen(true);
          }}
        >
          <div className="exchange-spacetime-head">
            <p className="field-hint">时间按本机时区填写，可只填一端。按距离筛选时须同时填写经纬度和半径。</p>
            <Button className="exchange-reset" type="reset" variant="quiet">重置筛选</Button>
          </div>
          <div className="field-grid spacetime-grid">
            <Field label="起始时间"><input name="from" type="datetime-local" step="any" /></Field>
            <Field label="结束时间"><input name="to" type="datetime-local" step="any" /></Field>
            <Field label="区域编码前缀"><input name="region" inputMode="numeric" pattern="[0-9]{2,12}" maxLength={12} placeholder="例如 3301" /></Field>
            <Field label="纬度"><input name="lat" type="number" min={-90} max={90} step="any" /></Field>
            <Field label="经度"><input name="lng" type="number" min={-180} max={180} step="any" /></Field>
            <Field label="半径（公里）"><input name="radiusKm" type="number" min={0.1} max={500} step="any" /></Field>
          </div>
        </div>
        <Notice message={error} />
      </form>
      {kinds.map((kind) => <PublicationResults key={kind + ':' + query} {...{ kind, query, self, existing, invite, openContact }}
        groupTitle={type === 'abilities' ? kind === 'skills' ? '特长' : '服务' : undefined} />)}
    </section>
  );
}

function PublicationResults({ kind, query, groupTitle, self, existing, invite, openContact }) {
  const [request, setRequest] = useState({});
  const [page, setPage] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams(query);
    params.set('limit', '12');
    if (kind) params.set('kind', kind);
    if (request.cursor) params.set('cursor', request.cursor);
    setPage(null);
    setError('');
    api('exchange/publications?' + params, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setPage(result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [kind, query, request]);

  return (
    <div className="exchange-results">
      {groupTitle && <div className="panel-heading"><h2>{groupTitle}</h2></div>}
      {error && <div className="personal-feedback"><Notice message={error} />
        <Button variant="secondary" onClick={() => setRequest({ ...request })}>重试</Button>
      </div>}
      {!page && !error && <p className="exchange-empty muted" role="status">正在读取共享条目…</p>}
      {page?.items.length === 0 && <EmptyState icon={Search} title="没有匹配的共享条目" compact />}
      {page?.items.map((task) => {
        const { kind, item } = task.publication;
        const current = existing.get(task.id);
        const price = item.details?.priceCents ?? item.details?.budgetCents;
        const timeWindow = formatSpacetimeWindow(item.details?.spacetime);
        const place = spacetimeLocationLabel(item.details?.spacetime?.location);
        return (
          <article key={task.id} className="exchange-publication">
            <div className="exchange-row">
              <h3>{task.title}</h3>
              <Badge label={personalModules[kind].singular} tone="neutral" />
            </div>
            <p className="muted">{task.publisher.name} · {dateLabel(task.createdAt)}{price != null && ' · ' + formatCents(price) + ' 元'}</p>
            {(item.category || timeWindow || place) && <p className="muted">{[item.category, timeWindow, place].filter(Boolean).join(' · ')}</p>}
            {item.description && <p className="exchange-description">{item.description}</p>}
            {(task.isMine || task.publisher.id === self.id) ? (
              <span className="exchange-row">
                <Badge label="我发布的" tone="green" />
                {task.protocolVersion === 2 && <Button variant="quiet" onClick={async () => {
                  await api('exchange/publications/' + task.id + '/withdraw', { method: 'POST', body: {} });
                  setRequest({ ...request });
                }}>撤回</Button>}
              </span>
            ) : current ? <Button variant="secondary" icon={ArrowRight} onClick={() => openContact(current)}>查看对接</Button>
                : <Button variant="secondary" icon={Mail} onClick={() => invite(task)}>联系发布者</Button>}
          </article>
        );
      })}
      {(request.cursor || page?.nextCursor) && (
        <div className="exchange-pagination">
          {request.cursor && <Button variant="quiet" onClick={() => setRequest({})}>回到第一页</Button>}
          {page?.nextCursor && <Button variant="secondary" onClick={() => setRequest({ cursor: page.nextCursor })}>下一页</Button>}
        </div>
      )}
    </div>
  );
}

function InviteDialog({ publication, onClose, onInvited }) {
  const [message, setMessage] = useState('');
  const { busy, feedback, perform } = useAction();
  const close = () => { if (!busy) onClose(); };

  return (
    <Modal title="联系发布者" description={publication.title + ' · ' + publication.publisher.name} onClose={close}>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void perform('save', async () => {
          const result = await api('exchange/contacts', { method: 'POST', body: { publicationId: publication.id, message } });
          onInvited(result.contact);
        });
      }}>
        <div className="dialog-body fields">
          <Field label="联系留言" hint="附上你的个人信息卡；发布者选定后互换联系方式，直接对接。">
            <textarea required autoFocus rows={4} maxLength={exchangeMessageLimit} value={message}
              onChange={(event) => setMessage(event.target.value)} />
          </Field>
          <Notice {...feedback} />
        </div>
        <EditorFooter onClose={close} busy={busy} icon={Send} label="发送联系请求" />
      </form>
    </Modal>
  );
}

function mergeMessages(current, incoming) {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function ContactDialog({ initial, self, onClose, onUpdated, onRead }) {
  const [contact, setContact] = useState(initial);
  const [messages, setMessages] = useState([]);
  const [receivedThrough, setReceivedThrough] = useState(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const { busy, feedback, perform } = useAction();
  const clientMessageId = useRef(null);
  const thread = useRef(null);
  const resource = 'exchange/contacts/' + initial.id;
  const isPublisher = contact.direction === 'received' || contact.publisher.id === self.id;
  const accepted = contact.acceptedAt != null;
  const other = isPublisher ? contact.requester : contact.publisher;
  const close = () => { if (!busy) onClose(); };

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let nextAfter = 0;
    let timer;
    async function poll() {
      let delay = 1800;
      try {
        const current = await api(resource, options);
        if (options.signal.aborted) return;
        setContact((previous) => previous.acceptedAt != null ? previous : current);
        if (current.acceptedAt != null) {
          const page = await api(resource + '/messages?after=' + nextAfter, options);
          if (options.signal.aborted) return;
          if (page.items.length) setMessages((previous) => mergeMessages(previous, page.items));
          nextAfter = page.nextAfter;
          setReceivedThrough(nextAfter);
          if (page.hasMore) delay = 0;
        }
        setError('');
      } catch (failure) {
        if (!options.signal.aborted) setError(failure.message);
      } finally {
        if (!options.signal.aborted) timer = setTimeout(poll, delay);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [resource]);

  useEffect(() => {
    function markRead() {
      if (!document.hidden && document.hasFocus()) onRead(contact, receivedThrough);
    }
    markRead();
    window.addEventListener('focus', markRead);
    document.addEventListener('visibilitychange', markRead);
    return () => {
      window.removeEventListener('focus', markRead);
      document.removeEventListener('visibilitychange', markRead);
    };
  }, [contact, onRead, receivedThrough]);

  useEffect(() => {
    if (thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [messages.length]);

  function decline() {
    if (busy) return;
    void perform('decline', async () => {
      const updated = await api(resource + '/decline', { method: 'POST', body: {} });
      setContact(updated);
      onUpdated(updated);
    });
  }

  function accept() {
    if (busy) return;
    void perform('accept', async () => {
      const updated = await api(resource + '/accept', { method: 'POST', body: {} });
      setContact(updated);
      onUpdated(updated);
    });
  }

  function send(event) {
    event.preventDefault();
    if (!accepted || busy || !message.trim()) return;
    clientMessageId.current ??= crypto.randomUUID();
    void perform('send', async () => {
      const result = await api(resource + '/messages', {
        method: 'POST', body: { message, clientMessageId: clientMessageId.current },
      });
      setMessages((previous) => mergeMessages(previous, [result.message]));
      clientMessageId.current = null;
      setMessage('');
    });
  }

  return (
    <Modal title={contact.title} description={'与 ' + other.name + ' 的对接'} onClose={close}>
      <div className="dialog-body fields">
        <div className="exchange-row">
          <Badge label={contact.protocolVersion === 2
            ? ({ pending: '待选定', selected: '已选定', expired: '已失效' }[contact.status] ?? contact.status)
            : accepted ? '已同意' : '待发布者同意'} tone={accepted ? 'green' : 'neutral'} />
          <code className="exchange-id" title="对接 ID">{contact.id}</code>
        </div>
        <div className="exchange-thread" ref={thread} role="log" aria-label="对接消息">
          {[{ id: 0, senderId: contact.requester.id, message: contact.message, createdAt: contact.createdAt }, ...messages].map((item) => (
            <div className={'exchange-message' + (item.senderId === self.id ? ' exchange-message-self' : '')} key={item.id}>
              <p className="muted">{item.senderId === self.id ? '我' : other.name} · {dateLabel(item.createdAt)}</p>
              <p>{item.message}</p>
            </div>
          ))}
        </div>
        <Notice message={error} />
        <Notice {...feedback} />
      </div>
      {contact.protocolVersion === 2 ? (
        <div className="dialog-footer">
          <span className="muted">{accepted
            ? '已选定，联系方式已互换，请经邮箱/个人网站/智能体地址直接联系。'
            : contact.status === 'pending' && isPublisher ? '选定后互换联系方式并占用名额。' : '等待发布者选定。'}</span>
          <Button variant="quiet" onClick={close}>关闭</Button>
          {isPublisher && contact.status === 'pending' && <>
            <Button variant="quiet" busy={busy === 'decline'} disabled={Boolean(busy)} onClick={decline}>婉拒</Button>
            <Button icon={Check} busy={busy === 'accept'} disabled={Boolean(busy)} onClick={accept}>选定</Button>
          </>}
        </div>
      ) : accepted ? (
        <form className="dialog-footer exchange-composer" onSubmit={send}>
          <textarea aria-label="对接消息" placeholder="输入消息…" maxLength={exchangeMessageLimit} rows={2}
            value={message} disabled={Boolean(busy)} onChange={(event) => {
              clientMessageId.current = null;
              setMessage(event.target.value);
            }} />
          <Button type="submit" icon={Send} busy={busy === 'send'} disabled={Boolean(busy) || !message.trim()}>发送</Button>
        </form>
      ) : (
        <div className="dialog-footer">
          <Button variant="quiet" onClick={close}>关闭</Button>
          {isPublisher && <Button icon={Check} busy={busy === 'accept'} disabled={Boolean(busy)} onClick={accept}>同意联系</Button>}
        </div>
      )}
    </Modal>
  );
}

export function ExchangePage({ tab, inbox, unread, children, state, refresh, flash }) {
  const { enabled, self, contacts, error, counts, update, markRead } = inbox;
  const [invitation, setInvitation] = useState(null);
  const [selected, setSelected] = useState(null);
  const shared = tab === 'publications';
  const reconcileTab = tab === 'reconcile';
  const negotiationTab = tab === 'negotiation';

  // 切换当前池后关闭上一个池的对接/邀请弹窗，避免把旧联系人带进新池。
  useEffect(() => {
    setInvitation(null);
    setSelected(null);
  }, [state?.currentPoolId]);

  return (
    <>
      <PageHeader title="池子" description={self ? '当前客户端：' + self.name : '查找共享条目，与发布者对接。'} />
      <PoolsPanel state={state} refresh={refresh} flash={flash} />
      <div className="section-switcher">
        <SectionTabs section="pool" label="池子视图" active={tab} tabs={poolTabs} unreadTab="messages" unread={unread} />
      </div>
      <div className="pool-content">
        {error && <Notice message={error} />}
        {!self && !error && !reconcileTab && !negotiationTab && (enabled ? <p className="muted" role="status">正在连接共享后台…</p> : (
          <section className="panel">
            <EmptyState icon={Handshake} title="尚未连接共享池"
              description="先在上方填写池子网址和交换密钥，保存后即可查找发布和接收联系请求。" compact={!shared} />
          </section>
        ))}
        {reconcileTab && <PoolStatusPanel />}
        {negotiationTab && <NegotiationPanel />}
        {self && shared && <PublicationsPanel self={self} contacts={contacts} invite={setInvitation} openContact={setSelected} />}
        {self && !shared && !reconcileTab && !negotiationTab && (
          <section className="panel exchange-panel">
            <div className="panel-heading"><h2>定向联系</h2></div>
            {!contacts.length && <EmptyState icon={Mail} title="暂无联系请求" compact />}
            {contacts.map((contact) => {
              const incoming = contact.direction === 'received' || contact.publisher.id === self.id;
              return (
                <button type="button" className="exchange-contact" key={contact.id} onClick={() => setSelected(contact)}>
                  <span><strong>{contact.title}</strong><small>{incoming ? contact.requester.name + ' 发来请求' : '发给 ' + contact.publisher.name} · {dateLabel(contact.createdAt)}</small></span>
                  <span className="exchange-contact-status">
                    <Badge label={contact.protocolVersion === 2
                      ? ({ pending: '待选定', selected: '已选定', expired: '已失效' }[contact.status] ?? contact.status)
                      : contact.acceptedAt == null ? '待同意' : '已同意'} tone={contact.acceptedAt == null ? 'neutral' : 'green'} />
                    <UnreadCount count={counts.get(contact.id)} />
                  </span>
                </button>
              );
            })}
          </section>
        )}
        {!shared && !reconcileTab && !negotiationTab && children}
      </div>
      {self && invitation && <InviteDialog publication={invitation} onClose={() => setInvitation(null)} onInvited={(contact) => {
        update(contact);
        setInvitation(null);
        setSelected(contact);
      }} />}
      {self && selected && <ContactDialog key={selected.id} initial={selected} self={self} onUpdated={update}
        onRead={markRead} onClose={() => setSelected(null)} />}
    </>
  );
}
