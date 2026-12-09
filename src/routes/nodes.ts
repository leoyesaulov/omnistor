/**
 * The folder tree: listing, search, folder creation, rename/move, delete.
 */
import { Hono } from 'hono';
import type { Actor, AppCtx, AuthEnv } from '../auth.ts';
import { assertCan, canManage, canWrite, readableRoots } from '../acl.ts';
import {
  ancestorsOf,
  childDtoRows,
  depthOf,
  isDescendant,
  newNodeId,
  nodeById,
  nodeDtoRow,
  run,
  searchDtoRows,
  subtreeHashes,
  subtreeHeight,
  tx,
  type Db,
  type NodeDtoRow,
} from '../db.ts';
import { unlinkIfUnreferenced } from '../blobs.ts';
import { ApiError, readJsonObject, requireNodeId, validateName } from '../http.ts';
import type { BreadcrumbEntry, ListingDTO, NodeDTO, SearchResultDTO, SortDir, SortField } from '../types.ts';

/** Without a cap, a deep tree turns recursive delete and breadcrumbs into DoS. */
export const MAX_DEPTH = 64;
const MAX_SEARCH_RESULTS = 200;

export function toNodeDTO(row: NodeDtoRow, actor: Actor): NodeDTO {
  const dto: NodeDTO = {
    id: row.id,
    parentId: row.parent_id,
    root: row.root,
    name: row.name,
    kind: row.kind,
    size: row.kind === 'file' ? Number(row.size ?? 0) : null,
    mime: row.mime,
    ownerEmail: row.owner_email,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    canModify: canManage(actor, row),
  };
  if (row.kind === 'file' && Number(row.share_count) > 0) dto.shareCount = Number(row.share_count);
  return dto;
}

function requireDto(db: Db, id: string): NodeDtoRow {
  const row = nodeDtoRow(db, id);
  if (row === undefined) throw new ApiError('not_found', 'no such node');
  return row;
}

function breadcrumbsFor(db: Db, id: string): BreadcrumbEntry[] {
  const self = nodeById(db, id);
  if (self === undefined) return [];
  const chain = ancestorsOf(db, id).reverse();
  return [...chain, self].map((n) => ({ id: n.id, name: n.name }));
}

function parseSort(raw: string | undefined): SortField {
  return raw === 'size' || raw === 'mtime' ? raw : 'name';
}

function parseDir(raw: string | undefined): SortDir {
  return raw === 'desc' ? 'desc' : 'asc';
}

/** Escapes the LIKE metacharacters; the query itself stays a bound parameter. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function isUniqueViolation(err: unknown): boolean {
  const msg = (err as Error).message ?? '';
  return msg.includes('UNIQUE constraint failed');
}

export function nodeRoutes(ctx: AppCtx): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, cfg } = ctx;

  app.get('/nodes/:id/children', (c) => {
    const actor = c.get('actor');
    const id = requireNodeId(c.req.param('id'));
    const row = requireDto(db, id);
    assertCan(actor, row, 'read');
    if (row.kind !== 'folder') throw new ApiError('invalid', 'not a folder');

    const sort = parseSort(c.req.query('sort'));
    const dir = parseDir(c.req.query('dir'));
    const body: ListingDTO = {
      node: toNodeDTO(row, actor),
      breadcrumbs: breadcrumbsFor(db, id),
      children: childDtoRows(db, id, sort, dir).map((r) => toNodeDTO(r, actor)),
      canWrite: canWrite(actor, row),
    };
    return c.json(body);
  });

  app.get('/search', (c) => {
    const actor = c.get('actor');
    const q = (c.req.query('q') ?? '').normalize('NFC').trim();
    if (q.length === 0) return c.json([] satisfies SearchResultDTO[]);
    if (q.length > 128) throw new ApiError('invalid', 'query is too long');

    // Scoped to the roots this caller may read — never the whole table.
    const rows = searchDtoRows(db, readableRoots(actor), likePattern(q), MAX_SEARCH_RESULTS);
    const out: SearchResultDTO[] = rows.map((row) => ({
      ...toNodeDTO(row, actor),
      path: ancestorsOf(db, row.id).reverse().map((n) => n.name).join(' / '),
    }));
    return c.json(out);
  });

  app.post('/nodes', async (c) => {
    const actor = c.get('actor');
    const body = await readJsonObject(c);
    const name = validateName(body['name']);
    const parentId = requireNodeId(body['parentId'], 'parentId');

    const parent = requireDto(db, parentId);
    assertCan(actor, parent, 'read');
    assertCan(actor, parent, 'write');
    if (depthOf(db, parentId) + 1 > MAX_DEPTH) throw new ApiError('invalid', `folders may not nest deeper than ${MAX_DEPTH}`);

    const now = Date.now();
    const id = newNodeId();
    try {
      run(
        db,
        `INSERT INTO nodes (id, parent_id, root, name, kind, blob_hash, size, mime, owner_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'folder', NULL, NULL, NULL, ?, ?, ?)`,
        [id, parentId, parent.root, name, actor.id, now, now],
      );
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError('conflict', 'an item with that name already exists here');
      throw err;
    }
    return c.json(toNodeDTO(requireDto(db, id), actor), 201);
  });

  app.patch('/nodes/:id', async (c) => {
    const actor = c.get('actor');
    const id = requireNodeId(c.req.param('id'));
    const current = requireDto(db, id);
    assertCan(actor, current, 'read');
    assertCan(actor, current, 'manage');

    const body = await readJsonObject(c);
    const wantsRename = body['name'] !== undefined;
    const wantsMove = body['parentId'] !== undefined;
    if (!wantsRename && !wantsMove) throw new ApiError('invalid', 'nothing to change: supply name and/or parentId');

    const newName = wantsRename ? validateName(body['name']) : current.name;
    let newParentId = current.parent_id as string;
    let newRoot = current.root;

    if (wantsMove) {
      newParentId = requireNodeId(body['parentId'], 'parentId');
      const parent = requireDto(db, newParentId);
      assertCan(actor, parent, 'read');
      assertCan(actor, parent, 'write');

      // A folder cannot be moved inside itself: that orphans a cycle, which
      // would make recursive delete and breadcrumb walks loop forever.
      if (isDescendant(db, newParentId, id)) throw new ApiError('invalid', 'a folder cannot be moved into itself or its own descendant');

      const resultingDepth = depthOf(db, newParentId) + 1 + subtreeHeight(db, id);
      if (resultingDepth > MAX_DEPTH) throw new ApiError('invalid', `the move would nest deeper than ${MAX_DEPTH}`);

      newRoot = parent.root;
    }

    const now = Date.now();
    try {
      tx(db, () => {
        run(db, 'UPDATE nodes SET name = ?, parent_id = ?, root = ?, updated_at = ? WHERE id = ?', [newName, newParentId, newRoot, now, id]);
        if (newRoot !== current.root) {
          // `root` is denormalized onto every row for cheap ACL checks, so the
          // whole subtree has to follow the move.
          run(
            db,
            `WITH RECURSIVE sub(id, d) AS (
               SELECT id, 0 FROM nodes WHERE id = ?
               UNION ALL
               SELECT n.id, sub.d + 1 FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE sub.d < 128
             )
             UPDATE nodes SET root = ?, updated_at = ? WHERE id IN (SELECT id FROM sub)`,
            [id, newRoot, now],
          );
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError('conflict', 'an item with that name already exists in the destination');
      throw err;
    }
    return c.json(toNodeDTO(requireDto(db, id), actor));
  });

  app.delete('/nodes/:id', async (c) => {
    const actor = c.get('actor');
    const id = requireNodeId(c.req.param('id'));
    const current = requireDto(db, id);
    assertCan(actor, current, 'read');
    assertCan(actor, current, 'manage');

    // Collect hashes first: after the cascade the rows are gone.
    const hashes = subtreeHashes(db, id);
    run(db, 'DELETE FROM nodes WHERE id = ?', [id]);
    for (const hash of hashes) await unlinkIfUnreferenced(db, cfg, hash);
    return c.body(null, 204);
  });

  return app;
}
