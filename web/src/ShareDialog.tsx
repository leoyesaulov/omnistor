/** Create a public link for one file: expiry preset, optional download cap, copy button. */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { NodeDTO, ShareDTO } from '../../src/types.ts';
import { api, reportError } from './api.ts';
import { Dialog } from './Dialog.tsx';
import { formatBytes, formatRelative } from './format.ts';
import { IconCheck, IconCopy, IconLink, IconShield } from './icons.tsx';
import { toastSuccess } from './toast.ts';

const EXPIRY_PRESETS: { label: string; seconds: number | null }[] = [
  { label: '1 hour', seconds: 3600 },
  { label: '1 day', seconds: 86_400 },
  { label: '7 days', seconds: 604_800 },
  { label: 'Never', seconds: null },
];

/** Shared by the dialog and the share list; falls back to selecting the text when denied. */
export function CopyButton({ value, label = 'Copy link' }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      class={copied ? 'btn primary copied' : 'btn primary'}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          toastSuccess('Link copied to the clipboard.');
        } catch {
          const field = document.getElementById('share-url-field');
          if (field instanceof HTMLInputElement) {
            field.focus();
            field.select();
          }
          reportError(
            new Error('Your browser would not let the page write to the clipboard. The link is selected — copy it with Ctrl/Cmd+C.'),
          );
        }
      }}
    >
      {copied ? <IconCheck /> : <IconCopy />}
      {copied ? 'Copied' : label}
    </button>
  );
}

export function ShareDialog({ node, onClose }: { node: NodeDTO; onClose: () => void }) {
  const [expiry, setExpiry] = useState<number | null>(604_800);
  const [limitOn, setLimitOn] = useState(false);
  const [maxDownloads, setMaxDownloads] = useState('1');
  const [busy, setBusy] = useState(false);
  const [share, setShare] = useState<ShareDTO | null>(null);
  const urlField = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (share && urlField.current) {
      urlField.current.focus();
      urlField.current.select();
    }
  }, [share]);

  const create = async (): Promise<void> => {
    setBusy(true);
    try {
      const parsed = Number.parseInt(maxDownloads, 10);
      const created = await api.createShare({
        nodeId: node.id,
        expiresIn: expiry,
        maxDownloads: limitOn && Number.isFinite(parsed) && parsed > 0 ? parsed : null,
      });
      setShare(created);
    } catch (err) {
      reportError(err, 'Could not create the link');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={share ? 'Share link ready' : 'Create a share link'}
      onClose={onClose}
      width="md"
      description={
        share
          ? undefined
          : 'Anyone with the link can download this file without signing in. Keep the window short.'
      }
      footer={
        share ? (
          <>
            <button type="button" class="btn ghost" onClick={onClose}>
              Done
            </button>
            <CopyButton value={share.url} />
          </>
        ) : (
          <>
            <button type="button" class="btn ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="button" class="btn primary" disabled={busy} onClick={() => void create()}>
              <IconLink />
              {busy ? 'Creating…' : 'Create link'}
            </button>
          </>
        )
      }
    >
      <div class="share-target">
        <strong class="truncate">{node.name}</strong>
        <span class="dim">{formatBytes(node.size)}</span>
      </div>

      {share ? (
        <div class="share-result">
          <label class="field">
            <span class="field-label">Public URL</span>
            <input
              id="share-url-field"
              class="input mono"
              type="text"
              readOnly
              value={share.url}
              ref={urlField}
              onFocus={(ev) => ev.currentTarget.select()}
            />
          </label>
          <ul class="share-facts">
            <li>
              <IconShield size={13} /> Expires {formatRelative(share.expiresAt)}
            </li>
            <li>
              Download limit:{' '}
              {share.maxDownloads === null ? 'unlimited' : `${share.maxDownloads} total`}
            </li>
          </ul>
        </div>
      ) : (
        <>
          <fieldset class="field">
            <legend class="field-label">Expires after</legend>
            <div class="segmented">
              {EXPIRY_PRESETS.map((preset) => (
                <label key={preset.label} class={expiry === preset.seconds ? 'seg active' : 'seg'}>
                  <input
                    type="radio"
                    name="expiry"
                    checked={expiry === preset.seconds}
                    onChange={() => setExpiry(preset.seconds)}
                  />
                  {preset.label}
                </label>
              ))}
            </div>
          </fieldset>

          <div class="field">
            <label class="check">
              <input
                type="checkbox"
                checked={limitOn}
                onChange={(ev) => setLimitOn(ev.currentTarget.checked)}
              />
              Limit the number of downloads
            </label>
            {limitOn ? (
              <label class="inline-field">
                <span class="field-label">Maximum downloads</span>
                <input
                  class="input narrow"
                  type="number"
                  min={1}
                  step={1}
                  value={maxDownloads}
                  onInput={(ev) => setMaxDownloads(ev.currentTarget.value)}
                />
              </label>
            ) : null}
          </div>
        </>
      )}
    </Dialog>
  );
}
