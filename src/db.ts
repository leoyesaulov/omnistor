/**
 * SQLite access. Every statement here is prepared and parameter-bound; no
 * caller ever interpolates a value into SQL.
 */
import { DatabaseSync, type StatementSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Config } from './config.ts';

export type Db = DatabaseSync;
export type Row = Record<string, unknown>;

export interface UserRow {
  id: number;
  email: string;
  display_name: string;
  is_admin: number;
  created_at: number;
}

export interface NodeRow {
  id: string;
  parent_id: string | null;
  root: string;
  name: string;
  kind: 'file' | 'folder';
  blob_hash: string | null;
  size: number | null;
  mime: string | null;
  owner_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface UploadRow {
  id: string;
  user_id: number;
  parent_id: string;
  root: string;
  name: string;
  mime: string | null;
  total_size: number;
  chunk_size: number;
  chunk_count: number;
  received_mask: Uint8Array;
  created_at: number;
}

export interface ShareRow {
  token: string;
  node_id: string;
  created_by: number;
  created_at: number;
  expires_at: number | null;
  max_downloads: number | null;
  download_count: number;
}

export const SHARED_ROOT = 'shared';
export const SHARED_ROOT_NODE = 'root-shared';

/* ---------- statement cache ---------- */

const caches = new WeakMap<Db, Map<string, StatementSync>>();

export function prep(db: Db, sql: string): StatementSync {
  let cache = caches.get(db);
  if (cache === undefined) {
    cache = new Map();
    caches.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (stmt === undefined) {
    stmt = db.prepare(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

export function get<T>(db: Db, sql: string, params: SQLInputValue[] = []): T | undefined {
  return prep(db, sql).get(...params) as T | undefined;
}

export function all<T>(db: Db, sql: string, params: SQLInputValue[] = []): T[] {
  return prep(db, sql).all(...params) as T[];
}

export function run(db: Db, sql: string, params: SQLInputValue[] = []): { changes: number; lastInsertRowid: number } {
  const r = prep(db, sql).run(...params);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}

/** Immediate transaction: we always intend to write, so take the lock up front. */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

/* ---------- schema ---------- */

const MIGRATIONS: string[][] = [
  // v1 — initial schema
  [
    `CREATE TABLE IF NOT EXISTS users (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       email TEXT NOT NULL UNIQUE,
       display_name TEXT NOT NULL DEFAULT '',
       is_admin INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS nodes (
       id TEXT PRIMARY KEY,
       parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
       root TEXT NOT NULL,
       name TEXT NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN ('file','folder')),
       blob_hash TEXT,
       size INTEGER,
       mime TEXT,
       owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       UNIQUE (parent_id, name)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id)`,
    `CREATE INDEX IF NOT EXISTS idx_nodes_root_name ON nodes(root, name)`,
    `CREATE INDEX IF NOT EXISTS idx_nodes_blob ON nodes(blob_hash)`,
    `CREATE INDEX IF NOT EXISTS idx_nodes_owner ON nodes(owner_id)`,
    `CREATE TABLE IF NOT EXISTS uploads (
       id TEXT PRIMARY KEY,
       user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       parent_id TEXT NOT NULL,
       root TEXT NOT NULL,
       name TEXT NOT NULL,
       mime TEXT,
       total_size INTEGER NOT NULL,
       chunk_size INTEGER NOT NULL,
       chunk_count INTEGER NOT NULL,
       received_mask BLOB NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_uploads_user ON uploads(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_uploads_created ON uploads(created_at)`,
    `CREATE TABLE IF NOT EXISTS shares (
       token TEXT PRIMARY KEY,
       node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
       created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       created_at INTEGER NOT NULL,
       expires_at INTEGER,
       max_downloads INTEGER,
       download_count INTEGER NOT NULL DEFAULT 0
     )`,
    `CREATE INDEX IF NOT EXISTS idx_shares_node ON shares(node_id)`,
    `CREATE INDEX IF NOT EXISTS idx_shares_creator ON shares(created_by)`,
  ],
  [
    // The direct-LAN credential. `token_hash` only — never the token — so the
    // table is not itself a credential store. See src/lan.ts.
    `CREATE TABLE IF NOT EXISTS lan_enrollments (
       token_hash BLOB PRIMARY KEY,
       user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       claimed_at INTEGER
     )`,
    `CREATE INDEX IF NOT EXISTS idx_lan_enrollments_expires ON lan_enrollments(expires_at)`,
    // `id` exists so the revocation UI has something opaque to name a device
    // by; lookups on the hot path still go through the unique hash index.
    `CREATE TABLE IF NOT EXISTS lan_sessions (
       id TEXT PRIMARY KEY,
       token_hash BLOB NOT NULL UNIQUE,
       user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       label TEXT NOT NULL DEFAULT '',
       created_at INTEGER NOT NULL,
       last_seen_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_lan_sessions_user ON lan_sessions(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_lan_sessions_expires ON lan_sessions(expires_at)`,
  ],
];

export function migrate(db: Db): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
  const cur = get<{ version: number }>(db, 'SELECT version FROM schema_version LIMIT 1');
  let version = cur?.version ?? 0;
  if (cur === undefined) {
    run(db, 'INSERT INTO schema_version (version) VALUES (?)', [0]);
  }
  for (let i = version; i < MIGRATIONS.length; i++) {
    const steps = MIGRATIONS[i] ?? [];
    tx(db, () => {
      for (const sql of steps) db.exec(sql);
      run(db, 'UPDATE schema_version SET version = ?', [i + 1]);
    });
    version = i + 1;
  }
  return version;
}

/** Seeds the one root everybody shares. Idempotent. */
export function seedSharedRoot(db: Db): void {
  const now = Date.now();
  run(
    db,
    `INSERT INTO nodes (id, parent_id, root, name, kind, blob_hash, size, mime, owner_id, created_at, updated_at)
     VALUES (?, NULL, ?, ?, 'folder', NULL, NULL, NULL, NULL, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    [SHARED_ROOT_NODE, SHARED_ROOT, 'Shared', now, now],
  );
}

export function openDb(cfg: Config): Db {
  const db = new DatabaseSync(cfg.dbPath, { enableForeignKeyConstraints: true });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  seedSharedRoot(db);
  return db;
}

/* ---------- users and their home roots ---------- */

export function homeRootId(userId: number): string {
  return `root-u${userId}`;
}

export function homeRoot(userId: number): string {
  return `user:${userId}`;
}

/** Upserts the user and lazily creates their private home root. */
export function ensureUser(db: Db, email: string, displayName: string, isAdmin: boolean): UserRow {
  const now = Date.now();
  run(
    db,
    `INSERT INTO users (email, display_name, is_admin, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET
       display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE users.display_name END,
       is_admin = excluded.is_admin`,
    [email, displayName, isAdmin ? 1 : 0, now],
  );
  const user = get<UserRow>(db, 'SELECT * FROM users WHERE email = ?', [email]);
  if (user === undefined) throw new Error('user upsert failed');
  run(
    db,
    `INSERT INTO nodes (id, parent_id, root, name, kind, blob_hash, size, mime, owner_id, created_at, updated_at)
     VALUES (?, NULL, ?, ?, 'folder', NULL, NULL, NULL, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    [homeRootId(user.id), homeRoot(user.id), 'My Files', user.id, now, now],
  );
  return user;
}

export function userById(db: Db, id: number): UserRow | undefined {
  return get<UserRow>(db, 'SELECT * FROM users WHERE id = ?', [id]);
}

/* ---------- node helpers ---------- */

export function nodeById(db: Db, id: string): NodeRow | undefined {
  return get<NodeRow>(db, 'SELECT * FROM nodes WHERE id = ?', [id]);
}

export function childByName(db: Db, parentId: string, name: string): NodeRow | undefined {
  return get<NodeRow>(db, 'SELECT * FROM nodes WHERE parent_id = ? AND name = ?', [parentId, name]);
}

export function newNodeId(): string {
  return randomUUID();
}

/** Bytes charged to a user: the files they own, counted once per node row. */
export function usageBytes(db: Db, userId: number): number {
  const r = get<{ total: number }>(
    db,
    `SELECT COALESCE(SUM(size), 0) AS total FROM nodes WHERE owner_id = ? AND kind = 'file'`,
    [userId],
  );
  return Number(r?.total ?? 0);
}

/**
 * Logical bytes stored across every user, counted the same way as
 * `usageBytes`: once per file node, so a deduplicated copy still counts.
 */
export function totalUsageBytes(db: Db): number {
  const r = get<{ total: number }>(db, `SELECT COALESCE(SUM(size), 0) AS total FROM nodes WHERE kind = 'file'`, []);
  return Number(r?.total ?? 0);
}

/** Declared size of every upload still in flight, whatever has arrived so far. */
export function inflightReservedBytes(db: Db): number {
  const r = get<{ total: number }>(db, 'SELECT COALESCE(SUM(total_size), 0) AS total FROM uploads', []);
  return Number(r?.total ?? 0);
}

export function countReferences(db: Db, hash: string): number {
  const r = get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM nodes WHERE blob_hash = ?', [hash]);
  return Number(r?.n ?? 0);
}

/** Ancestor chain, nearest first, excluding the node itself. */
export function ancestorsOf(db: Db, id: string, limit = 128): NodeRow[] {
  const out: NodeRow[] = [];
  let cur = nodeById(db, id);
  let guard = 0;
  while (cur?.parent_id != null && guard++ < limit) {
    const parent = nodeById(db, cur.parent_id);
    if (parent === undefined) break;
    out.push(parent);
    cur = parent;
  }
  return out;
}

/** 0 for a root. Capped by `limit` so an orphaned cycle cannot spin. */
export function depthOf(db: Db, id: string, limit = 128): number {
  return ancestorsOf(db, id, limit).length;
}

/** Tallest path below `id`, 0 for a leaf. */
export function subtreeHeight(db: Db, id: string): number {
  const r = get<{ h: number }>(
    db,
    `WITH RECURSIVE sub(id, d) AS (
       SELECT id, 0 FROM nodes WHERE id = ?
       UNION ALL
       SELECT n.id, sub.d + 1 FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE sub.d < 128
     )
     SELECT COALESCE(MAX(d), 0) AS h FROM sub`,
    [id],
  );
  return Number(r?.h ?? 0);
}

export function isDescendant(db: Db, candidateId: string, ancestorId: string): boolean {
  if (candidateId === ancestorId) return true;
  for (const a of ancestorsOf(db, candidateId)) {
    if (a.id === ancestorId) return true;
  }
  return false;
}

/** Distinct blob hashes in a subtree (inclusive) — used to refcount on delete. */
export function subtreeHashes(db: Db, id: string): string[] {
  const rows = all<{ blob_hash: string }>(
    db,
    `WITH RECURSIVE sub(id, d) AS (
       SELECT id, 0 FROM nodes WHERE id = ?
       UNION ALL
       SELECT n.id, sub.d + 1 FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE sub.d < 128
     )
     SELECT DISTINCT n.blob_hash AS blob_hash
     FROM nodes n JOIN sub ON n.id = sub.id
     WHERE n.blob_hash IS NOT NULL`,
    [id],
  );
  return rows.map((r) => r.blob_hash);
}

/* ---------- DTO projection ---------- */

/**
 * Row shape returned by `NODE_SELECT`: a node plus its owner's email and the
 * number of *currently usable* shares pointing at it.
 */
export interface NodeDtoRow extends NodeRow {
  owner_email: string;
  share_count: number;
}

const NODE_SELECT = `
  SELECT n.id, n.parent_id, n.root, n.name, n.kind, n.blob_hash, n.size, n.mime,
         n.owner_id, n.created_at, n.updated_at,
         COALESCE(u.email, '') AS owner_email,
         (SELECT COUNT(*) FROM shares s
            WHERE s.node_id = n.id
              AND (s.expires_at IS NULL OR s.expires_at > ?)
              AND (s.max_downloads IS NULL OR s.download_count < s.max_downloads)) AS share_count
  FROM nodes n LEFT JOIN users u ON u.id = n.owner_id`;

/** Allowlisted ORDER BY fragments — never built from caller input. */
const ORDER_BY: Record<string, string> = {
  'name:asc': 'n.name COLLATE NOCASE ASC',
  'name:desc': 'n.name COLLATE NOCASE DESC',
  'size:asc': 'n.size ASC, n.name COLLATE NOCASE ASC',
  'size:desc': 'n.size DESC, n.name COLLATE NOCASE ASC',
  'mtime:asc': 'n.updated_at ASC, n.name COLLATE NOCASE ASC',
  'mtime:desc': 'n.updated_at DESC, n.name COLLATE NOCASE ASC',
};

export function orderFragment(sort: string, dir: string): string {
  return ORDER_BY[`${sort}:${dir}`] ?? ORDER_BY['name:asc'] as string;
}

export function nodeDtoRow(db: Db, id: string): NodeDtoRow | undefined {
  return get<NodeDtoRow>(db, `${NODE_SELECT} WHERE n.id = ?`, [Date.now(), id]);
}

export function childDtoRows(db: Db, parentId: string, sort: string, dir: string): NodeDtoRow[] {
  const order = orderFragment(sort, dir);
  return all<NodeDtoRow>(
    db,
    `${NODE_SELECT} WHERE n.parent_id = ?
     ORDER BY (CASE n.kind WHEN 'folder' THEN 0 ELSE 1 END), ${order}`,
    [Date.now(), parentId],
  );
}

/** Name search scoped to the roots the caller may read. */
export function searchDtoRows(db: Db, roots: string[], pattern: string, limit: number): NodeDtoRow[] {
  const placeholders = roots.map(() => '?').join(', ');
  return all<NodeDtoRow>(
    db,
    `${NODE_SELECT}
     WHERE n.root IN (${placeholders}) AND n.parent_id IS NOT NULL AND n.name LIKE ? ESCAPE '\\'
     ORDER BY (CASE n.kind WHEN 'folder' THEN 0 ELSE 1 END), n.name COLLATE NOCASE ASC
     LIMIT ?`,
    [Date.now(), ...roots, pattern, limit],
  );
}
