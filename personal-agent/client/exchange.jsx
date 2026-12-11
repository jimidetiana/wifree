import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Handshake, Mail, Search, Send } from 'lucide-react';
import { exchangeMessageLimit } from '@wifree/shared/exchange.js';
import { formatCents, personalModules } from '@wifree/shared/personal.js';
import { api } from './api.js';
import { EditorFooter, useAction } from './editors.jsx';
import { Badge, Button, dateLabel, EmptyState, Field, Modal, Notice, PageHeader } from './ui.jsx';

function PublicationsPanel({ self, contacts, invite, openContact }) {
  const [keyword, setKeyword] = useState('');
  const [request, setRequest] = useState({ keyword: '' });
  const [page, setPage] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ q: request.keyword, limit: '12' });
    if (request.cursor) query.set('cursor', request.cursor);
    setPage(null);
    setError('');
    api('exchange/publications?' + query, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setPage(result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [request]);

  const existing = new Map(contacts.filter(({ requester }) => requester.id === self.id)
    .map((contact) => [contact.publicationId, contact]));

  return (
    <section className="panel exchange-panel">
      <div className="panel-heading"><h2>共享发布</h2></div>
      <form className="exchange-search" onSubmit={(event) => {
        event.preventDefault();
        setRequest({ keyword: keyword.trim() });
      }}>
        <label className="personal-search">
          <Search size={17} aria-hidden="true" />
          <input type="search" aria-label="搜索共享发布" placeholder="搜索商品、需求或服务" maxLength={200}
            value={keyword} onChange={(event) => setKeyword(event.target.value)} />
        </label>
        <Button type="submit" variant="secondary">搜索</Button>
      </form>
      {error && <Notice message={error} />}
      {!page && !error && <p className="exchange-empty muted" role="status">正在读取发布…</p>}
      {page?.items.length === 0 && <EmptyState icon={Search} title="未找到共享发布" compact />}
      {page?.items.map((task) => {
        const { kind, item } = task.publication;
        const current = existing.get(task.id);
        const price = item.details?.priceCents;
        return (
          <article key={task.id} className="exchange-publication">
            <div className="exchange-row">
              <h3>{task.title}</h3>
              <Badge label={personalModules[kind].singular} tone="neutral" />
            </div>
            <p className="muted">{task.publisher.name} · {dateLabel(task.createdAt)}{price != null && ' · ' + formatCents(price) + ' 元'}</p>
            {item.description && <p className="exchange-description">{item.description}</p>}
            {task.publisher.id === self.id ? <Badge label="我发布的" tone="green" />
              : current ? <Button variant="secondary" icon={ArrowRight} onClick={() => openContact(current)}>查看对接</Button>
                : <Button variant="secondary" icon={Mail} onClick={() => invite(task)}>联系发布者</Button>}
          </article>
        );
      })}
      {(request.cursor || page?.nextCursor) && (
        <div className="exchange-pagination">
          {request.cursor && <Button variant="quiet" onClick={() => setRequest({ keyword: request.keyword })}>回到第一页</Button>}
          {page?.nextCursor && <Button variant="secondary" onClick={() => setRequest({ ...request, cursor: page.nextCursor })}>下一页</Button>}
        </div>
      )}
    </section>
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
          <Field label="联系留言" hint="发布者同意后，双方可以继续聊天。">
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

function ContactDialog({ initial, self, onClose, onUpdated }) {
  const [contact, setContact] = useState(initial);
  const [messages, setMessages] = useState([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const { busy, feedback, perform } = useAction();
  const clientMessageId = useRef(null);
  const thread = useRef(null);
  const resource = 'exchange/contacts/' + initial.id;
  const isPublisher = contact.publisher.id === self.id;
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
    if (thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [messages.length]);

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
          <Badge label={accepted ? '已同意' : '待发布者同意'} tone={accepted ? 'green' : 'neutral'} />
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
      {accepted ? (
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

function ConnectedExchange({ self }) {
  const [contacts, setContacts] = useState([]);
  const [error, setError] = useState('');
  const [invitation, setInvitation] = useState(null);
  const [selected, setSelected] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function poll() {
      try {
        const items = await api('exchange/contacts', { signal: controller.signal });
        if (controller.signal.aborted) return;
        setContacts(items);
        setError('');
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.message);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 2200);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);

  function update(contact) {
    setContacts((current) => current.some(({ id }) => id === contact.id)
      ? current.map((item) => item.id === contact.id ? contact : item) : [...current, contact]);
  }

  return (
    <>
      <div className="exchange-grid">
        <PublicationsPanel self={self} contacts={contacts} invite={setInvitation} openContact={setSelected} />
        <section className="panel exchange-panel">
          <div className="panel-heading"><h2>联系与消息</h2></div>
          <Notice message={error} />
          {!contacts.length && !error && <EmptyState icon={Mail} title="暂无联系请求" compact />}
          {contacts.map((contact) => {
            const incoming = contact.publisher.id === self.id;
            return (
              <button type="button" className="exchange-contact" key={contact.id} onClick={() => setSelected(contact)}>
                <span><strong>{contact.title}</strong><small>{incoming ? contact.requester.name + ' 发来请求' : '发给 ' + contact.publisher.name} · {dateLabel(contact.createdAt)}</small></span>
                <Badge label={contact.acceptedAt == null ? '待同意' : '已同意'} tone={contact.acceptedAt == null ? 'neutral' : 'green'} />
              </button>
            );
          })}
        </section>
      </div>
      {invitation && <InviteDialog publication={invitation} onClose={() => setInvitation(null)} onInvited={(contact) => {
        update(contact);
        setInvitation(null);
        setSelected(contact);
      }} />}
      {selected && <ContactDialog key={selected.id} initial={selected} self={self} onUpdated={update} onClose={() => setSelected(null)} />}
    </>
  );
}

export function ExchangePage() {
  const [session, setSession] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    api('exchange', { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setSession(result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [attempt]);

  return (
    <>
      <PageHeader title="Agent 对接" description={session?.enabled ? '当前客户端 ' + session.self.name : undefined}>
        {error && <Button variant="secondary" onClick={() => setAttempt(attempt + 1)}>重试</Button>}
      </PageHeader>
      <Notice message={error} />
      {!session && !error && <p className="muted" role="status">正在连接共享需求后台…</p>}
      {session && !session.enabled && (
        <section className="panel">
          <EmptyState icon={Handshake} title="尚未连接共享需求后台"
            description="为客户端配置同一个后台地址后，即可查找发布和接收联系请求。" />
        </section>
      )}
      {session?.enabled && <ConnectedExchange self={session.self} />}
    </>
  );
}
