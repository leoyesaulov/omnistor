/**
 * "Fast local access": enrol this browser for the direct-LAN path, and manage
 * the devices already enrolled.
 *
 * Enrollment is a navigation, not a fetch. The LAN origin has to set a cookie
 * of its own, and no cross-origin fetch can do that — so the flow is: ask the
 * public origin for a single-use handoff URL, then go there.
 */
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { LanSessionDTO, MeDTO } from '../../src/types.ts';
import { api, reportError } from './api.ts';
import { ErrorPanel } from './FileTable.tsx';
import { formatDate, formatDateFull, formatRelative } from './format.ts';
import { IconBolt, IconTrash } from './icons.tsx';
import { ConfirmDialog } from './prompts.tsx';
import { toastSuccess } from './toast.ts';

export function LocalAccessView({ me }: { me: MeDTO }) {
  const [sessions, setSessions] = useState<LanSessionDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<LanSessionDTO | null>(null);
  const [busy, setBusy] = useState(false);

  const lan = me.lanBaseUrl;
  // Already on the LAN origin? Then this browser is plainly enrolled, and
  // offering to enrol it again would just be confusing.
  const onLan = lan !== null && window.location.origin === lan;

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setSessions(await api.listLanSessions());
    } catch (err) {
      setSessions([]);
      setError(reportError(err, 'Could not load your local-access devices').message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const enrol = async (): Promise<void> => {
    setBusy(true);
    try {
      const { handoffUrl } = await api.createLanSession();
      // Same tab deliberately: COOP severs the opener on a new window, and the
      // handoff is good for two minutes, so there is nothing to come back to.
      window.location.assign(handoffUrl);
    } catch (err) {
      reportError(err, 'Could not start local access');
      setBusy(false);
    }
  };

  const revoke = async (session: LanSessionDTO): Promise<void> => {
    setBusy(true);
    try {
      await api.revokeLanSession(session.id);
      toastSuccess(`${session.label || 'Device'} can no longer connect locally.`);
      setRevoking(null);
      // Revoking the session you are using logs this browser out; say so
      // rather than leaving a dead page behind.
      if (session.current) {
        window.location.reload();
        return;
      }
      await load();
    } catch (err) {
      reportError(err, 'Could not revoke the device');
    } finally {
      setBusy(false);
    }
  };

  if (lan === null) {
    return (
      <div class="shares-view">
        <div class="view-head">
          <h1>
            <IconBolt /> Fast local access
          </h1>
          <p class="dim">
            This server has no local network address configured, so everything goes through the
            public address.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div class="shares-view">
      <div class="view-head">
        <h1>
          <IconBolt /> Fast local access
        </h1>
        <p class="dim">
          On the same network as the server, this skips the trip out to the internet and back, so
          uploads run at local-link speed instead of your connection's upload speed. Away from the
          network, nothing changes.
        </p>
      </div>

      {onLan ? (
        <p class="result-note">
          You are connected locally right now, at <span class="mono">{lan}</span>.
        </p>
      ) : (
        <p class="result-note">
          <button type="button" class="btn primary" disabled={busy} onClick={() => void enrol()}>
            <IconBolt />
            <span class="btn-text">Enable on this device</span>
          </button>
          <span class="dim">
            {' '}You will be sent to <span class="mono">{lan}</span> and stay signed in there.
          </span>
        </p>
      )}

      {error ? <ErrorPanel message={error} onRetry={() => void load()} /> : null}

      <div class="table-wrap">
        <table class="files shares">
          <thead>
            <tr>
              <th scope="col" class="col-name">
                Device
              </th>
              <th scope="col" class="col-size">
                Last used
              </th>
              <th scope="col" class="col-date">
                Expires
              </th>
              <th scope="col" class="col-actions">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(sessions ?? []).map((s) => (
              <tr key={s.id} class="row">
                <td class="col-name">
                  <div class="name-cell">
                    <span class="kind kind-file" aria-hidden="true">
                      <IconBolt />
                    </span>
                    <span class="name static truncate" title={s.label}>
                      {s.label || 'Unknown device'}
                    </span>
                    {s.current ? <span class="badge ok">This device</span> : null}
                  </div>
                  <div class="row-meta">
                    <span>Last used {formatRelative(s.lastSeenAt)}</span>
                    <span class="dot" aria-hidden="true">
                      &middot;
                    </span>
                    <span>Expires {formatRelative(s.expiresAt)}</span>
                  </div>
                </td>
                <td class="col-size" title={formatDateFull(s.lastSeenAt)}>
                  {formatRelative(s.lastSeenAt)}
                </td>
                <td class="col-date" title={formatDateFull(s.expiresAt)}>
                  {formatDate(s.expiresAt)}
                </td>
                <td class="col-actions share-actions">
                  <button
                    type="button"
                    class="icon-btn danger"
                    aria-label={`Revoke local access for ${s.label || 'this device'}`}
                    onClick={() => setRevoking(s)}
                  >
                    <IconTrash />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {sessions === null ? (
          <p class="empty">Loading...</p>
        ) : sessions.length === 0 ? (
          <p class="empty">No devices are set up for local access yet.</p>
        ) : null}
      </div>

      {revoking ? (
        <ConfirmDialog
          title="Revoke local access?"
          message={
            revoking.current
              ? 'This is the device you are using. You will be signed out of the local address and will need to set it up again.'
              : `"${revoking.label || 'This device'}" will need to be set up again before it can connect locally.`
          }
          confirmLabel="Revoke"
          danger
          busy={busy}
          onClose={() => setRevoking(null)}
          onConfirm={() => void revoke(revoking)}
        />
      ) : null}
    </div>
  );
}
