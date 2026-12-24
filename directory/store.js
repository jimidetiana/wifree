import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const schema = `
  CREATE TABLE IF NOT EXISTS pools (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    access TEXT NOT NULL DEFAULT 'open',
    operator_contact TEXT NOT NULL DEFAULT '',
    version TEXT,
    protocol_version TEXT,
    grid_meters INTEGER,
    alive INTEGER NOT NULL DEFAULT 1,
    last_checked_at INTEGER,
    manage_token_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pools_by_alive_updated ON pools(alive DESC, updated_at DESC, created_at DESC);
  CREATE INDEX IF NOT EXISTS pools_by_region ON pools(region);
  CREATE INDEX IF NOT EXISTS pools_by_category ON pools(category);
  CREATE INDEX IF NOT EXISTS pools_by_access ON pools(access);
`;

export function toPublicPool(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    description: row.description,
    region: row.region,
    category: row.category,
    access: row.access,
    operatorContact: row.operator_contact,
    version: row.version ?? null,
    protocolVersion: row.protocol_version ?? null,
    gridMeters: row.grid_meters ?? null,
    alive: Boolean(row.alive),
    lastCheckedAt: row.last_checked_at ?? null,
    registeredAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createDirectoryStore(dbPath = './data/directory.sqlite') {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  }
  db.exec(schema);

  const selectById = db.prepare('SELECT * FROM pools WHERE id = ?');
  const selectByUrl = db.prepare('SELECT * FROM pools WHERE url = ?');
  const selectAllForProbe = db.prepare('SELECT id, url FROM pools ORDER BY created_at ASC');
  const insertStmt = db.prepare(`
    INSERT INTO pools (
      id, name, url, description, region, category, access, operator_contact,
      version, protocol_version, grid_meters, alive, last_checked_at,
      manage_token_hash, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?
    )
  `);
  const updateProbeAliveStmt = db.prepare(`
    UPDATE pools
    SET alive = 1, last_checked_at = ?, version = ?, protocol_version = ?, grid_meters = ?
    WHERE id = ?
  `);
  const updateProbeDeadStmt = db.prepare(`
    UPDATE pools
    SET alive = 0, last_checked_at = ?
    WHERE id = ?
  `);
  const deleteStmt = db.prepare('DELETE FROM pools WHERE id = ?');

  return {
    close() {
      db.close();
    },

    getById(id) {
      return selectById.get(id) ?? null;
    },

    getByUrl(url) {
      return selectByUrl.get(url) ?? null;
    },

    listAllForProbe() {
      return selectAllForProbe.all();
    },

    list({ q = '', region = '', category = '', access = '', limit = 200 } = {}) {
      const clauses = [];
      const params = [];
      if (region) {
        clauses.push('LOWER(region) = LOWER(?)');
        params.push(region);
      }
      if (category) {
        clauses.push('LOWER(category) = LOWER(?)');
        params.push(category);
      }
      if (access) {
        clauses.push('access = ?');
        params.push(access);
      }
      if (q) {
        const needle = q.toLowerCase();
        clauses.push(`(
          INSTR(LOWER(name), ?) > 0
          OR INSTR(LOWER(description), ?) > 0
          OR INSTR(LOWER(region), ?) > 0
          OR INSTR(LOWER(category), ?) > 0
          OR INSTR(LOWER(url), ?) > 0
        )`);
        params.push(needle, needle, needle, needle, needle);
      }

      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const cappedLimit = Math.max(1, Math.min(200, Number(limit) || 200));

      const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM pools ${where}`).get(...params);
      const rows = db.prepare(`
        SELECT * FROM pools
        ${where}
        ORDER BY alive DESC, updated_at DESC, created_at DESC
        LIMIT ?
      `).all(...params, cappedLimit);

      return {
        pools: rows.map(toPublicPool),
        total: Number(totalRow?.total ?? 0),
      };
    },

    insert(record) {
      insertStmt.run(
        record.id,
        record.name,
        record.url,
        record.description,
        record.region,
        record.category,
        record.access,
        record.operatorContact,
        record.version ?? null,
        record.protocolVersion ?? null,
        record.gridMeters ?? null,
        record.alive ? 1 : 0,
        record.lastCheckedAt ?? null,
        record.manageTokenHash,
        record.createdAt,
        record.updatedAt,
      );
      return toPublicPool(selectById.get(record.id));
    },

    update(id, fields) {
      const columnMap = {
        name: 'name',
        url: 'url',
        description: 'description',
        region: 'region',
        category: 'category',
        access: 'access',
        operatorContact: 'operator_contact',
        version: 'version',
        protocolVersion: 'protocol_version',
        gridMeters: 'grid_meters',
        alive: 'alive',
        lastCheckedAt: 'last_checked_at',
        updatedAt: 'updated_at',
      };
      const sets = [];
      const values = [];
      for (const [key, column] of Object.entries(columnMap)) {
        if (!Object.hasOwn(fields, key)) continue;
        sets.push(`${column} = ?`);
        values.push(key === 'alive' ? (fields[key] ? 1 : 0) : fields[key]);
      }
      if (!sets.length) return toPublicPool(selectById.get(id));
      values.push(id);
      db.prepare(`UPDATE pools SET ${sets.join(', ')} WHERE id = ?`).run(...values);
      return toPublicPool(selectById.get(id));
    },

    updateProbe(id, { alive, lastCheckedAt, version, protocolVersion, gridMeters }) {
      if (alive) {
        updateProbeAliveStmt.run(lastCheckedAt, version ?? null, protocolVersion ?? null, gridMeters ?? null, id);
      } else {
        updateProbeDeadStmt.run(lastCheckedAt, id);
      }
    },

    delete(id) {
      const result = deleteStmt.run(id);
      return Number(result.changes ?? 0) > 0;
    },
  };
}
