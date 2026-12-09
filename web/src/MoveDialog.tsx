/** Folder picker for a move: browses the tree with the same listing endpoint the table uses. */
import { useEffect, useState } from 'preact/hooks';
import type { BreadcrumbEntry, NodeDTO, RootDTO } from '../../src/types.ts';
import { api, reportError } from './api.ts';
import { Breadcrumb } from './Breadcrumb.tsx';
import { Dialog } from './Dialog.tsx';
import { IconFolder, IconHome, IconMove, IconUsers } from './icons.tsx';

export function MoveDialog({
  node,
  roots,
  startAt,
  onMoved,
  onClose,
}: {
  node: NodeDTO;
  roots: RootDTO[];
  startAt: string;
  onMoved: () => void;
  onClose: () => void;
}) {
  const [folderId, setFolderId] = useState(startAt);
  const [crumbs, setCrumbs] = useState<BreadcrumbEntry[]>([]);
  const [folders, setFolders] = useState<NodeDTO[]>([]);
  const [canWrite, setCanWrite] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    api
      .listChildren(folderId, 'name', 'asc', ctrl.signal)
      .then((listing) => {
        setCrumbs(listing.breadcrumbs ?? []);
        setFolders((listing.children ?? []).filter((c) => c.kind === 'folder' && c.id !== node.id));
        setCanWrite(Boolean(listing.canWrite));
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        reportError(err, 'Could not open that folder');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [folderId, node.id]);

  const sameParent = folderId === node.parentId;
  const blocked = folderId === node.id;

  const move = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.updateNode(node.id, { parentId: folderId });
      onMoved();
    } catch (err) {
      reportError(err, 'Could not move that item');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={`Move "${node.name}"`}
      onClose={onClose}
      width="md"
      description="Pick the folder to move it into."
      footer={
        <>
          <button type="button" class="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            class="btn primary"
            disabled={busy || sameParent || blocked || !canWrite}
            title={
              sameParent
                ? 'It is already in this folder.'
                : !canWrite
                  ? 'You cannot write to this folder.'
                  : undefined
            }
            onClick={() => void move()}
          >
            <IconMove />
            {busy ? 'Moving...' : 'Move here'}
          </button>
        </>
      }
    >
      <div class="picker">
        <div class="picker-roots">
          {roots.map((root) => (
            <button
              type="button"
              key={root.id}
              class={crumbs[0]?.id === root.id ? 'root-chip active' : 'root-chip'}
              onClick={() => setFolderId(root.id)}
            >
              {root.kind === 'shared' ? <IconUsers /> : <IconHome />}
              {root.label}
            </button>
          ))}
        </div>

        <Breadcrumb entries={crumbs} onNavigate={setFolderId} />

        <ul class="picker-list">
          {folders.map((folder) => (
            <li key={folder.id}>
              <button type="button" class="picker-item" onClick={() => setFolderId(folder.id)}>
                <IconFolder />
                <span class="truncate">{folder.name}</span>
              </button>
            </li>
          ))}
          {!loading && folders.length === 0 ? (
            <li class="picker-empty">No subfolders here.</li>
          ) : null}
          {loading ? <li class="picker-empty">Loading...</li> : null}
        </ul>

        {!canWrite && !loading ? (
          <p class="field-error">You do not have permission to put things in this folder.</p>
        ) : null}
      </div>
    </Dialog>
  );
}
