/** Every share link the signed-in user has created, with revoke. */
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { ShareDTO } from '../../src/types.ts';
import { api, reportError } from './api.ts';
import { ErrorPanel } from './FileTable.tsx';
import { formatDate, formatDateFull, formatRelative, toMillis } from './format.ts';
import { IconLink, IconTrash } from './icons.tsx';
import { ConfirmDialog } from './prompts.tsx';
import { CopyButton } from './ShareDialog.tsx';
import { toastSuccess } from './toast.ts';

function statusOf(share: ShareDTO): { label: string; tone: string } {
  const expires = toMillis(share.expiresAt);
  if (expires !== null && expires <= Date.now()) return { label: 'Expired', tone: 'bad' };
  if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
    return { label: 'Used up', tone: 'bad' };
  }
  return { label: 'Active', tone: 'ok' };
}

export function SharesView() {
  const [shares, setShares] = useState<ShareDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ShareDTO | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setShares(await api.listShares());
    } catch (err) {
      setShares([]);
      setError(reportError(err, 'Could not load your share links').message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (share: ShareDTO): Promise<void> => {
    setBusy(true);
    try {
      await api.revokeShare(share.token);
      toastSuccess(`Link for "${share.nodeName}" revoked.`);
      setRevoking(null);
      await load();
    } catch (err) {
      reportError(err, 'Could not revoke the link');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="shares-view">
      <div class="view-head">
        <h1>
          <IconLink /> Share links
        </h1>
        <p class="dim">
          Links are public: anyone holding one can download the file without signing in.
        </p>
      </div>

      {error ? <ErrorPanel message={error} onRetry={() => void load()} /> : null}

      <div class="table-wrap">
        <table class="files shares">
          <thead>
            <tr>
              <th scope="col" class="col-name">
                File
              </th>
              <th scope="col" class="col-size">
                Status
              </th>
              <th scope="col" class="col-owner">
                Downloads
              </th>
              <th scope="col" class="col-date">
                Created
              </th>
              <th scope="col" class="col-actions">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(shares ?? []).map((share) => {
              const status = statusOf(share);
              return (
                <tr key={share.token} class="row">
                  <td class="col-name">
                    <div class="name-cell">
                      <span class="kind kind-file" aria-hidden="true">
                        <IconLink />
                      </span>
                      <span class="name static truncate" title={share.nodeName}>
                        {share.nodeName}
                      </span>
                    </div>
                    <div class="row-meta">
                      <span class={`badge ${status.tone}`}>{status.label}</span>
                      <span class="dot" aria-hidden="true">
                        &middot;
                      </span>
                      <span>
                        {share.downloadCount}
                        {share.maxDownloads === null ? '' : ` / ${share.maxDownloads}`} downloads
                      </span>
                      <span class="dot" aria-hidden="true">
                        &middot;
                      </span>
                      <span>Expires {formatRelative(share.expiresAt)}</span>
                    </div>
                    <div class="row-path">
                      <span class="path-link static mono truncate">{share.url}</span>
                    </div>
                  </td>
                  <td class="col-size">
                    <span class={`badge ${status.tone}`}>{status.label}</span>
                    <span class="sub dim">Expires {formatRelative(share.expiresAt)}</span>
                  </td>
                  <td class="col-owner">
                    {share.downloadCount}
                    {share.maxDownloads === null ? '' : ` / ${share.maxDownloads}`}
                  </td>
                  <td class="col-date" title={formatDateFull(share.createdAt)}>
                    {formatDate(share.createdAt)}
                  </td>
                  <td class="col-actions share-actions">
                    <CopyButton value={share.url} label="Copy" />
                    <button
                      type="button"
                      class="icon-btn danger"
                      aria-label={`Revoke the link for ${share.nodeName}`}
                      onClick={() => setRevoking(share)}
                    >
                      <IconTrash />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {shares === null ? (
          <p class="empty">Loading...</p>
        ) : shares.length === 0 ? (
          <p class="empty">You have not created any share links yet.</p>
        ) : null}
      </div>

      {revoking ? (
        <ConfirmDialog
          title="Revoke this link?"
          message={`The link for "${revoking.nodeName}" will stop working immediately. The file itself is not deleted.`}
          confirmLabel="Revoke link"
          busy={busy}
          onConfirm={() => void revoke(revoking)}
          onClose={() => setRevoking(null)}
        />
      ) : null}
    </div>
  );
}
