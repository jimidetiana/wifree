import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mergeConversationSignal } from '@wifree/shared/negotiation.js';
import {
  contactTypesOf, hasRedactedContacts, poolRules, replyChannelFromContacts,
  sanitizeCard, sanitizeContacts, sanitizeSummary,
} from '@wifree/shared/pool-summary.js';

const schema = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS contacts (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    publicationId TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    publisherId TEXT NOT NULL,
    publisherName TEXT NOT NULL,
    requesterId TEXT NOT NULL,
    requesterName TEXT NOT NULL,
    message TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    acceptedAt INTEGER,
    UNIQUE(publicationId, requesterId)
  );
  CREATE INDEX IF NOT EXISTS contacts_by_publisher ON contacts(publisherId, sequence);
  CREATE INDEX IF NOT EXISTS contacts_by_requester ON contacts(requesterId, sequence);
  CREATE TABLE IF NOT EXISTS messages (
    sequence INTEGER PRIMARY KEY,
    contactId TEXT NOT NULL REFERENCES contacts(id),
    senderId TEXT NOT NULL,
    clientMessageId TEXT NOT NULL,
    message TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    UNIQUE(contactId, senderId, clientMessageId)
  );
  CREATE INDEX IF NOT EXISTS messages_by_contact ON messages(contactId, sequence);
  CREATE TABLE IF NOT EXISTS publications_v2 (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    publisherId TEXT NOT NULL,
    summaryJson TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    capacityMode TEXT NOT NULL,
    capacityTotal INTEGER,
    capacityRemaining INTEGER,
    expiresAt INTEGER NOT NULL,
    lockExpiresAt INTEGER,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS publications_v2_by_publisher ON publications_v2(publisherId, sequence);
  CREATE INDEX IF NOT EXISTS publications_v2_by_status ON publications_v2(status, sequence);
  CREATE TABLE IF NOT EXISTS invites_v2 (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    publicationId TEXT NOT NULL,
    publisherId TEXT NOT NULL,
    requesterId TEXT NOT NULL,
    cardJson TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    reason TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    UNIQUE(publicationId, requesterId)
  );
  CREATE INDEX IF NOT EXISTS invites_v2_by_publisher ON invites_v2(publisherId, sequence);
  CREATE INDEX IF NOT EXISTS invites_v2_by_requester ON invites_v2(requesterId, sequence);
`;

function viewContact(row) {
  if (!row) return null;
  const { sequence, publisherId, publisherName, requesterId, requesterName, ...contact } = row;
  return {
    ...contact,
    publisher: { id: publisherId, name: publisherName },
    requester: { id: requesterId, name: requesterName },
  };
}

const messageColumns = 'sequence AS id, senderId, message, createdAt';

export function createExchangeStore(filename, clock = Date.now) {
  const db = new DatabaseSync(filename);
  db.exec(schema);
  // 协商信号列（docs/need-conversation.md）：池只存参与者数/阶段/活动时间/
  // 未读哈希，消息原文永不进池。旧库 ALTER 兼容。
  const pubColumns = db.prepare('PRAGMA table_info(publications_v2)').all();
  if (!pubColumns.some(({ name }) => name === 'conversationJson')) {
    db.exec('ALTER TABLE publications_v2 ADD COLUMN conversationJson TEXT');
  }

  function existingContact(publicationId, requesterId) {
    return viewContact(db.prepare('SELECT * FROM contacts WHERE publicationId = ? AND requesterId = ?')
      .get(publicationId, requesterId));
  }

  return {
    close() {
      db.close();
    },
    contacts(actorId) {
      return db.prepare('SELECT * FROM contacts WHERE publisherId = ? OR requesterId = ? ORDER BY sequence')
        .all(actorId, actorId).map(viewContact);
    },
    contact(id, actorId) {
      return viewContact(db.prepare('SELECT * FROM contacts WHERE id = ? AND (publisherId = ? OR requesterId = ?)')
        .get(id, actorId, actorId));
    },
    existingContact,
    invite(task, requester, message) {
      const inserted = db.prepare(`
        INSERT INTO contacts (id, publicationId, kind, title, publisherId, publisherName, requesterId, requesterName, message, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(publicationId, requesterId) DO NOTHING RETURNING *
      `).get(randomUUID(), task.id, task.publication.kind, task.title, task.publisher.id, task.publisher.name,
        requester.id, requester.name, message, clock());
      return {
        created: Boolean(inserted),
        contact: viewContact(inserted) ?? existingContact(task.id, requester.id),
      };
    },
    accept(id, publisherId) {
      return viewContact(db.prepare(`
        UPDATE contacts SET acceptedAt = coalesce(acceptedAt, ?)
        WHERE id = ? AND publisherId = ? RETURNING *
      `).get(clock(), id, publisherId));
    },
    messages(contactId, after, limit) {
      return db.prepare('SELECT ' + messageColumns + ' FROM messages WHERE contactId = ? AND sequence > ? ORDER BY sequence LIMIT ?')
        .all(contactId, after, limit);
    },
    send(contactId, senderId, clientMessageId, message) {
      const inserted = db.prepare(`
        INSERT INTO messages (contactId, senderId, clientMessageId, message, createdAt)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(contactId, senderId, clientMessageId) DO NOTHING
        RETURNING ${messageColumns}
      `).get(contactId, senderId, clientMessageId, message, clock());
      const saved = inserted ?? db.prepare('SELECT ' + messageColumns +
        ' FROM messages WHERE contactId = ? AND senderId = ? AND clientMessageId = ?')
        .get(contactId, senderId, clientMessageId);
      return { created: Boolean(inserted), message: saved };
    },
    // ---- 池协议 v2：摘要 + 容量闸门（旧 contacts/messages 保留兼容）----
    v2: (() => {
      const { lockTimeoutHours, pendingInviteLimit } = poolRules();
      const lockTimeoutMs = lockTimeoutHours * 3600 * 1000;
      const viewPub = (row, revealContacts = false) => row && {
        id: row.id, status: row.status, summary: sanitizeSummary(JSON.parse(row.summaryJson), revealContacts),
        capacity: { mode: row.capacityMode, total: row.capacityTotal, remaining: row.capacityRemaining },
        conversation: row.conversationJson ? JSON.parse(row.conversationJson) : null,
        expiresAt: row.expiresAt, lockExpiresAt: row.lockExpiresAt,
        createdAt: row.createdAt, updatedAt: row.updatedAt, publisherId: row.publisherId,
      };
      const viewInvite = (row, { includeCounterpartReplyChannel = false, includeRequesterReplyChannel = true } = {}) => {
        if (!row) return row;
        const isSelected = row.status === 'selected';
        const pub = db.prepare('SELECT summaryJson FROM publications_v2 WHERE id=?').get(row.publicationId);
        const summary = pub ? JSON.parse(pub.summaryJson) : null;
        const allContacts = summary?.publisher?.contacts ?? [];
        const rawCard = JSON.parse(row.cardJson);
        const requesterReplyChannel = includeRequesterReplyChannel
          && row.status !== 'expired'
          && rawCard?.replyChannel?.type === 'agent'
          && rawCard.replyChannel.endpoint
          ? {
            type: 'agent',
            endpoint: rawCard.replyChannel.endpoint,
            ...(rawCard.replyChannel.publicKey ? { publicKey: rawCard.replyChannel.publicKey } : {}),
          }
          : null;
        const publisherReplyChannel = includeCounterpartReplyChannel && row.status !== 'expired'
          ? replyChannelFromContacts(allContacts)
          : null;
        return {
          id: row.id, publicationId: row.publicationId, status: row.status, reason: row.reason,
          publicationTitle: summary?.title ?? '', publisherName: summary?.publisher?.name ?? '',
          // 选定前一律剥离 email/agent 原文，只保留公开网站、contactTypes 与脱敏标记；旧数据读取时同样按阶段剥离。
          card: sanitizeCard(rawCard, isSelected), message: row.message,
          ...(requesterReplyChannel ? { replyChannel: requesterReplyChannel } : {}),
          // 选定前 counterpart 不给 email/agent 原文；协商专用 replyChannel（仅 agent）与 contacts[] 分离。
          counterpart: {
            name: summary?.publisher?.name ?? '',
            contacts: sanitizeContacts(allContacts, isSelected),
            contactTypes: summary?.publisher?.contactTypes ?? contactTypesOf(allContacts),
            contactsRedacted: hasRedactedContacts(allContacts, isSelected),
            ...(publisherReplyChannel ? { replyChannel: publisherReplyChannel } : {}),
          },
          createdAt: row.createdAt, updatedAt: row.updatedAt,
        };
      };
      const selectedCount = (publicationId) =>
        db.prepare("SELECT COUNT(*) AS n FROM invites_v2 WHERE publicationId=? AND status='selected'").get(publicationId).n;
      // 惰性 sweep：过期摘要、锁定超时释放名额（遵循 remaining = total - 已占用）。
      function sweep() {
        const now = clock();
        db.prepare("UPDATE publications_v2 SET status='expired', updatedAt=? WHERE status IN ('open','locked') AND expiresAt<=?")
          .run(now, now);
        const timedOut = db.prepare(
          "SELECT id, capacityMode, capacityTotal FROM publications_v2 WHERE status='locked' AND lockExpiresAt IS NOT NULL AND lockExpiresAt<=? AND expiresAt>?")
          .all(now, now);
        for (const pub of timedOut) {
          // 单接（single）锁定超时释放唯一占用名额；多接（multi）不重置已选定名额。
          if (pub.capacityMode === 'single') {
            db.prepare("UPDATE invites_v2 SET status='expired', reason='lock_timeout', updatedAt=? WHERE publicationId=? AND status='selected'")
              .run(now, pub.id);
          }
          let nextRemaining = null;
          let nextStatus = 'open';
          if (pub.capacityMode !== 'unlimited') {
            const occupied = selectedCount(pub.id);
            nextRemaining = Math.max(0, (pub.capacityTotal ?? 0) - occupied);
            nextStatus = nextRemaining > 0 ? 'open' : 'locked';
          }
          db.prepare('UPDATE publications_v2 SET status=?, capacityRemaining=?, lockExpiresAt=NULL, updatedAt=? WHERE id=?')
            .run(nextStatus, nextRemaining, now, pub.id);
        }
      }
      const getPub = (id) => db.prepare('SELECT * FROM publications_v2 WHERE id=?').get(id);
      return {
        sweep,
        publish(publisherId, summary, ttlSeconds) {
          sweep();
          const now = clock();
          const row = db.prepare(`INSERT INTO publications_v2
            (id, publisherId, summaryJson, status, capacityMode, capacityTotal, capacityRemaining, expiresAt, createdAt, updatedAt)
            VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?) RETURNING *`)
            .get(randomUUID(), publisherId, JSON.stringify(summary), summary.capacity.mode,
              summary.capacity.total, summary.capacity.total, now + ttlSeconds * 1000, now, now);
          return viewPub(row, false);
        },
        listOpen() {
          sweep();
          return db.prepare("SELECT * FROM publications_v2 WHERE status='open' ORDER BY sequence DESC")
            .all().map((row) => viewPub(row));
        },
        mine(publisherId) {
          sweep();
          return db.prepare('SELECT * FROM publications_v2 WHERE publisherId=? ORDER BY sequence DESC')
            .all(publisherId).map((row) => viewPub(row, false));
        },
        get(id) { sweep(); return viewPub(getPub(id)); },
        // 修改/撤回/改状态/选定邀请者：action 由路由层校验后传入。
        update(id, publisherId, action, payload = {}) {
          sweep();
          const now = clock();
          const tx = db.prepare('BEGIN IMMEDIATE');
          tx.run();
          try {
            const pub = getPub(id);
            if (!pub || pub.publisherId !== publisherId) { db.exec('ROLLBACK'); return { error: 'not_found' }; }
            if (action === 'modify') {
              if (pub.status !== 'open') { db.exec('ROLLBACK'); return { error: 'not_open' }; }
              const s = payload.summary;
              const occupied = selectedCount(id);
              let nextRemaining = null;
              let nextStatus = 'open';
              let nextLockExpiresAt = null;
              if (s.capacity.mode !== 'unlimited') {
                if (s.capacity.total < occupied) {
                  db.exec('ROLLBACK');
                  return { error: 'capacity_below_occupied' };
                }
                nextRemaining = s.capacity.total - occupied;
                if (nextRemaining === 0) {
                  nextStatus = 'locked';
                  nextLockExpiresAt = now + lockTimeoutMs;
                  db.prepare("UPDATE invites_v2 SET status='expired', reason='taken', updatedAt=? WHERE publicationId=? AND status='pending'")
                    .run(now, id);
                }
              }
              db.prepare(`UPDATE publications_v2 SET summaryJson=?, status=?, capacityMode=?, capacityTotal=?,
                capacityRemaining=?, lockExpiresAt=?, updatedAt=? WHERE id=?`)
                .run(JSON.stringify(s), nextStatus, s.capacity.mode, s.capacity.total, nextRemaining, nextLockExpiresAt, now, id);
            } else if (action === 'withdraw') {
              db.prepare("UPDATE publications_v2 SET status='withdrawn', updatedAt=? WHERE id=?").run(now, id);
              db.prepare("UPDATE invites_v2 SET status='expired', reason='withdrawn', updatedAt=? WHERE publicationId=? AND status='pending'")
                .run(now, id);
            } else if (action === 'complete') {
              db.prepare("UPDATE publications_v2 SET status='completed', lockExpiresAt=NULL, updatedAt=? WHERE id=?").run(now, id);
              db.prepare("UPDATE invites_v2 SET status='expired', reason='completed', updatedAt=? WHERE publicationId=? AND status='pending'")
                .run(now, id);
            } else if (action === 'reopen') {
              if (!['locked', 'withdrawn'].includes(pub.status) || pub.expiresAt <= now) {
                db.exec('ROLLBACK'); return { error: 'not_reopenable' };
              }
              let nextRemaining = null;
              if (pub.capacityMode !== 'unlimited') {
                const occupied = selectedCount(id);
                nextRemaining = Math.max(0, (pub.capacityTotal ?? 0) - occupied);
                if (nextRemaining === 0) {
                  db.exec('ROLLBACK'); return { error: 'no_capacity' };
                }
              }
              db.prepare("UPDATE publications_v2 SET status='open', capacityRemaining=?, lockExpiresAt=NULL, updatedAt=? WHERE id=?")
                .run(nextRemaining, now, id);
            } else if (action === 'decline') {
              const invite = db.prepare('SELECT * FROM invites_v2 WHERE id=? AND publicationId=? AND status=?')
                .get(payload.inviteId, id, 'pending');
              if (!invite) { db.exec('ROLLBACK'); return { error: 'invite_not_pending' }; }
              db.prepare("UPDATE invites_v2 SET status='expired', reason='declined', updatedAt=? WHERE id=?").run(now, invite.id);
            } else if (action === 'select') {
              if (pub.status !== 'open') { db.exec('ROLLBACK'); return { error: 'not_open' }; }
              const invite = db.prepare('SELECT * FROM invites_v2 WHERE id=? AND publicationId=? AND status=?')
                .get(payload.inviteId, id, 'pending');
              if (!invite) { db.exec('ROLLBACK'); return { error: 'invite_not_pending' }; }
              let remaining = pub.capacityRemaining;
              if (pub.capacityMode !== 'unlimited') {
                if (remaining == null || remaining <= 0) { db.exec('ROLLBACK'); return { error: 'no_capacity' }; }
                remaining -= 1;
              }
              db.prepare("UPDATE invites_v2 SET status='selected', updatedAt=? WHERE id=?").run(now, invite.id);
              const locked = pub.capacityMode !== 'unlimited' && remaining === 0;
              if (locked) {
                db.prepare("UPDATE invites_v2 SET status='expired', reason='taken', updatedAt=? WHERE publicationId=? AND status='pending'")
                  .run(now, id);
              }
              db.prepare('UPDATE publications_v2 SET status=?, capacityRemaining=?, lockExpiresAt=?, updatedAt=? WHERE id=?')
                .run(locked ? 'locked' : 'open', remaining, locked ? now + lockTimeoutMs : null, now, id);
            } else { db.exec('ROLLBACK'); return { error: 'bad_action' }; }
            let selectedInvite = null;
            if (action === 'select') {
              const row = db.prepare('SELECT * FROM invites_v2 WHERE id=?').get(payload.inviteId);
              selectedInvite = viewInvite(row, { includeRequesterReplyChannel: true });
            }
            db.exec('COMMIT');
            return { publication: viewPub(getPub(id), false), ...(selectedInvite ? { selectedInvite } : {}) };
          } catch (error) {
            try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
            throw error;
          }
        },
        invite(publicationId, requesterId, card, message) {
          sweep();
          const now = clock();
          const pub = getPub(publicationId);
          if (!pub || pub.status !== 'open') return { error: 'not_open' };
          if (pub.publisherId === requesterId) return { error: 'self' };
          const existing = db.prepare('SELECT * FROM invites_v2 WHERE publicationId=? AND requesterId=?')
            .get(publicationId, requesterId);
          if (existing) {
            return {
              created: false,
              invite: viewInvite(existing, { includeCounterpartReplyChannel: true, includeRequesterReplyChannel: false }),
            };
          }
          const pending = db.prepare("SELECT COUNT(*) AS n FROM invites_v2 WHERE publicationId=? AND status='pending'")
            .get(publicationId).n;
          if (pending >= pendingInviteLimit) return { error: 'invite_full' };
          const row = db.prepare(`INSERT INTO invites_v2
            (id, publicationId, publisherId, requesterId, cardJson, message, status, createdAt, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?) RETURNING *`)
            .get(randomUUID(), publicationId, pub.publisherId, requesterId, JSON.stringify(card), message, now, now);
          return {
            created: true,
            invite: viewInvite(row, { includeCounterpartReplyChannel: true, includeRequesterReplyChannel: false }),
          };
        },
        // conversation 信号：发布者或该发布邀请参与者可更新；只存白名单字段，单调版本递增，旧版本回放忽略。
        conversationSignal(id, actorId, signal) {
          sweep();
          const now = clock();
          const tx = db.prepare('BEGIN IMMEDIATE');
          tx.run();
          try {
            const pub = getPub(id);
            if (!pub) { db.exec('ROLLBACK'); return { error: 'not_found' }; }
            const isPublisher = pub.publisherId === actorId;
            const participant = isPublisher || db.prepare(
              'SELECT 1 AS ok FROM invites_v2 WHERE publicationId=? AND requesterId=?').get(id, actorId);
            if (!participant) { db.exec('ROLLBACK'); return { error: 'not_participant' }; }
            const current = pub.conversationJson ? JSON.parse(pub.conversationJson) : null;
            const merged = mergeConversationSignal(current, signal, { isPublisher });
            if (merged.ignored) {
              db.exec('COMMIT');
              return { conversation: merged.signal, ignored: true, reason: merged.reason };
            }
            db.prepare('UPDATE publications_v2 SET conversationJson=?, updatedAt=? WHERE id=?')
              .run(JSON.stringify(merged.signal), now, id);
            db.exec('COMMIT');
            return { conversation: merged.signal, ignored: false };
          } catch (error) {
            try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
            throw error;
          }
        },
        inbox(actorId) {
          sweep();
          const received = db.prepare('SELECT * FROM invites_v2 WHERE publisherId=? ORDER BY sequence DESC LIMIT 50')
            .all(actorId).map((row) => viewInvite(row, { includeCounterpartReplyChannel: false, includeRequesterReplyChannel: true }));
          const sent = db.prepare('SELECT * FROM invites_v2 WHERE requesterId=? ORDER BY sequence DESC LIMIT 50')
            .all(actorId).map((row) => viewInvite(row, { includeCounterpartReplyChannel: false, includeRequesterReplyChannel: false }));
          const mine = this.mine(actorId);
          return {
            receivedInvites: received, sentInvites: sent, myPublications: mine,
            counts: {
              pendingReceived: received.filter((i) => i.status === 'pending').length,
              selectedSent: sent.filter((i) => i.status === 'selected').length,
              openMine: mine.filter((p) => p.status === 'open').length,
            },
          };
        },
      };
    })(),
  };
}
