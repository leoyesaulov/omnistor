/**
 * The authorization rules, in one place, consulted by every route.
 *
 *   root 'shared'      → any authenticated user may read and upload;
 *                        rename/move/delete needs owner_id = me, or admin.
 *   root 'user:<id>'   → that user only. Admins included: a private folder
 *                        stays private, which is the whole point of having one.
 */
import type { Actor } from './auth.ts';
import type { NodeRow } from './db.ts';
import { SHARED_ROOT, SHARED_ROOT_NODE, homeRoot, homeRootId } from './db.ts';
import { ApiError } from './http.ts';
import type { RootDTO } from './types.ts';

export type Action = 'read' | 'write' | 'manage';

export type RootKind = 'shared' | 'home' | 'unknown';

const HOME_ROOT_RE = /^user:([1-9][0-9]{0,15})$/;

export function rootKind(root: string): RootKind {
  if (root === SHARED_ROOT) return 'shared';
  if (HOME_ROOT_RE.test(root)) return 'home';
  return 'unknown';
}

/** The owning user id of a `user:<id>` root, or null. */
export function homeRootOwner(root: string): number | null {
  const m = HOME_ROOT_RE.exec(root);
  if (m === null) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) ? id : null;
}

export function isRootNode(node: NodeRow): boolean {
  return node.parent_id === null;
}

/** Visibility of an entire root. */
export function canAccessRoot(actor: Actor, root: string): boolean {
  switch (rootKind(root)) {
    case 'shared':
      return true;
    case 'home':
      return homeRootOwner(root) === actor.id;
    default:
      return false;
  }
}

export function canRead(actor: Actor, node: NodeRow): boolean {
  return canAccessRoot(actor, node.root);
}

/** Creating folders and uploading into a folder. */
export function canWrite(actor: Actor, node: NodeRow): boolean {
  if (node.kind !== 'folder') return false;
  return canAccessRoot(actor, node.root);
}

/** Rename, move and delete. */
export function canManage(actor: Actor, node: NodeRow): boolean {
  // A root is structural; nobody renames, moves or deletes one.
  if (isRootNode(node)) return false;
  switch (rootKind(node.root)) {
    case 'shared':
      return node.owner_id === actor.id || actor.isAdmin;
    case 'home':
      return homeRootOwner(node.root) === actor.id;
    default:
      return false;
  }
}

export function can(actor: Actor, node: NodeRow, action: Action): boolean {
  switch (action) {
    case 'read': return canRead(actor, node);
    case 'write': return canWrite(actor, node);
    case 'manage': return canManage(actor, node);
  }
}

/**
 * Throws the right error for the action.
 *
 * Unreadable nodes are reported as `not_found` rather than `forbidden`, so a
 * caller cannot probe another user's home folder for the existence of an id.
 */
export function assertCan(actor: Actor, node: NodeRow, action: Action): void {
  if (!canRead(actor, node)) throw new ApiError('not_found', 'no such node');
  if (action === 'write' && !canWrite(actor, node)) {
    throw new ApiError(node.kind === 'folder' ? 'forbidden' : 'invalid', node.kind === 'folder' ? 'you may not write here' : 'target is not a folder');
  }
  if (action === 'manage' && !canManage(actor, node)) {
    throw new ApiError('forbidden', isRootNode(node) ? 'a root folder cannot be modified' : 'only the owner (or an admin) may modify this item');
  }
}

/** The roots to show this caller, in display order. */
export function rootsFor(actor: Actor): RootDTO[] {
  return [
    { id: SHARED_ROOT_NODE, root: SHARED_ROOT, label: 'Shared', kind: 'shared', writable: true },
    { id: homeRootId(actor.id), root: homeRoot(actor.id), label: 'My Files', kind: 'home', writable: true },
  ];
}

/** Root keys the caller may search — used to scope the search query. */
export function readableRoots(actor: Actor): string[] {
  return [SHARED_ROOT, homeRoot(actor.id)];
}
