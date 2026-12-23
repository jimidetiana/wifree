import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../core/index.js';

const emptyInbox = { self: null, contacts: [], incoming: new Map(), error: '' };
const readKey = (id) => 'agent-desk-exchange-read:' + id;

function readPositions(id) {
  try {
    const saved = JSON.parse(localStorage.getItem(readKey(id)) ?? '{}');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

async function checkMessages(contact, self, previous, readAfter, signal) {
  let after = Math.max(previous?.after ?? 0, readAfter);
  const ids = previous?.ids.filter((id) => id > readAfter) ?? [];
  let page;
  do {
    page = await api('exchange/contacts/' + contact.id + '/messages?after=' + after, { signal });
    for (const item of page.items) {
      if (item.senderId !== self.id) ids.push(item.id);
    }
    after = page.nextAfter;
  } while (page.hasMore);
  return { after, ids };
}

export function useExchangeInbox(enabled, poolId = null, poolUpdatedAt = null) {
  const [snapshot, setSnapshot] = useState(emptyInbox);
  const [reads, setReads] = useState({});
  const readRef = useRef({});
  const contactVersion = useRef(0);

  useEffect(() => {
    // 切换当前池后从空身份重新拉取，避免把上一个池的联系人和未读数带过来。
    setSnapshot(emptyInbox);
    if (!enabled) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const incoming = new Map();
    let self;
    let timer;

    function syncReads(event) {
      if (self && event.key === readKey(self.id)) {
        readRef.current = readPositions(self.id);
        setReads(readRef.current);
      }
    }

    async function poll() {
      try {
        if (!self) {
          const session = await api('exchange', { signal });
          if (signal.aborted || !session.enabled) return;
          self = session.self;
          readRef.current = readPositions(self.id);
          setReads(readRef.current);
          setSnapshot({ ...emptyInbox, self });
        }
        const version = contactVersion.current;
        const contacts = await api('exchange/contacts', { signal });
        if (signal.aborted) return;
        setSnapshot((current) => version === contactVersion.current ? { ...current, contacts } : current);
        const results = await Promise.allSettled(contacts.filter((contact) => contact.acceptedAt != null).map(async (contact) => {
          const readAfter = readRef.current[contact.id]?.after ?? 0;
          incoming.set(contact.id, await checkMessages(contact, self, incoming.get(contact.id), readAfter, signal));
        }));
        if (!signal.aborted) {
          const error = results.find((result) => result.status === 'rejected')?.reason.message ?? '';
          setSnapshot((current) => ({ ...current, incoming: new Map(incoming), error }));
        }
      } catch (failure) {
        if (!signal.aborted) setSnapshot((current) => ({ ...current, error: failure.message }));
      } finally {
        if (!signal.aborted) timer = setTimeout(poll, 3500);
      }
    }

    window.addEventListener('storage', syncReads);
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('storage', syncReads);
    };
  }, [enabled, poolId, poolUpdatedAt]);

  const self = enabled ? snapshot.self : null;
  const selfId = self?.id;
  const markRead = useCallback((contact, after) => {
    if (!selfId) return;
    const previous = readRef.current[contact.id] ?? {};
    const accepted = Boolean(previous.accepted || contact.acceptedAt != null);
    const cursor = Math.max(previous.after ?? 0, after);
    if (previous.opened && previous.accepted === accepted && previous.after === cursor) return;
    readRef.current = { ...readRef.current, [contact.id]: { opened: true, accepted, after: cursor } };
    try {
      localStorage.setItem(readKey(selfId), JSON.stringify(readRef.current));
    } catch {
      // In-memory read positions still work if storage is unavailable.
    }
    setReads(readRef.current);
  }, [selfId]);

  function update(contact) {
    contactVersion.current += 1;
    setSnapshot((current) => ({
      ...current,
      contacts: current.contacts.some(({ id }) => id === contact.id)
        ? current.contacts.map((item) => item.id === contact.id ? contact : item) : [...current.contacts, contact],
    }));
  }

  const counts = new Map();
  let unread = 0;
  if (self) {
    for (const contact of snapshot.contacts) {
      const position = reads[contact.id] ?? {};
      const incoming = contact.direction === 'received' || contact.publisher.id === selfId;
      const hasNotice = incoming ? !position.opened && contact.status !== 'expired' : contact.acceptedAt != null && !position.accepted;
      const messages = snapshot.incoming.get(contact.id)?.ids ?? [];
      const count = Number(hasNotice) + messages.filter((id) => id > (position.after ?? 0)).length;
      counts.set(contact.id, count);
      unread += count;
    }
  }
  return { enabled, self, contacts: snapshot.contacts, error: enabled ? snapshot.error : '', counts, unread, update, markRead };
}
