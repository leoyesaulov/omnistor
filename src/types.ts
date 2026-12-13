/**
 * Wire types shared by the server and the browser bundle.
 * This file is the contract between src/ and web/src/ — change it deliberately.
 *
 * Two conventions hold everywhere, so neither side has to guess:
 *
 *   Envelopes.   Responses are the bare DTO or a bare array of DTOs. There is no
 *                `{data: ...}` / `{results: ...}` wrapper anywhere. The two
 *                exceptions are named types that are themselves objects with
 *                fields: ListingDTO and CompleteUploadResponse.
 *   Timestamps.  Every `*At` field is epoch **milliseconds** (Date.now()), never
 *                seconds. Pass straight to `new Date(ms)`.
 *
 * Errors are always `ApiErrorBody`, at every status. A 429 additionally carries a
 * standard `Retry-After` response header, which is where a client should read the
 * backoff from — it is deliberately not duplicated in the body.
 */

export type NodeKind = 'file' | 'folder';

/** 'shared' = the common space; 'user:<id>' = one person's private home. */
export type RootId = string;

export interface NodeDTO {
  id: string;
  parentId: string | null;
  root: RootId;
  name: string;
  kind: NodeKind;
  /** null for folders */
  size: number | null;
  /** Advisory only: used for list icons. Never sent back as a response Content-Type. */
  mime: string | null;
  ownerEmail: string;
  createdAt: number;
  updatedAt: number;
  /**
   * Whether the calling user may rename, move or delete this node — decided by
   * `canManage` in src/acl.ts. The client must not re-derive this from
   * ownerEmail/isAdmin: the rules differ per root kind, and roots are never
   * modifiable regardless of who is asking.
   */
  canModify: boolean;
  /** Present on files that currently have at least one active share. */
  shareCount?: number;
}

export interface RootDTO {
  id: string;
  root: RootId;
  label: string;
  kind: 'shared' | 'home';
  writable: boolean;
}

export interface MeDTO {
  email: string;
  displayName: string;
  isAdmin: boolean;
  roots: RootDTO[];
  usage: { bytes: number; quotaBytes: number | null };
  limits: { maxFileSize: number; chunkSize: number };
  /**
   * Server-wide stored bytes against `STORAGE_QUOTA_BYTES`. Filled only for
   * admins; null for everyone else.
   */
  storage: { usedBytes: number; quotaBytes: number | null } | null;
  /**
   * Origin of the direct-LAN ingress, or null when there is no LAN path. The
   * client compares it against its own origin to decide whether to offer
   * enrollment — it must not guess from the hostname.
   */
  lanBaseUrl: string | null;
}

/** One enrolled device in the "local access" list. */
export interface LanSessionDTO {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  /** True for the session that authenticated this very request. */
  current: boolean;
}

export interface BreadcrumbEntry {
  id: string;
  name: string;
}

export interface ListingDTO {
  node: NodeDTO;
  breadcrumbs: BreadcrumbEntry[];
  children: NodeDTO[];
  /** Caller may create/upload into this folder. */
  canWrite: boolean;
}

export interface CreateFolderRequest {
  parentId: string;
  name: string;
  kind: 'folder';
}

/** Rename (`name`), move (`parentId`), or both. Omitted fields are left alone. */
export interface UpdateNodeRequest {
  name?: string;
  parentId?: string;
}

export type SortField = 'name' | 'size' | 'mtime';
export type SortDir = 'asc' | 'desc';

export interface SearchResultDTO extends NodeDTO {
  /** Human-readable parent path, e.g. "Shared / Photos / 2026". */
  path: string;
}

/* ---------- chunked upload ---------- */

export interface CreateUploadRequest {
  name: string;
  size: number;
  parentId: string;
  mime?: string | null;
}

export interface UploadTicketDTO {
  uploadId: string;
  chunkSize: number;
  chunkCount: number;
  /** Indices the server already holds; lets a client resume. */
  received: number[];
}

export interface CompleteUploadResponse {
  node: NodeDTO;
  /** True when the bytes already existed and were de-duplicated. */
  deduplicated: boolean;
}

/* ---------- shares ---------- */

export interface ShareDTO {
  token: string;
  url: string;
  nodeId: string;
  nodeName: string;
  createdAt: number;
  expiresAt: number | null;
  maxDownloads: number | null;
  downloadCount: number;
}

export interface CreateShareRequest {
  nodeId: string;
  /** Seconds from now; null/omitted means never expires. */
  expiresIn?: number | null;
  maxDownloads?: number | null;
}

/* ---------- errors ---------- */

export type ApiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'invalid'
  | 'too_large'
  | 'quota_exceeded'
  | 'insufficient_storage'
  | 'storage_full'
  | 'rate_limited'
  | 'gone'
  | 'internal';

export interface ApiErrorBody {
  error: { code: ApiErrorCode; message: string };
}
