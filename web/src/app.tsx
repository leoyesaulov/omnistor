/**
 * Application shell: identity, root navigation, listing/search, mutations, drag-and-drop upload.
 *
 * There is no login UI — Cloudflare Access has already authenticated the visitor by the time this
 * script runs, and GET /api/me tells us who they are.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  ListingDTO,
  MeDTO,
  NodeDTO,
  RootDTO,
  SearchResultDTO,
  SortDir,
  SortField,
} from '../../src/types.ts';
import { api, reportError, uploads } from './api.ts';
import { Breadcrumb } from './Breadcrumb.tsx';
import { ErrorPanel, FileTable } from './FileTable.tsx';
import type { Row } from './FileTable.tsx';
import { formatBytes, percent } from './format.ts';
import {
  IconAlert,
  IconBolt,
  IconCheck,
  IconClose,
  IconFolderPlus,
  IconHome,
  IconLink,
  IconMenu,
  IconSearch,
  IconShield,
  IconUpload,
  IconUsers,
} from './icons.tsx';
import { LocalAccessView } from './LocalAccessView.tsx';
import { MoveDialog } from './MoveDialog.tsx';
import { ConfirmDialog, PromptDialog } from './prompts.tsx';
import { ShareDialog } from './ShareDialog.tsx';
import { SharesView } from './SharesView.tsx';
import { Progress, UploadQueue, useUploads } from './UploadQueue.tsx';
import type { Toast } from './toast.ts';
import { dismissToast, subscribeToasts, toastError, toastInfo, toastSuccess } from './toast.ts';

type Dialog =
  | { kind: 'newFolder' }
  | { kind: 'rename'; node: NodeDTO }
  | { kind: 'delete'; node: NodeDTO }
  | { kind: 'move'; node: NodeDTO }
  | { kind: 'share'; node: NodeDTO }
  | null;

const SORT_KEY = 'omnistor.sort.v1';

function loadSort(): { field: SortField; dir: SortDir } {
  try {
    const raw = localStorage.getItem(SORT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { field?: unknown; dir?: unknown };
      const field = parsed.field;
      const dir = parsed.dir;
      if (
        (field === 'name' || field === 'size' || field === 'mtime') &&
        (dir === 'asc' || dir === 'desc')
      ) {
        return { field, dir };
      }
    }
  } catch {
    /* ignore */
  }
  return { field: 'name', dir: 'asc' };
}

export function App() {
  const [me, setMe] = useState<MeDTO | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  /** Where to go and enrol, when this origin has no session for us. */
  const [enrolAt, setEnrolAt] = useState<string | null>(null);

  const [tab, setTab] = useState<'files' | 'shares' | 'local'>('files');
  const [folderId, setFolderId] = useState<string | null>(null);
  const [listing, setListing] = useState<ListingDTO | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResultDTO[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [sort, setSort] = useState(loadSort);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const filePicker = useRef<HTMLInputElement | null>(null);
  const resumePicker = useRef<HTMLInputElement | null>(null);
  const searchBox = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);

  const queueItems = useUploads(uploads);
  const resumable = useMemo(
    () => uploads.resumableTickets(),
    // Recomputed whenever the queue changes, which is when tickets are claimed or dropped.
    [queueItems],
  );

  /* ---- identity ---- */
  useEffect(() => {
    api
      .me()
      .then((identity) => {
        setMe(identity);
        setFolderId((current) => current ?? identity.roots[0]?.id ?? null);
      })
      .catch((err: unknown) => {
        setBootError(reportError(err, 'Could not load your account').message);
        // A 401 here almost always means one thing: this is the LAN address and
        // the browser is not enrolled on it. Cloudflare would have handled an
        // unauthenticated visitor at the public address long before this code
        // ran, so there is no point offering the hint there.
        const status = (err as { status?: number } | null)?.status;
        if (status !== 401 && status !== 403) return;
        api
          .lanBootstrap()
          .then(({ publicBaseUrl }) => {
            if (publicBaseUrl && publicBaseUrl !== window.location.origin) setEnrolAt(publicBaseUrl);
          })
          .catch(() => {
            /* No LAN ingress configured, so there is nothing to suggest. */
          });
      });
  }, []);

  /* ---- listing ---- */
  const refresh = useCallback(() => setRefreshToken((n) => n + 1), []);

  useEffect(() => {
    if (!folderId || tab !== 'files' || query) return;
    const ctrl = new AbortController();
    setLoading(true);
    setListError(null);
    api
      .listChildren(folderId, sort.field, sort.dir, ctrl.signal)
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setListing(data);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setListError(reportError(err, 'Could not open that folder').message);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [folderId, sort.field, sort.dir, tab, query, refreshToken]);

  /* ---- search (debounced) ---- */
  useEffect(() => {
    const trimmed = queryInput.trim();
    const timer = setTimeout(() => setQuery(trimmed), trimmed ? 250 : 0);
    return () => clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    if (!query) {
      setResults(null);
      return;
    }
    const ctrl = new AbortController();
    setSearching(true);
    api
      .search(query, ctrl.signal)
      .then((found) => {
        if (!ctrl.signal.aborted) setResults(found);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setResults([]);
        reportError(err, 'Search failed');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setSearching(false);
      });
    return () => ctrl.abort();
  }, [query, refreshToken]);

  /* ---- uploads refresh the listing they landed in ---- */
  useEffect(() => {
    uploads.onFinished((parentId) => {
      if (parentId === folderId) refresh();
    });
  }, [folderId, refresh]);

  /* ---- persist sort ---- */
  useEffect(() => {
    try {
      localStorage.setItem(SORT_KEY, JSON.stringify(sort));
    } catch {
      /* ignore */
    }
  }, [sort]);

  const canWrite = Boolean(listing?.canWrite) && tab === 'files' && !query;

  /* ---- drag and drop ---- */
  const addFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      if (!folderId || !canWrite) {
        toastInfo('You cannot upload into this folder.');
        return;
      }
      const limit = me?.limits.maxFileSize ?? 0;
      const tooBig = limit > 0 ? files.filter((f) => f.size > limit) : [];
      const ok = tooBig.length > 0 ? files.filter((f) => f.size <= limit) : files;
      for (const f of tooBig) {
        toastError(
          `"${f.name}" is ${formatBytes(f.size)}, over the ${formatBytes(limit)} per-file limit on this server.`,
        );
      }
      if (ok.length === 0) return;
      const name = listing?.node.name ?? 'this folder';
      uploads.enqueue(ok, folderId, name);
    },
    [folderId, canWrite, listing, me],
  );

  useEffect(() => {
    const onDragEnter = (ev: DragEvent): void => {
      if (!ev.dataTransfer?.types.includes('Files')) return;
      ev.preventDefault();
      dragDepth.current++;
      setDragging(true);
    };
    const onDragOver = (ev: DragEvent): void => {
      if (!ev.dataTransfer?.types.includes('Files')) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = canWrite ? 'copy' : 'none';
    };
    const onDragLeave = (): void => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };
    const onDrop = (ev: DragEvent): void => {
      if (!ev.dataTransfer) return;
      ev.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const items = Array.from(ev.dataTransfer.items ?? []);
      const hasDirectory = items.some((item) => {
        const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
        return Boolean(entry?.isDirectory);
      });
      if (hasDirectory) toastInfo('Folders cannot be uploaded yet — drop individual files.');
      addFiles(Array.from(ev.dataTransfer.files));
    };
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [addFiles, canWrite]);

  /* ---- "/" focuses search ---- */
  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key !== '/' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      if (document.body.classList.contains('modal-open')) return;
      ev.preventDefault();
      searchBox.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /* ---- mutations ---- */
  const createFolder = async (name: string): Promise<void> => {
    if (!folderId) return;
    setBusy(true);
    try {
      await api.createFolder(folderId, name);
      setDialog(null);
      refresh();
      toastSuccess(`Folder "${name}" created.`);
    } catch (err) {
      reportError(err, 'Could not create the folder');
    } finally {
      setBusy(false);
    }
  };

  const rename = async (node: NodeDTO, name: string): Promise<void> => {
    setBusy(true);
    try {
      await api.updateNode(node.id, { name });
      setDialog(null);
      refresh();
      toastSuccess(`Renamed to "${name}".`);
    } catch (err) {
      reportError(err, 'Could not rename that item');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (node: NodeDTO): Promise<void> => {
    setBusy(true);
    try {
      await api.deleteNode(node.id);
      setDialog(null);
      refresh();
      toastSuccess(`"${node.name}" deleted.`);
    } catch (err) {
      reportError(err, 'Could not delete that item');
    } finally {
      setBusy(false);
    }
  };

  // The server decides this (canManage in src/acl.ts) and ships it on every node.
  // Re-deriving it here from ownerEmail/isAdmin drifted from the real rules — it
  // offered admins actions on root folders that the server always rejects.
  const canMutate = useCallback((node: NodeDTO): boolean => node.canModify, []);

  const onSort = (field: SortField): void => {
    setSort((current) =>
      current.field === field
        ? { field, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        : { field, dir: field === 'name' ? 'asc' : 'desc' },
    );
  };

  const openFolder = (id: string): void => {
    setTab('files');
    setQueryInput('');
    setQuery('');
    setFolderId(id);
    setDrawer(false);
  };

  if (bootError) {
    return (
      <div class="boot">
        {enrolAt ? (
          <ErrorPanel
            message={
              'This device is not set up for local access yet. Open Omnistor at ' +
              `${enrolAt} and choose "Enable fast local access", then come back here.`
            }
          />
        ) : (
          <ErrorPanel message={bootError} onRetry={() => window.location.reload()} />
        )}
      </div>
    );
  }

  if (!me) {
    return (
      <div class="boot">
        <p class="dim">Loading Omnistor...</p>
      </div>
    );
  }

  const rows: Row[] = query ? (results ?? []) : (listing?.children ?? []);
  const activeRoot = listing?.breadcrumbs[0]?.id ?? folderId;

  return (
    <div class={dragging ? 'shell dragging' : 'shell'}>
      <Sidebar
        me={me}
        activeRoot={activeRoot}
        tab={tab}
        open={drawer}
        onClose={() => setDrawer(false)}
        onPickRoot={openFolder}
        onShares={() => {
          setTab('shares');
          setDrawer(false);
        }}
        onLocal={() => {
          setTab('local');
          setDrawer(false);
        }}
      />

      <main class="main">
        <header class="topbar">
          <button
            type="button"
            class="icon-btn only-narrow"
            aria-label="Show spaces"
            aria-expanded={drawer}
            onClick={() => setDrawer(true)}
          >
            <IconMenu />
          </button>

          <div class="topbar-path">
            {tab === 'shares' ? (
              <span class="crumb current">Share links</span>
            ) : tab === 'local' ? (
              <span class="crumb current">Fast local access</span>
            ) : query ? (
              <span class="crumb current">Search results</span>
            ) : (
              <Breadcrumb entries={listing?.breadcrumbs ?? []} onNavigate={openFolder} />
            )}
          </div>

          <div class="search">
            <span class="search-icon" aria-hidden="true">
              <IconSearch />
            </span>
            <input
              class="input search-input"
              type="search"
              ref={searchBox}
              value={queryInput}
              placeholder="Search files"
              title="Search every folder you can read (press / to focus)"
              aria-label="Search files by name"
              autoComplete="off"
              onInput={(ev) => {
                setQueryInput(ev.currentTarget.value);
                setTab('files');
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Escape') {
                  setQueryInput('');
                  setQuery('');
                }
              }}
            />
            {queryInput ? (
              <button
                type="button"
                class="icon-btn search-clear"
                aria-label="Clear search"
                onClick={() => {
                  setQueryInput('');
                  setQuery('');
                  searchBox.current?.focus();
                }}
              >
                <IconClose />
              </button>
            ) : null}
          </div>

          <div class="topbar-actions">
            <button
              type="button"
              class="btn ghost"
              disabled={!canWrite}
              title={canWrite ? undefined : 'This folder is read-only for you.'}
              onClick={() => setDialog({ kind: 'newFolder' })}
            >
              <IconFolderPlus />
              <span class="btn-text">New folder</span>
            </button>
            <button
              type="button"
              class="btn primary"
              disabled={!canWrite}
              title={canWrite ? undefined : 'This folder is read-only for you.'}
              onClick={() => filePicker.current?.click()}
            >
              <IconUpload />
              <span class="btn-text">Upload</span>
            </button>
          </div>
        </header>

        <div class="content">
          {tab === 'shares' ? (
            <SharesView />
          ) : tab === 'local' ? (
            <LocalAccessView me={me} />
          ) : (
            <>
              {listError && !query ? (
                <ErrorPanel message={listError} onRetry={refresh} />
              ) : null}
              {query ? (
                <p class="result-note dim">
                  {searching
                    ? `Searching for "${query}"...`
                    : `${rows.length} match${rows.length === 1 ? '' : 'es'} for "${query}"`}
                </p>
              ) : null}
              <FileTable
                rows={rows}
                loading={query ? searching : loading}
                empty={
                  query
                    ? 'No files match that search.'
                    : canWrite
                      ? 'This folder is empty. Drop files here or use Upload.'
                      : 'This folder is empty.'
                }
                sort={sort}
                sortable={!query}
                onSort={onSort}
                onOpen={(node) => openFolder(node.id)}
                canMutate={canMutate}
                onRename={(node) => setDialog({ kind: 'rename', node })}
                onMove={(node) => setDialog({ kind: 'move', node })}
                onDelete={(node) => setDialog({ kind: 'delete', node })}
                onShare={(node) => setDialog({ kind: 'share', node })}
                onReveal={(node) => {
                  if (node.parentId) openFolder(node.parentId);
                }}
              />
            </>
          )}
        </div>
      </main>

      <UploadQueue
        manager={uploads}
        resumable={resumable}
        onPickResume={() => resumePicker.current?.click()}
        onDiscardResume={() => void uploads.discardResumable()}
      />

      <input
        ref={filePicker}
        class="sr-only"
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        onChange={(ev) => {
          const input = ev.currentTarget;
          addFiles(Array.from(input.files ?? []));
          input.value = '';
        }}
      />
      <input
        ref={resumePicker}
        class="sr-only"
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        onChange={(ev) => {
          const input = ev.currentTarget;
          const picked = Array.from(input.files ?? []);
          input.value = '';
          const matched = uploads.resumeWithFiles(picked);
          if (matched === 0) {
            toastInfo('None of those files match an interrupted upload (name and size must match).');
          } else {
            toastSuccess(`Resuming ${matched} upload${matched === 1 ? '' : 's'}.`);
          }
        }}
      />

      {dragging ? (
        <div class="drop-overlay" role="presentation">
          <div class="drop-card">
            <IconUpload size={28} />
            <strong>{canWrite ? 'Drop files to upload' : 'This folder is read-only'}</strong>
            <span class="dim">
              {canWrite
                ? `They will go into ${listing?.node.name ?? 'the current folder'}`
                : 'Pick a folder you can write to first'}
            </span>
          </div>
        </div>
      ) : null}

      {dialog?.kind === 'newFolder' ? (
        <PromptDialog
          title="New folder"
          label="Folder name"
          confirmLabel="Create folder"
          busy={busy}
          onSubmit={(name) => void createFolder(name)}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {dialog?.kind === 'rename' ? (
        <PromptDialog
          title={`Rename "${dialog.node.name}"`}
          label="New name"
          initial={dialog.node.name}
          confirmLabel="Rename"
          busy={busy}
          onSubmit={(name) => void rename(dialog.node, name)}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {dialog?.kind === 'delete' ? (
        <ConfirmDialog
          title={dialog.node.kind === 'folder' ? 'Delete this folder?' : 'Delete this file?'}
          message={
            dialog.node.kind === 'folder'
              ? `"${dialog.node.name}" and everything inside it will be deleted. This cannot be undone.`
              : `"${dialog.node.name}" will be deleted, along with any share links pointing at it. This cannot be undone.`
          }
          confirmLabel="Delete"
          busy={busy}
          onConfirm={() => void remove(dialog.node)}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {dialog?.kind === 'move' ? (
        <MoveDialog
          node={dialog.node}
          roots={me.roots}
          startAt={dialog.node.parentId ?? me.roots[0]?.id ?? ''}
          onMoved={() => {
            setDialog(null);
            refresh();
            toastSuccess('Moved.');
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {dialog?.kind === 'share' ? (
        <ShareDialog node={dialog.node} onClose={() => setDialog(null)} />
      ) : null}

      <Toasts />
    </div>
  );
}

function Sidebar({
  me,
  activeRoot,
  tab,
  open,
  onClose,
  onPickRoot,
  onShares,
  onLocal,
}: {
  me: MeDTO;
  activeRoot: string | null;
  tab: 'files' | 'shares' | 'local';
  open: boolean;
  onClose: () => void;
  onPickRoot: (id: string) => void;
  onShares: () => void;
  onLocal: () => void;
}) {
  const quota = me.usage.quotaBytes;
  return (
    <>
      {open ? <div class="drawer-scrim only-narrow" onClick={onClose} /> : null}
      <aside class={open ? 'sidebar open' : 'sidebar'} aria-label="Spaces">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true">
            <IconShield />
          </span>
          <span class="brand-name">Omnistor</span>
          <button type="button" class="icon-btn only-narrow" aria-label="Hide spaces" onClick={onClose}>
            <IconClose />
          </button>
        </div>

        <nav class="nav" aria-label="Storage spaces">
          <h2 class="nav-title">Spaces</h2>
          {me.roots.map((root: RootDTO) => (
            <button
              type="button"
              key={root.id}
              class={tab === 'files' && activeRoot === root.id ? 'nav-item active' : 'nav-item'}
              aria-current={tab === 'files' && activeRoot === root.id ? 'page' : undefined}
              onClick={() => onPickRoot(root.id)}
            >
              <span class="nav-icon">{root.kind === 'shared' ? <IconUsers /> : <IconHome />}</span>
              <span class="nav-text">
                <span class="nav-label truncate">{root.label}</span>
                <span class="nav-sub truncate">
                  {root.kind === 'home' ? me.email : 'Shared with everyone'}
                </span>
              </span>
              {root.writable ? null : (
                <span class="badge" title="Read-only">
                  RO
                </span>
              )}
            </button>
          ))}

          <h2 class="nav-title">Links</h2>
          <button
            type="button"
            class={tab === 'shares' ? 'nav-item active' : 'nav-item'}
            aria-current={tab === 'shares' ? 'page' : undefined}
            onClick={onShares}
          >
            <span class="nav-icon">
              <IconLink />
            </span>
            <span class="nav-text">
              <span class="nav-label">Share links</span>
              <span class="nav-sub">Links you created</span>
            </span>
          </button>

          <button
            type="button"
            class={tab === 'local' ? 'nav-item active' : 'nav-item'}
            aria-current={tab === 'local' ? 'page' : undefined}
            onClick={onLocal}
          >
            <span class="nav-icon">
              <IconBolt />
            </span>
            <span class="nav-text">
              <span class="nav-label">Fast local access</span>
              <span class="nav-sub truncate">
                {me.lanBaseUrl === null ? 'Not configured' : 'Upload at local speed'}
              </span>
            </span>
          </button>
        </nav>

        <div class="account">
          <div class="usage">
            <div class="usage-line">
              <span>{formatBytes(me.usage.bytes)} used</span>
              {quota ? <span class="dim">{Math.round(percent(me.usage.bytes, quota))}%</span> : null}
            </div>
            {quota ? (
              <>
                <Progress
                  value={me.usage.bytes}
                  total={quota}
                  tone={me.usage.bytes / quota > 0.9 ? 'warn' : undefined}
                />
                <span class="dim small">of {formatBytes(quota)}</span>
              </>
            ) : (
              <span class="dim small">No quota set</span>
            )}
          </div>
          {me.storage ? <StorageMeter storage={me.storage} /> : null}
          <div class="whoami">
            <span class="whoami-email truncate" title={me.email}>
              {me.email}
            </span>
            {me.isAdmin ? <span class="badge ok">admin</span> : null}
          </div>
        </div>
      </aside>
    </>
  );
}

/** Admin-only: everything stored on the server against `STORAGE_QUOTA_BYTES`. */
function StorageMeter({ storage }: { storage: NonNullable<MeDTO['storage']> }) {
  const used = storage.usedBytes;
  const cap = storage.quotaBytes;
  return (
    <div class="usage">
      <div class="usage-line">
        <span>Server storage</span>
        {cap ? <span class="dim">{Math.round(percent(used, cap))}%</span> : null}
      </div>
      {cap ? (
        <>
          <Progress value={used} total={cap} tone={used / cap > 0.9 ? 'warn' : undefined} />
          <span class="dim small">
            {formatBytes(used)} of {formatBytes(cap)}
          </span>
        </>
      ) : (
        <span class="dim small">{formatBytes(used)} used · No limit set</span>
      )}
    </div>
  );
}

function Toasts() {
  const [items, setItems] = useState<Toast[]>([]);
  useEffect(() => subscribeToasts(setItems), []);
  if (items.length === 0) return null;
  return (
    <div class="toasts" role="region" aria-label="Notifications">
      {items.map((toast) => (
        <div
          key={toast.id}
          class={`toast ${toast.kind}`}
          role={toast.kind === 'error' ? 'alert' : 'status'}
        >
          <span class="toast-icon" aria-hidden="true">
            {toast.kind === 'error' ? <IconAlert /> : <IconCheck />}
          </span>
          <div class="toast-text">
            <p>{toast.message}</p>
            {toast.detail ? <p class="toast-detail">{toast.detail}</p> : null}
          </div>
          <button
            type="button"
            class="icon-btn"
            aria-label="Dismiss notification"
            onClick={() => dismissToast(toast.id)}
          >
            <IconClose />
          </button>
        </div>
      ))}
    </div>
  );
}
