import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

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
  };
}
