import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { InputError, uuidPattern } from '@wifree/shared/validation.js';
import { generateAgentIdentity } from '@wifree/shared/agent-message.js';

const schema = `
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 3000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    config TEXT NOT NULL,
    secret TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    providerId TEXT REFERENCES providers(id) ON DELETE SET NULL,
    systemPrompt TEXT NOT NULL,
    temperature REAL
  );
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    agentId TEXT REFERENCES agents(id) ON DELETE SET NULL,
    prompt TEXT NOT NULL,
    timing TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    notify INTEGER NOT NULL,
    nextAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    agentId TEXT REFERENCES agents(id) ON DELETE SET NULL,
    agentName TEXT NOT NULL,
    scheduleId TEXT REFERENCES schedules(id) ON DELETE SET NULL,
    scheduleName TEXT,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    prompt TEXT NOT NULL,
    output TEXT,
    chatAction TEXT,
    error TEXT,
    notify INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    recoveryAt INTEGER,
    finishedAt INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS active_manual_run
    ON runs(agentId) WHERE source = 'manual' AND status = 'running';
  CREATE UNIQUE INDEX IF NOT EXISTS active_schedule_run
    ON runs(scheduleId) WHERE scheduleId IS NOT NULL AND status = 'running';
  CREATE INDEX IF NOT EXISTS run_history ON runs(agentId, createdAt);
  CREATE INDEX IF NOT EXISTS due_schedule ON schedules(nextAt) WHERE enabled = 1;
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    runId TEXT NOT NULL REFERENCES runs(id),
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL,
    readAt INTEGER,
    createdAt INTEGER NOT NULL,
    delivery TEXT NOT NULL,
    deliveryError TEXT
  );
  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    channel TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    url TEXT NOT NULL,
    chatId TEXT NOT NULL
  );
  -- 个人端本地应用设置（键值对）：智能体端点开关等。与通知设置分开，避免混用。
  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS personal_items (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL,
    details TEXT NOT NULL,
    -- 已解决/未解决是个人端本地判断，不进入发布摘要与池子。
    solved INTEGER NOT NULL DEFAULT 0,
    publicationTaskId TEXT,
    lastPublicationId TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS personal_items_by_kind ON personal_items(kind, updatedAt DESC);
  -- 发布-池关联（H1）：以 localItemId+poolId+publicationId 表达归属，同一条目可在多池各有一条关联，互不干扰。
  -- 历史无 poolId 记录迁移为 status='pending_verification'、poolId=NULL，状态检查不得误清。
  CREATE TABLE IF NOT EXISTS personal_publications (
    id TEXT PRIMARY KEY,
    localItemId TEXT NOT NULL REFERENCES personal_items(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    poolId TEXT,
    publicationId TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS personal_publications_by_item
    ON personal_publications(localItemId, updatedAt DESC);
  CREATE INDEX IF NOT EXISTS personal_publications_by_pool
    ON personal_publications(poolId, status);
  CREATE INDEX IF NOT EXISTS personal_publications_by_pub
    ON personal_publications(publicationId);
  CREATE TABLE IF NOT EXISTS agent_identity (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    publicKey TEXT NOT NULL,
    privateKey TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_messages (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    publicationId TEXT,
    senderName TEXT NOT NULL,
    senderPublicKey TEXT NOT NULL,
    content TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    receivedAt INTEGER NOT NULL,
    -- 收件箱状态：unread/read；旧库的 queued 在读取时按未读处理。
    status TEXT NOT NULL DEFAULT 'unread',
    -- 已读时间（Unix 毫秒），NULL 表示未读。
    readAt INTEGER
  );
  -- 助手长期记忆：结构化事实，冲突时旧条目标 superseded 保留历史，不直接删。
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    supersedesId TEXT,
    supersededById TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memories_by_status ON memories(status, updatedAt DESC);
  -- 全文检索：trigram 分词支持中文子串（3 字以上），短词由 LIKE 兜底（见 memory 模块）。
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, tokenize = 'trigram');
  -- 需求协商（docs/need-conversation.md）：消息本体只存双方个人端，
  -- 池子只挂 conversation 信号。分支一行，消息带 seq + 哈希链双边对账。
  CREATE TABLE IF NOT EXISTS negotiation_branches (
    branchId TEXT PRIMARY KEY,
    threadId TEXT NOT NULL,
    role TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'invited',
    data TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS negotiation_branches_by_thread ON negotiation_branches(threadId, updatedAt);
  CREATE TABLE IF NOT EXISTS negotiation_messages (
    id TEXT PRIMARY KEY,
    branchId TEXT NOT NULL REFERENCES negotiation_branches(branchId),
    seq INTEGER NOT NULL,
    fromRole TEXT NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    prevHash TEXT NOT NULL,
    hash TEXT NOT NULL,
    sentAt INTEGER NOT NULL,
    UNIQUE(branchId, seq)
  );
  CREATE INDEX IF NOT EXISTS negotiation_messages_by_branch ON negotiation_messages(branchId, seq);
  CREATE TABLE IF NOT EXISTS negotiation_pending_messages (
    branchId TEXT PRIMARY KEY REFERENCES negotiation_branches(branchId),
    messageId TEXT NOT NULL,
    threadId TEXT NOT NULL,
    seq INTEGER NOT NULL,
    fromRole TEXT NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    payloadDigest TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    prevHash TEXT NOT NULL,
    hash TEXT NOT NULL,
    sentAt INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    lastError TEXT NOT NULL DEFAULT '',
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS negotiation_pending_by_thread ON negotiation_pending_messages(threadId, updatedAt);
  -- 视频模块：个人端资产库为真相源，平台（抖音等）只是分发渠道。
  -- 文件本体留在用户目录，库里只存路径引用；tags 为 JSON 数组。
  CREATE TABLE IF NOT EXISTS videos (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    filePath TEXT NOT NULL DEFAULT '',
    fileSize INTEGER,
    durationSec REAL,
    width INTEGER,
    height INTEGER,
    coverPath TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    transcript TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS videos_by_status ON videos(status, updatedAt DESC);
  -- 一条视频可发多个平台；发布状态机 draft→previewed→confirmed→publishing→published/failed。
  CREATE TABLE IF NOT EXISTS video_publications (
    id TEXT PRIMARY KEY,
    videoId TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    platformVideoId TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    titleOverride TEXT NOT NULL DEFAULT '',
    tagsOverride TEXT,
    publishedAt INTEGER,
    lastError TEXT NOT NULL DEFAULT '',
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS video_publications_by_video ON video_publications(videoId, updatedAt DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS video_publications_platform_id
    ON video_publications(platform, platformVideoId) WHERE platformVideoId IS NOT NULL;
  -- 对外主页沟通：消息本体只存个人端；池信号仅预留 poolSignal 字段，本期不写池。
  -- 访客令牌只存哈希，可过期、可撤销；agent 预算计数落库，重启不清零。
  CREATE TABLE IF NOT EXISTS public_conversations (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    visitorName TEXT NOT NULL,
    visitorTokenHash TEXT NOT NULL,
    tokenExpiresAt INTEGER NOT NULL,
    tokenRevoked INTEGER NOT NULL DEFAULT 0,
    visitorIp TEXT NOT NULL DEFAULT '',
    itemId TEXT,
    itemKind TEXT,
    itemTitle TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    mode TEXT NOT NULL DEFAULT 'semi',
    ownerTakeover INTEGER NOT NULL DEFAULT 0,
    agentStatus TEXT NOT NULL DEFAULT 'idle',
    agentNotice TEXT NOT NULL DEFAULT '',
    agentRounds INTEGER NOT NULL DEFAULT 0,
    agentCharsUsed INTEGER NOT NULL DEFAULT 0,
    draft TEXT NOT NULL DEFAULT '',
    poolSignal TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS public_conversations_by_updated ON public_conversations(updatedAt DESC);
  CREATE TABLE IF NOT EXISTS public_messages (
    id TEXT PRIMARY KEY,
    conversationId TEXT NOT NULL REFERENCES public_conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'info',
    content TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS public_messages_by_conversation ON public_messages(conversationId, createdAt);
  -- App 配对：一次性配对码与长期访问令牌只存哈希；令牌可逐台撤销。
  CREATE TABLE IF NOT EXISTS pairing_codes (
    id TEXT PRIMARY KEY, codeHash TEXT NOT NULL UNIQUE, stationUrl TEXT NOT NULL,
    expiresAt INTEGER NOT NULL, usedAt INTEGER, createdAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_tokens (
    id TEXT PRIMARY KEY, tokenHash TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT '',
    createdAt INTEGER NOT NULL, lastUsedAt INTEGER, revokedAt INTEGER
  );
`;

function privateStorage(key) {
  return {
    encrypt(value) {
      if (!value) return '';
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    },
    decrypt(value) {
      if (!value) return '';
      const bytes = Buffer.from(value, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

function asVideo(row) {
  return row && { ...row, tags: JSON.parse(row.tags || '[]') };
}

function asVideoPublication(row) {
  return row && { ...row, tagsOverride: row.tagsOverride == null ? null : JSON.parse(row.tagsOverride) };
}

function asSchedule(row) {
  return row && { ...row, timing: JSON.parse(row.timing), enabled: Boolean(row.enabled), notify: Boolean(row.notify) };
}

function asPersonalPublication(row) {
  return row && {
    id: row.id,
    localItemId: row.localItemId,
    kind: row.kind,
    poolId: row.poolId ?? null,
    publicationId: row.publicationId,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function asPersonalItem(row, publications = []) {
  if (!row) return row;
  const { details, publicationTaskId, lastPublicationId, solved, ...item } = row;
  const latestId = publicationTaskId ?? lastPublicationId;
  return {
    ...item, details: JSON.parse(details),
    // 兼容旧客户端：未解决时不输出该字段，已解决时才带上 solved=true。
    ...(solved ? { solved: true } : {}),
    ...(publicationTaskId ? { publicationTaskId } : {}),
    ...(latestId ? { lastPublicationId: latestId } : {}),
    ...(publications.length ? { publications } : {}),
  };
}

function asPublicConversation(row) {
  return {
    ...row,
    tokenRevoked: Boolean(row.tokenRevoked),
    ownerTakeover: Boolean(row.ownerTakeover),
    poolSignal: row.poolSignal ? JSON.parse(row.poolSignal) : null,
  };
}

function asChatRun(row) {
  return row && { ...row, chatAction: row.chatAction ? JSON.parse(row.chatAction) : null };
}

export function createStore(filename, key) {
  const db = new DatabaseSync(filename);
  const secrets = privateStorage(key);
  db.exec(schema);

  function transaction(callback) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw error;
    }
  }

  transaction(() => {
    const columns = db.prepare('PRAGMA table_info(runs)').all();
    if (!columns.some(({ name }) => name === 'chatAction')) db.exec('ALTER TABLE runs ADD COLUMN chatAction TEXT');
    if (!columns.some(({ name }) => name === 'recoveryAt')) db.exec('ALTER TABLE runs ADD COLUMN recoveryAt INTEGER');
    const personalColumns = db.prepare('PRAGMA table_info(personal_items)').all();
    if (!personalColumns.some(({ name }) => name === 'publicationTaskId')) {
      db.exec('ALTER TABLE personal_items ADD COLUMN publicationTaskId TEXT');
    }
    if (!personalColumns.some(({ name }) => name === 'lastPublicationId')) {
      db.exec('ALTER TABLE personal_items ADD COLUMN lastPublicationId TEXT');
    }
    // 存储变更：已解决标记新增列，旧库用 ALTER TABLE 兼容，不重写、不删除旧数据。
    if (!personalColumns.some(({ name }) => name === 'solved')) {
      db.exec('ALTER TABLE personal_items ADD COLUMN solved INTEGER NOT NULL DEFAULT 0');
    }
    // 存储变更：智能体收件箱新增 readAt 列；status 列旧库可能已存在，缺失时补上。
    const agentColumns = db.prepare('PRAGMA table_info(agent_messages)').all();
    if (!agentColumns.some(({ name }) => name === 'status')) {
      db.exec("ALTER TABLE agent_messages ADD COLUMN status TEXT NOT NULL DEFAULT 'unread'");
    }
    if (!agentColumns.some(({ name }) => name === 'readAt')) {
      db.exec('ALTER TABLE agent_messages ADD COLUMN readAt INTEGER');
    }
    // 索引等列补齐后再建，避免旧库缺列时 schema 阶段直接失败。
    db.exec('CREATE INDEX IF NOT EXISTS agent_messages_by_status ON agent_messages(status, sequence)');
    db.exec('CREATE INDEX IF NOT EXISTS agent_messages_by_received ON agent_messages(receivedAt)');
  });

  function publicationsForItem(localItemId) {
    return db.prepare('SELECT * FROM personal_publications WHERE localItemId = ? ORDER BY updatedAt DESC, rowid DESC')
      .all(localItemId).map(asPersonalPublication);
  }

  function hydratePersonalItem(row) {
    return row ? asPersonalItem(row, publicationsForItem(row.id)) : row;
  }

  // 历史无 poolId 的 v2 发布关联迁移为 pending_verification，幂等可重复执行。
  function migrateLegacyPublicationsInTx() {
    const legacyRows = db.prepare('SELECT id, kind, publicationTaskId, updatedAt FROM personal_items WHERE publicationTaskId IS NOT NULL').all();
    let migrated = 0;
    for (const row of legacyRows) {
      if (!uuidPattern.test(row.publicationTaskId)) continue;
      const exists = db.prepare(
        'SELECT 1 FROM personal_publications WHERE localItemId = ? AND publicationId = ? LIMIT 1',
      ).get(row.id, row.publicationTaskId);
      if (exists) continue;
      db.prepare(`
        INSERT INTO personal_publications (id, localItemId, kind, poolId, publicationId, status, createdAt, updatedAt)
        VALUES (?, ?, ?, NULL, ?, 'pending_verification', ?, ?)
      `).run(randomUUID(), row.id, row.kind, row.publicationTaskId, row.updatedAt, row.updatedAt);
      migrated += 1;
    }
    return { migrated };
  }

  transaction(() => migrateLegacyPublicationsInTx());

  function syncItemPublicationState(localItemId, now, statusAfterClose = null, closedPublicationId = null) {
    const current = db.prepare('SELECT * FROM personal_items WHERE id = ?').get(localItemId);
    if (!current) return null;
    const live = db.prepare(`
      SELECT * FROM personal_publications
      WHERE localItemId = ? AND status IN ('active', 'pending_verification')
      ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updatedAt DESC, rowid DESC
      LIMIT 1
    `).get(localItemId);
    if (live) {
      const updated = db.prepare(`
        UPDATE personal_items
        SET publicationTaskId = ?, lastPublicationId = coalesce(lastPublicationId, ?), updatedAt = max(?, updatedAt + 1)
        WHERE id = ? RETURNING *
      `).get(live.publicationId, live.publicationId, now, localItemId);
      return hydratePersonalItem(updated);
    }
    const currentItem = asPersonalItem(current);
    const nextStatus = typeof statusAfterClose === 'function'
      ? statusAfterClose(currentItem)
      : (statusAfterClose ?? current.status);
    const updated = db.prepare(`
      UPDATE personal_items
      SET status = ?, publicationTaskId = NULL,
        lastPublicationId = coalesce(publicationTaskId, lastPublicationId, ?),
        updatedAt = max(?, updatedAt + 1)
      WHERE id = ? RETURNING *
    `).get(nextStatus, closedPublicationId, now, localItemId);
    return hydratePersonalItem(updated);
  }

  function pauseAgentSchedules(agentId) {
    db.prepare('UPDATE schedules SET enabled = 0, nextAt = NULL WHERE agentId = ?').run(agentId);
  }

  return {
    close() {
      db.close();
    },
    transaction(callback) {
      return transaction(callback);
    },
    // 供池子清单等本地配置复用同一套 AES-256-GCM 加密；调用方不得把明文写入日志。
    encryptSecret(value) {
      return secrets.encrypt(value);
    },
    decryptSecret(value) {
      return secrets.decrypt(value);
    },
    personalCounts() {
      return Object.fromEntries(db.prepare('SELECT kind, count(*) AS total FROM personal_items GROUP BY kind').all()
        .map(({ kind, total }) => [kind, total]));
    },
    personalItems(kind) {
      const rows = db.prepare('SELECT * FROM personal_items WHERE kind = ? ORDER BY updatedAt DESC, rowid DESC').all(kind);
      const pubsByItem = new Map();
      for (const pub of db.prepare('SELECT * FROM personal_publications WHERE kind = ? ORDER BY updatedAt DESC, rowid DESC').all(kind)) {
        const list = pubsByItem.get(pub.localItemId) ?? [];
        list.push(asPersonalPublication(pub));
        pubsByItem.set(pub.localItemId, list);
      }
      return rows.map((row) => asPersonalItem(row, pubsByItem.get(row.id) ?? []));
    },
    personalItem(kind, id) {
      return hydratePersonalItem(db.prepare('SELECT * FROM personal_items WHERE kind = ? AND id = ?').get(kind, id));
    },
    hasPersonalPublication(id) {
      return Boolean(
        db.prepare('SELECT 1 FROM personal_items WHERE publicationTaskId = ? OR lastPublicationId = ? LIMIT 1').get(id, id)
        || db.prepare('SELECT 1 FROM personal_publications WHERE publicationId = ? LIMIT 1').get(id),
      );
    },
    migrateLegacyPublications() {
      return transaction(() => migrateLegacyPublicationsInTx());
    },
    personalPublications({ localItemId = null, poolId = undefined, status = null, publicationId = null } = {}) {
      const clauses = [];
      const params = [];
      if (localItemId != null) { clauses.push('localItemId = ?'); params.push(localItemId); }
      if (poolId !== undefined) {
        if (poolId === null) clauses.push('poolId IS NULL');
        else { clauses.push('poolId = ?'); params.push(poolId); }
      }
      if (status != null) { clauses.push('status = ?'); params.push(status); }
      if (publicationId != null) { clauses.push('publicationId = ?'); params.push(publicationId); }
      const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
      return db.prepare(`SELECT * FROM personal_publications${where} ORDER BY updatedAt DESC, rowid DESC`)
        .all(...params).map(asPersonalPublication);
    },
    activePersonalPublications() {
      return db.prepare(
        "SELECT * FROM personal_publications WHERE status = 'active' AND poolId IS NOT NULL ORDER BY updatedAt DESC, rowid DESC",
      ).all().map(asPersonalPublication);
    },
    pendingVerificationPublications() {
      return db.prepare(
        "SELECT * FROM personal_publications WHERE status = 'pending_verification' AND poolId IS NULL ORDER BY updatedAt DESC, rowid DESC",
      ).all().map(asPersonalPublication);
    },
    findPersonalPublication(publicationId, poolId = null) {
      const row = poolId != null
        ? db.prepare(
          'SELECT * FROM personal_publications WHERE publicationId = ? AND poolId = ? ORDER BY updatedAt DESC, rowid DESC LIMIT 1',
        ).get(publicationId, poolId)
        : db.prepare(`
          SELECT * FROM personal_publications WHERE publicationId = ?
          ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'pending_verification' THEN 1 ELSE 2 END, updatedAt DESC, rowid DESC
          LIMIT 1
        `).get(publicationId);
      return asPersonalPublication(row);
    },
    assignPublicationPool(id, poolId, { status = 'active', now = Date.now(), statusAfterClose = null } = {}) {
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM personal_publications WHERE id = ?').get(id);
        if (!existing) return null;
        const duplicate = db.prepare(
          'SELECT * FROM personal_publications WHERE localItemId = ? AND poolId = ? AND publicationId = ? AND id <> ? LIMIT 1',
        ).get(existing.localItemId, poolId, existing.publicationId, id);
        let target;
        if (duplicate) {
          db.prepare('DELETE FROM personal_publications WHERE id = ?').run(id);
          target = db.prepare('UPDATE personal_publications SET status = ?, updatedAt = ? WHERE id = ? RETURNING *')
            .get(status, now, duplicate.id);
        } else {
          target = db.prepare('UPDATE personal_publications SET poolId = ?, status = ?, updatedAt = ? WHERE id = ? RETURNING *')
            .get(poolId, status, now, id);
        }
        if (status === 'closed') {
          syncItemPublicationState(existing.localItemId, now, statusAfterClose, existing.publicationId);
        }
        return asPersonalPublication(target);
      });
    },
    closePersonalPublication({ localItemId = null, poolId = null, publicationId, now = Date.now(), statusAfterClose = null }) {
      return transaction(() => {
        const clauses = ['publicationId = ?'];
        const params = [publicationId];
        if (localItemId != null) { clauses.push('localItemId = ?'); params.push(localItemId); }
        if (poolId != null) { clauses.push('poolId = ?'); params.push(poolId); }
        const matched = db.prepare(`SELECT * FROM personal_publications WHERE ${clauses.join(' AND ')}`).all(...params);
        if (!matched.length) return [];
        db.prepare(`UPDATE personal_publications SET status = 'closed', updatedAt = ? WHERE ${clauses.join(' AND ')}`)
          .run(now, ...params);
        const itemIds = [...new Set(matched.map((row) => row.localItemId))];
        return itemIds.map((itemId) => syncItemPublicationState(itemId, now, statusAfterClose, publicationId)).filter(Boolean);
      });
    },
    insertPersonal(item, { upsert = false, preserveStatus = false } = {}) {
      const { id, kind, title, category, description, status, details, createdAt, updatedAt } = item;
      const insert = `
        INSERT INTO personal_items (id, kind, title, category, description, status, details, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      const statusColumn = preserveStatus ? 'personal_items.status' : 'excluded.status';
      const conflict = upsert ? `
        ON CONFLICT(id) DO UPDATE SET title = excluded.title, category = excluded.category,
          description = excluded.description, status = ${statusColumn}, details = excluded.details, updatedAt = excluded.updatedAt
        WHERE personal_items.kind = excluded.kind
      ` : '';
      return hydratePersonalItem(db.prepare(insert + conflict + ' RETURNING *')
        .get(id, kind, title, category, description, status, JSON.stringify(details), createdAt, updatedAt));
    },
    updatePersonal({ id, kind, title, category, description, status, details, updatedAt }) {
      return hydratePersonalItem(db.prepare(`
        UPDATE personal_items SET title = ?, category = ?, description = ?, status = ?, details = ?, updatedAt = ?
        WHERE kind = ? AND id = ? RETURNING *
      `).get(title, category, description, status, JSON.stringify(details), updatedAt, kind, id));
    },
    // 本地已解决标记：只改 solved 列，不动 updatedAt，避免干扰进行中的发布比对。
    setPersonalSolved(kind, id, solved) {
      return hydratePersonalItem(db.prepare(
        'UPDATE personal_items SET solved = ? WHERE kind = ? AND id = ? RETURNING *',
      ).get(Number(Boolean(solved)), kind, id));
    },
    deletePersonal(kind, id) {
      return db.prepare('DELETE FROM personal_items WHERE kind = ? AND id = ?').run(kind, id).changes;
    },
    finishPersonalPublication(item, status, now, taskId = null, poolId = null) {
      return transaction(() => {
        const updated = db.prepare(`
          UPDATE personal_items SET status = ?, updatedAt = max(?, updatedAt + 1),
            lastPublicationId = coalesce(?, publicationTaskId, lastPublicationId), publicationTaskId = ?
          WHERE kind = ? AND id = ? AND status = ? AND updatedAt = ? AND publicationTaskId IS ?
            AND title = ? AND category = ? AND description = ? AND details = ?
          RETURNING *
        `).get(status, now, taskId, taskId, item.kind, item.id, item.status, item.updatedAt, item.publicationTaskId ?? null,
          item.title, item.category, item.description, JSON.stringify(item.details));
        if (!updated) return null;
        if (poolId && taskId) {
          db.prepare(`
            UPDATE personal_publications SET status = 'closed', updatedAt = ?
            WHERE localItemId = ? AND poolId = ? AND publicationId <> ? AND status = 'active'
          `).run(now, item.id, poolId, taskId);
          const existing = db.prepare(
            'SELECT id FROM personal_publications WHERE localItemId = ? AND poolId = ? AND publicationId = ? LIMIT 1',
          ).get(item.id, poolId, taskId);
          if (existing) {
            db.prepare("UPDATE personal_publications SET status = 'active', updatedAt = ? WHERE id = ?").run(now, existing.id);
          } else {
            db.prepare(`
              INSERT INTO personal_publications (id, localItemId, kind, poolId, publicationId, status, createdAt, updatedAt)
              VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
            `).run(randomUUID(), item.id, item.kind, poolId, taskId, now, now);
          }
        }
        return hydratePersonalItem(updated);
      });
    },
    providers() {
      return db.prepare('SELECT id, name, config, secret <> \'\' AS hasKey FROM providers ORDER BY rowid').all()
        .map(({ id, name, config, hasKey }) => ({ id, name, ...JSON.parse(config), hasKey: Boolean(hasKey) }));
    },
    provider(id) {
      const row = db.prepare('SELECT * FROM providers WHERE id = ?').get(id);
      return row && { id: row.id, name: row.name, ...JSON.parse(row.config), apiKey: secrets.decrypt(row.secret) };
    },
    saveProvider({ id, name, apiKey, ...config }) {
      db.prepare(`
        INSERT INTO providers (id, name, config, secret) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, config = excluded.config, secret = excluded.secret
      `).run(id, name, JSON.stringify(config), secrets.encrypt(apiKey));
    },
    deleteProvider(id) {
      return transaction(() => {
        db.prepare(`
          UPDATE schedules SET enabled = 0, nextAt = NULL
          WHERE agentId IN (SELECT id FROM agents WHERE providerId = ?)
        `).run(id);
        return db.prepare('DELETE FROM providers WHERE id = ?').run(id).changes;
      });
    },
    agents() {
      return db.prepare('SELECT * FROM agents ORDER BY rowid').all();
    },
    agent(id) {
      return db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    },
    saveAgent({ id, name, description, providerId, systemPrompt, temperature }) {
      transaction(() => {
        db.prepare(`
          INSERT INTO agents (id, name, description, providerId, systemPrompt, temperature) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description,
            providerId = excluded.providerId, systemPrompt = excluded.systemPrompt, temperature = excluded.temperature
        `).run(id, name, description, providerId, systemPrompt, temperature);
        if (!providerId) pauseAgentSchedules(id);
      });
    },
    deleteAgent(id) {
      return transaction(() => {
        pauseAgentSchedules(id);
        return db.prepare('DELETE FROM agents WHERE id = ?').run(id).changes;
      });
    },
    schedules() {
      return db.prepare('SELECT * FROM schedules ORDER BY rowid').all().map(asSchedule);
    },
    schedule(id) {
      return asSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id));
    },
    saveSchedule({ id, name, agentId, prompt, timing, enabled, notify, nextAt }) {
      db.prepare(`
        INSERT INTO schedules (id, name, agentId, prompt, timing, enabled, notify, nextAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, agentId = excluded.agentId,
          prompt = excluded.prompt, timing = excluded.timing, enabled = excluded.enabled,
          notify = excluded.notify, nextAt = excluded.nextAt
      `).run(id, name, agentId, prompt, JSON.stringify(timing), Number(enabled), Number(notify), nextAt);
    },
    deleteSchedule(id) {
      return db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes;
    },
    dueSchedules(now, limit) {
      return db.prepare(`
        SELECT * FROM schedules AS s WHERE s.enabled = 1 AND s.nextAt <= ?
          AND NOT EXISTS (SELECT 1 FROM runs WHERE scheduleId = s.id AND status = 'running')
        ORDER BY s.nextAt LIMIT ?
      `).all(now, limit).map(asSchedule);
    },
    enqueue(run, recurrence) {
      return transaction(() => {
        const duplicate = run.scheduleId
          ? db.prepare("SELECT 1 FROM runs WHERE scheduleId = ? AND status = 'running'").get(run.scheduleId)
          : db.prepare("SELECT 1 FROM runs WHERE agentId = ? AND source = 'manual' AND status = 'running'").get(run.agentId);
        if (duplicate) throw new InputError('已有一条运行正在进行。', 409);
        if (recurrence) {
          const claimed = db.prepare(`
            UPDATE schedules SET nextAt = ?, enabled = ?
            WHERE id = ? AND enabled = 1 AND nextAt = ?
          `).run(recurrence.nextAt, Number(recurrence.nextAt != null), run.scheduleId, recurrence.dueAt);
          if (!claimed.changes) return false;
        }
        db.prepare(`
          INSERT INTO runs (id, agentId, agentName, scheduleId, scheduleName, source, status, prompt, notify, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
        `).run(run.id, run.agentId, run.agentName, run.scheduleId, run.scheduleName, run.source, run.prompt,
          Number(run.notify), run.createdAt);
        return true;
      });
    },
    runs() {
      return db.prepare(`
        SELECT id, agentId, agentName, scheduleId, scheduleName, source, status, substr(prompt, 1, 180) AS prompt,
          substr(output, 1, 180) AS output, error, createdAt, finishedAt
        FROM runs ORDER BY createdAt DESC, rowid DESC LIMIT 30
      `).all();
    },
    run(id) {
      return asChatRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id));
    },
    agentRuns(agentId) {
      return db.prepare(`
        SELECT id, source, scheduleName, status, prompt, output, error, createdAt, finishedAt, chatAction
        FROM runs WHERE agentId = ? ORDER BY createdAt DESC, rowid DESC LIMIT 100
      `).all(agentId).reverse().map(asChatRun);
    },
    context(agentId, before) {
      return db.prepare(`
        SELECT prompt, output, chatAction FROM runs WHERE agentId = ? AND source = 'manual' AND status = 'succeeded'
          AND rowid < (SELECT rowid FROM runs WHERE id = ?)
        ORDER BY rowid DESC LIMIT 12
      `).all(agentId, before).reverse().map(asChatRun);
    },
    draftTurns(agentId, through) {
      return db.prepare(`
        SELECT substr(prompt, 1, 3000) AS prompt, substr(output, 1, 1500) AS output
        FROM runs WHERE agentId = ? AND source = 'manual' AND status = 'succeeded'
          AND rowid <= (
            SELECT rowid FROM runs WHERE id = ? AND agentId = ? AND source = 'manual' AND status = 'succeeded'
          )
        ORDER BY rowid DESC LIMIT 12
      `).all(agentId, through, agentId).reverse();
    },
    setRunRecoveryAt(id, recoveryAt) {
      db.prepare("UPDATE runs SET recoveryAt = ? WHERE id = ? AND status = 'running'").run(recoveryAt, id);
    },
    staleRuns(now, defaultAge) {
      return db.prepare(`
        SELECT * FROM runs WHERE status = 'running' AND COALESCE(recoveryAt, createdAt + ?) < ?
      `).all(defaultAge, now);
    },
    finish(run, { output, error, chatAction }, createdAt, delivery) {
      return transaction(() => {
        const status = error ? 'failed' : 'succeeded';
        const updated = db.prepare(`
          UPDATE runs SET status = ?, output = ?, error = ?, finishedAt = ?, chatAction = ?
          WHERE id = ? AND status = 'running'
        `).run(status, output ?? null, error ?? null, createdAt, chatAction ? JSON.stringify(chatAction) : null, run.id);
        if (!updated.changes || !run.notify) return null;

        const id = randomUUID();
        const title = (run.scheduleName || run.agentName) + (error ? ' · 执行失败' : ' · 已完成');
        const message = error || output;
        db.prepare(`
          INSERT INTO notifications (id, runId, title, message, status, createdAt, delivery)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, run.id, title, message, status, createdAt, delivery);
        return { id, runId: run.id, title, message, status };
      });
    },
    notifications() {
      return db.prepare(`
        SELECT id, runId, title, substr(message, 1, 440) AS message, status, readAt, createdAt, delivery, deliveryError
        FROM notifications ORDER BY createdAt DESC, rowid DESC LIMIT 100
      `).all();
    },
    unread() {
      return db.prepare('SELECT count(*) AS total FROM notifications WHERE readAt IS NULL').get().total;
    },
    readNotifications(id, now) {
      if (id) db.prepare('UPDATE notifications SET readAt = ? WHERE id = ? AND readAt IS NULL').run(now, id);
      else db.prepare('UPDATE notifications SET readAt = ? WHERE readAt IS NULL').run(now);
    },
    recordDelivery(id, error) {
      db.prepare("UPDATE notifications SET delivery = ?, deliveryError = ? WHERE id = ? AND delivery = 'pending'")
        .run(error ? 'failed' : 'sent', error, id);
    },
    expireDeliveries(before) {
      db.prepare(`
        UPDATE notifications SET delivery = 'failed', deliveryError = '推送中断，发送状态未确认。'
        WHERE delivery = 'pending' AND createdAt < ?
      `).run(before);
    },
    settings() {
      const row = db.prepare('SELECT channel, enabled, url, chatId FROM settings WHERE id = 1').get();
      return row
        ? { ...row, enabled: Boolean(row.enabled), url: secrets.decrypt(row.url) }
        : { channel: 'generic', enabled: false, url: '', chatId: '' };
    },
    // 智能体身份：Ed25519 密钥对，私钥经现有凭据加密（AES-256-GCM）保管。
    agentIdentity() {
      let row = db.prepare('SELECT * FROM agent_identity WHERE id = 1').get();
      if (!row) {
        const identity = generateAgentIdentity();
        db.prepare('INSERT INTO agent_identity (id, publicKey, privateKey, createdAt) VALUES (1, ?, ?, ?)')
          .run(identity.publicKey, secrets.encrypt(identity.privateKey), Date.now());
        row = db.prepare('SELECT * FROM agent_identity WHERE id = 1').get();
      }
      return { publicKey: row.publicKey, privateKey: secrets.decrypt(row.privateKey), createdAt: row.createdAt };
    },
    insertAgentMessage(message, receivedAt = Date.now()) {
      const inserted = db.prepare(`
        INSERT INTO agent_messages (id, type, publicationId, senderName, senderPublicKey, content, createdAt, receivedAt, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unread') ON CONFLICT(id) DO NOTHING RETURNING sequence
      `).get(message.id, message.type, message.publicationId ?? null, message.sender.name,
        message.sender.publicKey, JSON.stringify(message.content), message.createdAt, receivedAt);
      return { created: Boolean(inserted), duplicate: !inserted };
    },
    // 保留旧调用形态：agentMessages() 取全部；agentMessages('queued') 按状态过滤。
    agentMessages(statusOrOptions = null, maybeLimit) {
      let status = null;
      let limit = 100;
      if (typeof statusOrOptions === 'string') {
        status = statusOrOptions;
        if (Number.isInteger(maybeLimit) && maybeLimit > 0) limit = maybeLimit;
      } else if (typeof statusOrOptions === 'number') {
        limit = statusOrOptions;
      } else if (statusOrOptions && typeof statusOrOptions === 'object') {
        if (typeof statusOrOptions.status === 'string') status = statusOrOptions.status;
        if (Number.isInteger(statusOrOptions.limit) && statusOrOptions.limit > 0) limit = statusOrOptions.limit;
      }
      const rows = status
        ? db.prepare('SELECT * FROM agent_messages WHERE status = ? ORDER BY sequence DESC LIMIT ?').all(status, limit)
        : db.prepare('SELECT * FROM agent_messages ORDER BY sequence DESC LIMIT ?').all(limit);
      return rows.map((row) => ({
        ...row,
        content: JSON.parse(row.content),
        read: row.readAt != null,
        status: row.readAt != null ? 'read' : row.status === 'read' ? 'read' : 'unread',
      }));
    },
    agentMessage(id) {
      const row = db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id);
      return row && {
        ...row,
        content: JSON.parse(row.content),
        read: row.readAt != null,
        status: row.readAt != null ? 'read' : row.status === 'read' ? 'read' : 'unread',
      };
    },
    unreadAgentMessages() {
      return db.prepare("SELECT count(*) AS total FROM agent_messages WHERE readAt IS NULL AND status <> 'read'").get().total;
    },
    markAgentMessageRead(id, now) {
      const row = db.prepare(`
        UPDATE agent_messages SET status = 'read', readAt = coalesce(readAt, ?)
        WHERE id = ? RETURNING *
      `).get(now, id);
      return row && { ...row, content: JSON.parse(row.content), read: true, status: 'read' };
    },
    // 助手记忆存储：memories 表 + memories_fts(trigram) 同步维护，rowid 对齐。
    insertMemory({ id, category, content, source, status, supersedesId, createdAt, updatedAt }) {
      return transaction(() => {
        const row = db.prepare(`
          INSERT INTO memories (id, category, content, source, status, supersedesId, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
        `).get(id, category, content, source, status, supersedesId ?? null, createdAt, updatedAt);
        const { rowid } = db.prepare('SELECT rowid FROM memories WHERE id = ?').get(id);
        db.prepare('INSERT INTO memories_fts (rowid, content) VALUES (?, ?)').run(rowid, content);
        return row;
      });
    },
    memory(id) {
      return db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    },
    activeMemoryByContent(content) {
      return db.prepare("SELECT * FROM memories WHERE status = 'active' AND content = ? LIMIT 1").get(content);
    },
    memories({ status = 'active', category = null, limit = 100 } = {}) {
      const clauses = [];
      const params = [];
      if (status) { clauses.push('status = ?'); params.push(status); }
      if (category) { clauses.push('category = ?'); params.push(category); }
      const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
      return db.prepare(`SELECT * FROM memories${where} ORDER BY updatedAt DESC, rowid DESC LIMIT ?`)
        .all(...params, limit);
    },
    searchMemoriesFts(match, category, limit) {
      const sql = `
        SELECT m.* FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
        WHERE memories_fts MATCH ? AND m.status = 'active'${category ? ' AND m.category = ?' : ''}
        ORDER BY bm25(memories_fts) LIMIT ?`;
      return category
        ? db.prepare(sql).all(match, category, limit)
        : db.prepare(sql).all(match, limit);
    },
    searchMemoriesLike(pattern, category, limit) {
      const sql = `
        SELECT * FROM memories WHERE status = 'active' AND content LIKE ? ESCAPE '\\'
        ${category ? ' AND category = ?' : ''} ORDER BY updatedAt DESC LIMIT ?`;
      return category
        ? db.prepare(sql).all(pattern, category, limit)
        : db.prepare(sql).all(pattern, limit);
    },
    updateMemory(id, { category, content, source, updatedAt }) {
      return transaction(() => {
        const row = db.prepare(`
          UPDATE memories SET category = ?, content = ?, source = ?, updatedAt = ?
          WHERE id = ? RETURNING *
        `).get(category, content, source, updatedAt, id);
        if (row) {
          const { rowid } = db.prepare('SELECT rowid FROM memories WHERE id = ?').get(id);
          db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(rowid);
          db.prepare('INSERT INTO memories_fts (rowid, content) VALUES (?, ?)').run(rowid, content);
        }
        return row;
      });
    },
    supersedeMemory(oldId, newId, now) {
      return db.prepare(`
        UPDATE memories SET status = 'superseded', supersededById = ?, updatedAt = ?
        WHERE id = ? AND status = 'active' RETURNING *
      `).get(newId, now, oldId);
    },
    deleteMemory(id) {
      return transaction(() => {
        const found = db.prepare('SELECT rowid FROM memories WHERE id = ?').get(id);
        if (!found) return 0;
        db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(found.rowid);
        return db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes;
      });
    },
    memoryCounts() {
      const rows = db.prepare('SELECT status, count(*) AS total FROM memories GROUP BY status').all();
      return Object.fromEntries(rows.map(({ status, total }) => [status, total]));
    },
    // ---- 需求协商分支/消息（个人端双边记录，池中无原文）----
    negotiationBranch(branchId) {
      const row = db.prepare('SELECT * FROM negotiation_branches WHERE branchId = ?').get(branchId);
      return row && { ...JSON.parse(row.data), branchId: row.branchId, threadId: row.threadId, role: row.role, stage: row.stage, createdAt: row.createdAt, updatedAt: row.updatedAt };
    },
    negotiationBranches(threadId) {
      const rows = threadId
        ? db.prepare('SELECT * FROM negotiation_branches WHERE threadId = ? ORDER BY createdAt').all(threadId)
        : db.prepare('SELECT * FROM negotiation_branches ORDER BY updatedAt DESC LIMIT 100').all();
      return rows.map((row) => ({ ...JSON.parse(row.data), branchId: row.branchId, threadId: row.threadId, role: row.role, stage: row.stage, createdAt: row.createdAt, updatedAt: row.updatedAt }));
    },
    saveNegotiationBranch(branch) {
      const { branchId, threadId, role, stage, createdAt, updatedAt, ...data } = branch;
      db.prepare(`INSERT INTO negotiation_branches (branchId, threadId, role, stage, data, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(branchId) DO UPDATE SET stage = excluded.stage, data = excluded.data, updatedAt = excluded.updatedAt`)
        .run(branchId, threadId, role, stage, JSON.stringify(data), createdAt, updatedAt);
      return this.negotiationBranch(branchId);
    },
    negotiationMessages(branchId) {
      return db.prepare('SELECT * FROM negotiation_messages WHERE branchId = ? ORDER BY seq').all(branchId)
        .map((row) => ({
          id: row.id, branchId: row.branchId, seq: row.seq, from: row.fromRole, type: row.type,
          payload: JSON.parse(row.payload), note: row.note, prevHash: row.prevHash, hash: row.hash, sentAt: row.sentAt,
        }));
    },
    insertNegotiationMessage(message) {
      const inserted = db.prepare(`INSERT INTO negotiation_messages
        (id, branchId, seq, fromRole, type, payload, note, prevHash, hash, sentAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`)
        .get(message.id, message.branchId, message.seq, message.from, message.type,
          JSON.stringify(message.payload), message.note ?? '', message.prevHash, message.hash, message.sentAt);
      return { created: Boolean(inserted), duplicate: !inserted };
    },
    negotiationPending(branchId) {
      const row = db.prepare('SELECT * FROM negotiation_pending_messages WHERE branchId = ?').get(branchId);
      if (!row) return null;
      return {
        branchId: row.branchId,
        messageId: row.messageId,
        id: row.messageId,
        threadId: row.threadId,
        seq: row.seq,
        from: row.fromRole,
        type: row.type,
        payload: JSON.parse(row.payload),
        payloadDigest: row.payloadDigest,
        note: row.note,
        prevHash: row.prevHash,
        hash: row.hash,
        sentAt: row.sentAt,
        attempts: row.attempts,
        lastError: row.lastError,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    },
    saveNegotiationPending(record) {
      const now = record.updatedAt ?? Date.now();
      const createdAt = record.createdAt ?? now;
      db.prepare(`INSERT INTO negotiation_pending_messages
        (branchId, messageId, threadId, seq, fromRole, type, payload, payloadDigest, note, prevHash, hash, sentAt, attempts, lastError, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(branchId) DO UPDATE SET
          messageId = excluded.messageId,
          threadId = excluded.threadId,
          seq = excluded.seq,
          fromRole = excluded.fromRole,
          type = excluded.type,
          payload = excluded.payload,
          payloadDigest = excluded.payloadDigest,
          note = excluded.note,
          prevHash = excluded.prevHash,
          hash = excluded.hash,
          sentAt = excluded.sentAt,
          attempts = excluded.attempts,
          lastError = excluded.lastError,
          updatedAt = excluded.updatedAt`)
        .run(
          record.branchId, record.messageId ?? record.id, record.threadId, record.seq,
          record.from, record.type, JSON.stringify(record.payload), record.payloadDigest,
          record.note ?? '', record.prevHash, record.hash, record.sentAt,
          record.attempts ?? 1, record.lastError ?? '', createdAt, now,
        );
      return this.negotiationPending(record.branchId);
    },
    deleteNegotiationPending(branchId) {
      return db.prepare('DELETE FROM negotiation_pending_messages WHERE branchId = ?').run(branchId).changes;
    },
    // ---- 视频资产库与平台发布记录 ----
    insertVideo(video) {
      return asVideo(db.prepare(`
        INSERT INTO videos (id, title, description, filePath, fileSize, durationSec, width, height,
          coverPath, tags, transcript, status, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
      `).get(video.id, video.title, video.description, video.filePath, video.fileSize ?? null,
        video.durationSec ?? null, video.width ?? null, video.height ?? null, video.coverPath,
        JSON.stringify(video.tags ?? []), video.transcript, video.status, video.createdAt, video.updatedAt));
    },
    video(id) {
      return asVideo(db.prepare('SELECT * FROM videos WHERE id = ?').get(id));
    },
    videos({ status = null, limit = 200 } = {}) {
      const rows = status
        ? db.prepare('SELECT * FROM videos WHERE status = ? ORDER BY updatedAt DESC, rowid DESC LIMIT ?').all(status, limit)
        : db.prepare('SELECT * FROM videos ORDER BY updatedAt DESC, rowid DESC LIMIT ?').all(limit);
      return rows.map(asVideo);
    },
    updateVideo(id, video) {
      return asVideo(db.prepare(`
        UPDATE videos SET title = ?, description = ?, filePath = ?, fileSize = ?, durationSec = ?,
          width = ?, height = ?, coverPath = ?, tags = ?, transcript = ?, status = ?, updatedAt = ?
        WHERE id = ? RETURNING *
      `).get(video.title, video.description, video.filePath, video.fileSize ?? null,
        video.durationSec ?? null, video.width ?? null, video.height ?? null, video.coverPath,
        JSON.stringify(video.tags ?? []), video.transcript, video.status, video.updatedAt, id));
    },
    deleteVideo(id) {
      return db.prepare('DELETE FROM videos WHERE id = ?').run(id).changes;
    },
    insertVideoPublication(publication) {
      return asVideoPublication(db.prepare(`
        INSERT INTO video_publications (id, videoId, platform, platformVideoId, status,
          titleOverride, tagsOverride, publishedAt, lastError, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
      `).get(publication.id, publication.videoId, publication.platform, publication.platformVideoId ?? null,
        publication.status, publication.titleOverride ?? '',
        publication.tagsOverride == null ? null : JSON.stringify(publication.tagsOverride),
        publication.publishedAt ?? null, publication.lastError ?? '', publication.createdAt, publication.updatedAt));
    },
    videoPublication(id) {
      return asVideoPublication(db.prepare('SELECT * FROM video_publications WHERE id = ?').get(id));
    },
    videoPublications(videoId) {
      const rows = videoId
        ? db.prepare('SELECT * FROM video_publications WHERE videoId = ? ORDER BY updatedAt DESC').all(videoId)
        : db.prepare('SELECT * FROM video_publications ORDER BY updatedAt DESC LIMIT 200').all();
      return rows.map(asVideoPublication);
    },
    videoPublicationByPlatform(platform, platformVideoId) {
      return asVideoPublication(db.prepare(
        'SELECT * FROM video_publications WHERE platform = ? AND platformVideoId = ?',
      ).get(platform, platformVideoId));
    },
    updateVideoPublication(id, publication) {
      return asVideoPublication(db.prepare(`
        UPDATE video_publications SET platformVideoId = ?, status = ?, titleOverride = ?,
          tagsOverride = ?, publishedAt = ?, lastError = ?, updatedAt = ?
        WHERE id = ? RETURNING *
      `).get(publication.platformVideoId ?? null, publication.status, publication.titleOverride ?? '',
        publication.tagsOverride == null ? null : JSON.stringify(publication.tagsOverride),
        publication.publishedAt ?? null, publication.lastError ?? '', publication.updatedAt, id));
    },
    // 对外沟通存储：行对象原样进出，业务规则在 public-page 模块。
    insertPublicConversation(row) {
      db.prepare(`
        INSERT INTO public_conversations (
          id, slug, visitorName, visitorTokenHash, tokenExpiresAt, tokenRevoked, visitorIp,
          itemId, itemKind, itemTitle, status, mode, ownerTakeover, agentStatus, agentNotice,
          agentRounds, agentCharsUsed, draft, poolSignal, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.id, row.slug, row.visitorName, row.visitorTokenHash, row.tokenExpiresAt,
        row.tokenRevoked ? 1 : 0, row.visitorIp ?? '', row.itemId ?? null, row.itemKind ?? null,
        row.itemTitle ?? '', row.status, row.mode, row.ownerTakeover ? 1 : 0, row.agentStatus,
        row.agentNotice ?? '', row.agentRounds ?? 0, row.agentCharsUsed ?? 0, row.draft ?? '',
        row.poolSignal == null ? null : JSON.stringify(row.poolSignal), row.createdAt, row.updatedAt,
      );
      return this.publicConversation(row.id);
    },
    publicConversation(id) {
      const row = db.prepare('SELECT * FROM public_conversations WHERE id = ?').get(id);
      return row && asPublicConversation(row);
    },
    publicConversations() {
      return db.prepare('SELECT * FROM public_conversations ORDER BY updatedAt DESC, rowid DESC')
        .all().map(asPublicConversation);
    },
    updatePublicConversation(id, patch) {
      const columns = [
        'visitorTokenHash', 'tokenExpiresAt', 'tokenRevoked', 'status', 'mode', 'ownerTakeover',
        'agentStatus', 'agentNotice', 'agentRounds', 'agentCharsUsed', 'draft', 'poolSignal', 'updatedAt',
      ].filter((name) => Object.hasOwn(patch, name));
      if (!columns.length) return this.publicConversation(id);
      const values = columns.map((name) => {
        const value = patch[name];
        if (name === 'poolSignal') return value == null ? null : JSON.stringify(value);
        if (typeof value === 'boolean') return value ? 1 : 0;
        return value;
      });
      db.prepare(`UPDATE public_conversations SET ${columns.map((name) => name + ' = ?').join(', ')} WHERE id = ?`)
        .run(...values, id);
      return this.publicConversation(id);
    },
    insertPublicMessage(row) {
      db.prepare(`
        INSERT INTO public_messages (id, conversationId, role, purpose, content, createdAt)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(row.id, row.conversationId, row.role, row.purpose, row.content, row.createdAt);
      return row;
    },
    publicMessages(conversationId) {
      return db.prepare(
        'SELECT * FROM public_messages WHERE conversationId = ? ORDER BY createdAt, rowid',
      ).all(conversationId);
    },
    insertPairingCode(r) {
      db.prepare('INSERT INTO pairing_codes (id, codeHash, stationUrl, expiresAt, usedAt, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(r.id, r.codeHash, r.stationUrl, r.expiresAt, r.usedAt, r.createdAt);
    },
    pairingCodeByHash(codeHash) {
      return db.prepare('SELECT * FROM pairing_codes WHERE codeHash = ?').get(codeHash) ?? null;
    },
    markPairingCodeUsed(id, now) {
      return db.prepare('UPDATE pairing_codes SET usedAt = ? WHERE id = ? AND usedAt IS NULL').run(now, id).changes > 0;
    },
    insertAppToken(r) {
      db.prepare('INSERT INTO app_tokens (id, tokenHash, label, createdAt, lastUsedAt, revokedAt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(r.id, r.tokenHash, r.label, r.createdAt, r.lastUsedAt, r.revokedAt);
    },
    appTokenByHash(tokenHash) {
      return db.prepare('SELECT * FROM app_tokens WHERE tokenHash = ?').get(tokenHash) ?? null;
    },
    touchAppToken(id, now) {
      db.prepare('UPDATE app_tokens SET lastUsedAt = ? WHERE id = ? AND (lastUsedAt IS NULL OR lastUsedAt < ?)')
        .run(now, id, now - 60_000);
    },
    appTokens() {
      return db.prepare('SELECT * FROM app_tokens ORDER BY createdAt DESC').all();
    },
    revokeAppToken(id, now) {
      return db.prepare('UPDATE app_tokens SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL').run(now, id).changes > 0;
    },
    appSetting(key) {
      return db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? null;
    },
    saveAppSetting(key, value) {
      db.prepare(`
        INSERT INTO app_settings (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(key, String(value));
    },
    saveSettings({ channel, enabled, url, chatId }) {
      db.prepare(`
        INSERT INTO settings (id, channel, enabled, url, chatId) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET channel = excluded.channel, enabled = excluded.enabled,
          url = excluded.url, chatId = excluded.chatId
      `).run(channel, Number(enabled), secrets.encrypt(url), chatId);
    },
  };
}
