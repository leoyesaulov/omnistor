/**
 * API client for the Omnistor server, plus the chunked uploader.
 *
 * Cloudflare caps a single request body at 100 MB, so every upload goes through the three-step
 * chunk protocol (create ticket -> PUT each chunk -> complete). That also buys resume and
 * parallelism. Everything here uses `fetch`; no XHR.
 */
import type {
  ApiErrorBody,
  ApiErrorCode,
  CompleteUploadResponse,
  CreateShareRequest,
  CreateUploadRequest,
  LanSessionDTO,
  ListingDTO,
  MeDTO,
  NodeDTO,
  SearchResultDTO,
  ShareDTO,
  SortDir,
  SortField,
  UploadTicketDTO,
} from '../../src/types.ts';
import { toastError } from './toast.ts';

/* ------------------------------------------------------------------ errors */

export class ApiError extends Error {
  code: ApiErrorCode = 'internal';
  status = 0;
  /** The raw message the server sent, if any. */
  serverMessage = '';
  /** Seconds from the server's `Retry-After` header, when it sent one. */
  retryAfterMs: number | null = null;

  constructor(code: ApiErrorCode, message: string, status: number, retryAfterMs: number | null = null) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.serverMessage = message;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * The server sends a standard `Retry-After` on 429 (src/http.ts). Obeying it beats
 * guessing, and it keeps the client from hammering a bucket that has not refilled.
 */
function parseRetryAfter(res: Response): number | null {
  const raw = res.headers?.get?.('Retry-After');
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.min(Math.max(at - Date.now(), 0), 60_000);
  return null;
}

function statusToCode(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'invalid';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 410:
      return 'gone';
    case 413:
      return 'too_large';
    case 429:
      return 'rate_limited';
    case 507:
      return 'insufficient_storage';
    default:
      return status >= 500 ? 'internal' : 'invalid';
  }
}

export function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

export function asApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof Error) return new ApiError('internal', err.message, 0);
  return new ApiError('internal', String(err), 0);
}

/** Specific, actionable wording for the error codes that actually mean something to a user. */
export function describeError(err: unknown): string {
  const e = asApiError(err);
  switch (e.code) {
    case 'quota_exceeded':
      return 'You are out of storage. Delete something or ask an admin to raise your quota.';
    case 'insufficient_storage':
      return 'The server is low on disk space, so new uploads are being refused. Try again later.';
    case 'storage_full':
      return "The server's storage limit has been reached. Ask an admin to free space or raise the limit.";
    case 'too_large':
      return 'That file is bigger than the per-file limit allowed on this server.';
    case 'rate_limited':
      return 'Too many requests in a row. Wait a few seconds and try again.';
    case 'unauthorized':
      return 'Your Cloudflare Access session expired. Reload the page to sign in again.';
    case 'forbidden':
      return 'You do not have permission to do that.';
    case 'not_found':
      return 'That item no longer exists. Refresh to see the current contents.';
    case 'conflict':
      return 'Something with that name already exists here.';
    case 'gone':
      return 'That share link is no longer available.';
    default:
      return e.serverMessage || 'Something went wrong. Please try again.';
  }
}

/** Shows an error as a toast, with the server's own wording as the detail line. */
export function reportError(err: unknown, context?: string): ApiError {
  const e = asApiError(err);
  const headline = describeError(e);
  const detail = e.serverMessage && e.serverMessage !== headline ? e.serverMessage : undefined;
  toastError(context ? `${context}: ${headline}` : headline, detail);
  return e;
}

/* ------------------------------------------------------------------ fetch */

async function parseError(res: Response): Promise<ApiError> {
  let code = statusToCode(res.status);
  let message = '';
  try {
    const body = (await res.json()) as Partial<ApiErrorBody> | null;
    const inner = body?.error;
    if (inner && typeof inner === 'object') {
      if (typeof inner.code === 'string') code = inner.code;
      if (typeof inner.message === 'string') message = inner.message;
    }
  } catch {
    /* non-JSON body (e.g. a Cloudflare Access interstitial) */
  }
  if (!message && res.status === 0) message = 'Network error.';
  return new ApiError(code, message, res.status, parseRetryAfter(res));
}

interface RequestOptions {
  method?: string;
  json?: unknown;
  body?: BodyInit;
  contentType?: string;
  signal?: AbortSignal;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: BodyInit | undefined = opts.body;
  if (opts.json !== undefined) {
    // Only application/json and application/octet-stream are accepted by the server; neither can
    // be produced by a cross-origin HTML form, which is half of the CSRF story.
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.json);
  } else if (opts.contentType) {
    headers['content-type'] = opts.contentType;
  }

  let res: Response;
  try {
    res = await fetch(path, {
      method: opts.method ?? 'GET',
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'follow',
      signal: opts.signal,
    });
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new ApiError('internal', 'Could not reach the server. Check your connection.', 0);
  }

  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError('internal', 'The server sent a response the app could not read.', res.status);
  }
}

/**
 * types.ts pins responses to the bare DTO or a bare array of DTOs — no envelope. These
 * stay as narrow runtime guards so a malformed response surfaces as an empty list rather
 * than a crash mid-render.
 */
function asList<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asOne<T>(value: unknown): T {
  return value as T;
}

/* ------------------------------------------------------------------ endpoints */

export const api = {
  me(): Promise<MeDTO> {
    return request<MeDTO>('/api/me');
  },

  async listChildren(
    nodeId: string,
    sort: SortField,
    dir: SortDir,
    signal?: AbortSignal,
  ): Promise<ListingDTO> {
    const qs = new URLSearchParams({ sort, dir });
    return request<ListingDTO>(`/api/nodes/${encodeURIComponent(nodeId)}/children?${qs}`, {
      signal,
    });
  },

  async search(q: string, signal?: AbortSignal): Promise<SearchResultDTO[]> {
    const qs = new URLSearchParams({ q });
    const raw = await request<unknown>(`/api/search?${qs}`, { signal });
    return asList<SearchResultDTO>(raw);
  },

  async createFolder(parentId: string, name: string): Promise<NodeDTO> {
    const raw = await request<unknown>('/api/nodes', {
      method: 'POST',
      json: { parentId, name, kind: 'folder' },
    });
    return asOne<NodeDTO>(raw);
  },

  async updateNode(
    nodeId: string,
    patch: { name?: string; parentId?: string },
  ): Promise<NodeDTO> {
    const raw = await request<unknown>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'PATCH',
      json: patch,
    });
    return asOne<NodeDTO>(raw);
  },

  deleteNode(nodeId: string): Promise<void> {
    return request<void>(`/api/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' });
  },

  downloadUrl(nodeId: string): string {
    return `/api/nodes/${encodeURIComponent(nodeId)}/download`;
  },

  async createShare(req: CreateShareRequest): Promise<ShareDTO> {
    const raw = await request<unknown>('/api/shares', { method: 'POST', json: req });
    return asOne<ShareDTO>(raw);
  },

  async listShares(signal?: AbortSignal): Promise<ShareDTO[]> {
    const raw = await request<unknown>('/api/shares', { signal });
    return asList<ShareDTO>(raw);
  },

  revokeShare(token: string): Promise<void> {
    return request<void>(`/api/shares/${encodeURIComponent(token)}`, { method: 'DELETE' });
  },

  /* ---- fast local access ---- */

  /**
   * Mints a single-use handoff and returns the URL to navigate to. Must be a
   * real navigation to the LAN origin: that is what lets the LAN origin set a
   * cookie of its own, which it could never do from a cross-origin fetch.
   */
  async createLanSession(): Promise<{ handoffUrl: string }> {
    return request<{ handoffUrl: string }>('/api/lan/sessions', { method: 'POST', json: {} });
  },

  async listLanSessions(signal?: AbortSignal): Promise<LanSessionDTO[]> {
    const raw = await request<{ sessions?: unknown }>('/api/lan/sessions', { signal });
    return asList<LanSessionDTO>(raw?.sessions ?? []);
  },

  revokeLanSession(id: string): Promise<void> {
    return request<void>(`/api/lan/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  /**
   * Unauthenticated, and deliberately uninformative: it exists so a device
   * that is NOT enrolled can still be told where to go and enrol.
   */
  lanBootstrap(): Promise<{ publicBaseUrl: string }> {
    return request<{ publicBaseUrl: string }>('/lan/bootstrap');
  },

  /* ---- chunked upload protocol ---- */

  createUpload(req: CreateUploadRequest): Promise<UploadTicketDTO> {
    return request<UploadTicketDTO>('/api/uploads', { method: 'POST', json: req });
  },

  getUpload(uploadId: string): Promise<UploadTicketDTO> {
    return request<UploadTicketDTO>(`/api/uploads/${encodeURIComponent(uploadId)}`);
  },

  putChunk(uploadId: string, index: number, chunk: Blob, signal: AbortSignal): Promise<void> {
    return request<void>(`/api/uploads/${encodeURIComponent(uploadId)}/${index}`, {
      method: 'PUT',
      body: chunk,
      contentType: 'application/octet-stream',
      signal,
    });
  },

  completeUpload(uploadId: string): Promise<CompleteUploadResponse> {
    return request<CompleteUploadResponse>(
      `/api/uploads/${encodeURIComponent(uploadId)}/complete`,
      { method: 'POST', json: {} },
    );
  },

  abortUpload(uploadId: string): Promise<void> {
    return request<void>(`/api/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE' });
  },
};

/* ------------------------------------------------------------------ uploader */

export type UploadStatus = 'queued' | 'preparing' | 'uploading' | 'paused' | 'error' | 'done';

export interface UploadItem {
  /** Local id, stable for the lifetime of the tab. */
  id: string;
  file: File;
  name: string;
  size: number;
  parentId: string;
  /** Label of the destination folder, for the queue UI. */
  parentName: string;
  uploadId: string | null;
  chunkSize: number;
  chunkCount: number;
  /** Chunk indices the server has acknowledged. */
  received: Set<number>;
  /** Bytes the server has acknowledged — never bytes merely queued. */
  ackedBytes: number;
  status: UploadStatus;
  error: string | null;
  errorCode: ApiErrorCode | null;
  /** Wall clock when the current upload leg started, for the speed estimate. */
  legStartedAt: number;
  legStartBytes: number;
  resumed: boolean;
  deduplicated: boolean;
  node: NodeDTO | null;
}

/** What we persist so a reloaded tab can offer to resume. */
export interface StoredTicket {
  uploadId: string;
  name: string;
  size: number;
  parentId: string;
  parentName: string;
  chunkSize: number;
  chunkCount: number;
  createdAt: number;
}

const TICKET_KEY = 'omnistor.uploads.v1';
const TICKET_TTL_MS = 24 * 3600 * 1000; // server sweeps abandoned staging after 24h
// Six in flight saturates a 2.5 GbE LAN link without pushing the server's
// in-RAM chunk buffers past its memory limit; FILE_CONCURRENCY stays at 1 so
// that ceiling does not multiply per file.
const CHUNK_CONCURRENCY = 6;
const FILE_CONCURRENCY = 1;
const CHUNK_ATTEMPTS = 4;

function loadTickets(): StoredTicket[] {
  try {
    const raw = localStorage.getItem(TICKET_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed.filter((t): t is StoredTicket => {
      if (!t || typeof t !== 'object') return false;
      const rec = t as Record<string, unknown>;
      return (
        typeof rec['uploadId'] === 'string' &&
        typeof rec['name'] === 'string' &&
        typeof rec['size'] === 'number' &&
        typeof rec['parentId'] === 'string' &&
        typeof rec['createdAt'] === 'number' &&
        now - (rec['createdAt'] as number) < TICKET_TTL_MS
      );
    });
  } catch {
    return [];
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Transient failures are worth retrying; a quota or size rejection never is. */
function isRetryable(err: ApiError): boolean {
  if (err.code === 'rate_limited' || err.code === 'internal') return true;
  return err.status === 0 || err.status >= 500;
}

function backoffDelay(attempt: number, code: ApiErrorCode, retryAfterMs: number | null = null): number {
  if (retryAfterMs !== null) return retryAfterMs + Math.round(Math.random() * 400);
  const base = code === 'rate_limited' ? 2000 : 500;
  return Math.round(base * Math.pow(3, attempt) + Math.random() * 400);
}

/**
 * Runs the upload queue: one file at a time, three chunks in parallel within that file.
 * Mutable item objects with a replaced container array; components subscribe and re-render.
 */
export class UploadManager {
  items: UploadItem[] = [];

  #listeners = new Set<() => void>();
  #controllers = new Map<string, AbortController>();
  #tickets: StoredTicket[] = loadTickets();
  #activeCount = 0;
  #seq = 0;
  #onFinished: ((parentId: string) => void) | null = null;

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => {
      this.#listeners.delete(fn);
    };
  }

  /** Called after a file completes, so the listing can refresh. */
  onFinished(fn: (parentId: string) => void): void {
    this.#onFinished = fn;
  }

  #emit(): void {
    this.items = [...this.items];
    for (const fn of this.#listeners) fn();
  }

  /* ---- persisted tickets ---- */

  #persist(): void {
    try {
      localStorage.setItem(TICKET_KEY, JSON.stringify(this.#tickets));
    } catch {
      /* private mode / storage full: resume is a nicety, not a requirement */
    }
  }

  #saveTicket(t: StoredTicket): void {
    this.#tickets = [...this.#tickets.filter((x) => x.uploadId !== t.uploadId), t];
    this.#persist();
  }

  #dropTicket(uploadId: string): void {
    this.#tickets = this.#tickets.filter((x) => x.uploadId !== uploadId);
    this.#persist();
  }

  /** Tickets from a previous page load that no queue item has claimed yet. */
  resumableTickets(): StoredTicket[] {
    const claimed = new Set(this.items.map((i) => i.uploadId).filter(Boolean));
    return this.#tickets.filter((t) => !claimed.has(t.uploadId));
  }

  /** Forget (and abort server-side) every unclaimed ticket. */
  async discardResumable(): Promise<void> {
    const tickets = this.resumableTickets();
    for (const t of tickets) this.#dropTicket(t.uploadId);
    this.#emit();
    await Promise.all(tickets.map((t) => api.abortUpload(t.uploadId).catch(() => undefined)));
  }

  /* ---- queue control ---- */

  enqueue(files: File[], parentId: string, parentName: string): void {
    for (const file of files) {
      const match = this.resumableTickets().find(
        (t) => t.name === file.name && t.size === file.size && t.parentId === parentId,
      );
      const item: UploadItem = {
        id: `u${++this.#seq}-${Date.now().toString(36)}`,
        file,
        name: file.name,
        size: file.size,
        parentId,
        parentName,
        uploadId: match ? match.uploadId : null,
        chunkSize: match ? match.chunkSize : 0,
        chunkCount: match ? match.chunkCount : 0,
        received: new Set<number>(),
        ackedBytes: 0,
        status: 'queued',
        error: null,
        errorCode: null,
        legStartedAt: 0,
        legStartBytes: 0,
        resumed: Boolean(match),
        deduplicated: false,
        node: null,
      };
      this.items.push(item);
    }
    this.#emit();
    this.#pump();
  }

  pause(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (!item || (item.status !== 'uploading' && item.status !== 'preparing' && item.status !== 'queued')) {
      return;
    }
    item.status = 'paused';
    this.#controllers.get(id)?.abort();
    this.#emit();
  }

  resume(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (!item || (item.status !== 'paused' && item.status !== 'error')) return;
    item.status = 'queued';
    item.error = null;
    item.errorCode = null;
    this.#emit();
    this.#pump();
  }

  cancel(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    this.#controllers.get(id)?.abort();
    this.#controllers.delete(id);
    if (item.uploadId) {
      const uploadId = item.uploadId;
      this.#dropTicket(uploadId);
      void api.abortUpload(uploadId).catch(() => undefined);
    }
    this.items = this.items.filter((i) => i.id !== id);
    this.#emit();
    this.#pump();
  }

  /**
   * Re-attach files the user picked after a reload to tickets persisted in localStorage.
   * Returns how many of the picked files matched a stored ticket.
   */
  resumeWithFiles(files: File[]): number {
    const tickets = this.resumableTickets();
    let matched = 0;
    for (const file of files) {
      const ticket = tickets.find((t) => t.name === file.name && t.size === file.size);
      if (!ticket) continue;
      matched++;
      this.enqueue([file], ticket.parentId, ticket.parentName);
    }
    return matched;
  }

  clearFinished(): void {
    this.items = this.items.filter((i) => i.status !== 'done');
    this.#emit();
  }

  get activeBytes(): { done: number; total: number } {
    let done = 0;
    let total = 0;
    for (const i of this.items) {
      total += i.size;
      done += i.status === 'done' ? i.size : i.ackedBytes;
    }
    return { done, total };
  }

  #pump(): void {
    while (this.#activeCount < FILE_CONCURRENCY) {
      const next = this.items.find((i) => i.status === 'queued');
      if (!next) return;
      this.#activeCount++;
      next.status = 'preparing';
      this.#emit();
      void this.#run(next).finally(() => {
        this.#activeCount--;
        this.#emit();
        this.#pump();
      });
    }
  }

  async #run(item: UploadItem): Promise<void> {
    const ctrl = new AbortController();
    this.#controllers.set(item.id, ctrl);
    try {
      await this.#prepare(item, ctrl);
      if (item.status !== 'uploading') return;
      await this.#sendChunks(item, ctrl);
      if (item.status !== 'uploading') return;

      const uploadId = item.uploadId;
      if (!uploadId) throw new ApiError('internal', 'Upload ticket was lost.', 0);
      const res = await api.completeUpload(uploadId);
      item.status = 'done';
      item.ackedBytes = item.size;
      item.node = res?.node ?? null;
      item.deduplicated = Boolean(res?.deduplicated);
      this.#dropTicket(uploadId);
      this.#onFinished?.(item.parentId);
    } catch (err) {
      // A pause or a cancel aborts the in-flight fetch; that is not a failure.
      if (item.status === 'paused') return;
      if (isAbort(err) && !this.items.some((i) => i.id === item.id)) return;
      const e = asApiError(err);
      item.status = 'error';
      item.error = describeError(e);
      item.errorCode = e.code;
      toastError(`${item.name}: ${item.error}`, e.serverMessage || undefined);
    } finally {
      this.#controllers.delete(item.id);
      this.#emit();
    }
  }

  /** Obtain or refresh the ticket, and learn which chunks the server already holds. */
  async #prepare(item: UploadItem, ctrl: AbortController): Promise<void> {
    let ticket: UploadTicketDTO | null = null;

    if (item.uploadId) {
      try {
        ticket = await api.getUpload(item.uploadId);
      } catch (err) {
        if (isAbort(err)) throw err;
        // Staging is gone (swept or already completed): start over.
        this.#dropTicket(item.uploadId);
        item.uploadId = null;
        item.resumed = false;
      }
    }

    if (!ticket) {
      ticket = await api.createUpload({
        name: item.name,
        size: item.size,
        parentId: item.parentId,
        mime: item.file.type || null,
      });
    }

    if (!ticket?.uploadId || !ticket.chunkSize || ticket.chunkCount <= 0) {
      throw new ApiError('internal', 'The server returned an unusable upload ticket.', 0);
    }

    item.uploadId = ticket.uploadId;
    item.chunkSize = ticket.chunkSize;
    item.chunkCount = ticket.chunkCount;
    item.received = new Set(Array.isArray(ticket.received) ? ticket.received : []);
    item.ackedBytes = [...item.received].reduce((sum, i) => sum + this.#chunkLength(item, i), 0);
    if (item.received.size > 0) item.resumed = true;

    this.#saveTicket({
      uploadId: ticket.uploadId,
      name: item.name,
      size: item.size,
      parentId: item.parentId,
      parentName: item.parentName,
      chunkSize: ticket.chunkSize,
      chunkCount: ticket.chunkCount,
      createdAt: Date.now(),
    });

    if (ctrl.signal.aborted || item.status === 'paused') return;
    item.status = 'uploading';
    item.legStartedAt = Date.now();
    item.legStartBytes = item.ackedBytes;
    this.#emit();
  }

  #chunkLength(item: UploadItem, index: number): number {
    const start = index * item.chunkSize;
    return Math.max(0, Math.min(item.chunkSize, item.size - start));
  }

  /** Up to CHUNK_CONCURRENCY chunks in flight; indices already in `received` are skipped. */
  async #sendChunks(item: UploadItem, ctrl: AbortController): Promise<void> {
    const missing: number[] = [];
    for (let i = 0; i < item.chunkCount; i++) if (!item.received.has(i)) missing.push(i);

    let cursor = 0;
    let failure: unknown = null;

    const worker = async (): Promise<void> => {
      while (failure === null && item.status === 'uploading' && !ctrl.signal.aborted) {
        const index = missing[cursor++];
        if (index === undefined) return;
        try {
          await this.#sendChunk(item, index, ctrl);
        } catch (err) {
          failure = err;
          ctrl.abort();
          return;
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.min(CHUNK_CONCURRENCY, Math.max(1, missing.length)); i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    if (failure !== null) throw failure;
  }

  async #sendChunk(item: UploadItem, index: number, ctrl: AbortController): Promise<void> {
    const uploadId = item.uploadId;
    if (!uploadId) throw new ApiError('internal', 'Upload ticket was lost.', 0);
    const start = index * item.chunkSize;
    const end = Math.min(start + item.chunkSize, item.size);

    for (let attempt = 0; attempt < CHUNK_ATTEMPTS; attempt++) {
      if (item.status !== 'uploading') throw new DOMException('Aborted', 'AbortError');
      try {
        await api.putChunk(uploadId, index, item.file.slice(start, end), ctrl.signal);
        item.received.add(index);
        item.ackedBytes = Math.min(item.size, item.ackedBytes + (end - start));
        this.#emit();
        return;
      } catch (err) {
        if (isAbort(err)) throw err;
        const e = asApiError(err);
        if (!isRetryable(e) || attempt === CHUNK_ATTEMPTS - 1) throw e;
        await sleep(backoffDelay(attempt, e.code, e.retryAfterMs), ctrl.signal);
      }
    }
  }
}

export const uploads = new UploadManager();
