/**
 * The upload dock: overall progress, then one row per queued file with its own acknowledged-bytes
 * progress bar, speed/ETA estimate and pause / resume / cancel controls.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { StoredTicket, UploadItem, UploadManager } from './api.ts';
import { formatBytes, formatDuration, formatSpeed, percent } from './format.ts';
import {
  IconAlert,
  IconCheck,
  IconClose,
  IconPause,
  IconPlay,
  IconUpload,
} from './icons.tsx';

/**
 * Width is applied through the CSSOM rather than an inline style attribute in markup, which keeps
 * the strict `style-src 'self'` policy happy.
 */
export function Progress({ value, total, tone }: { value: number; total: number; tone?: string }) {
  const bar = useRef<HTMLDivElement | null>(null);
  const pct = percent(value, total);
  useLayoutEffect(() => {
    if (bar.current) bar.current.style.width = `${pct.toFixed(2)}%`;
  }, [pct]);
  return (
    <div
      class={tone ? `progress ${tone}` : 'progress'}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
    >
      <div class="progress-fill" ref={bar} />
    </div>
  );
}

/** Subscribes a component to the manager's mutable state. */
export function useUploads(manager: UploadManager): UploadItem[] {
  const [, bump] = useState(0);
  useEffect(() => manager.subscribe(() => bump((n) => n + 1)), [manager]);
  return manager.items;
}

/** Re-render once a second so speed and ETA keep moving between chunk acknowledgements. */
function useTicker(active: boolean): void {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => bump((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
}

function speedOf(item: UploadItem): number {
  if (item.status !== 'uploading' || item.legStartedAt === 0) return 0;
  const elapsed = (Date.now() - item.legStartedAt) / 1000;
  if (elapsed < 0.5) return 0;
  return Math.max(0, (item.ackedBytes - item.legStartBytes) / elapsed);
}

const STATUS_LABEL: Record<UploadItem['status'], string> = {
  queued: 'Waiting',
  preparing: 'Preparing',
  uploading: 'Uploading',
  paused: 'Paused',
  error: 'Failed',
  done: 'Done',
};

export function UploadQueue({
  manager,
  resumable,
  onPickResume,
  onDiscardResume,
}: {
  manager: UploadManager;
  resumable: StoredTicket[];
  onPickResume: () => void;
  onDiscardResume: () => void;
}) {
  const items = useUploads(manager);
  const [collapsed, setCollapsed] = useState(false);
  const busy = items.some((i) => i.status === 'uploading' || i.status === 'preparing');
  useTicker(busy);

  if (items.length === 0 && resumable.length === 0) return null;

  const totals = manager.activeBytes;
  const active = items.find((i) => i.status === 'uploading');
  const overallSpeed = active ? speedOf(active) : 0;
  const remaining = Math.max(0, totals.total - totals.done);
  const eta = overallSpeed > 0 ? remaining / overallSpeed : NaN;
  const doneCount = items.filter((i) => i.status === 'done').length;
  const failed = items.some((i) => i.status === 'error');

  return (
    <section class="dock" aria-label="Uploads">
      <header class="dock-head">
        <button
          type="button"
          class="dock-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
        >
          <span class="dock-title">
            <IconUpload />
            {items.length === 0
              ? 'Interrupted uploads'
              : doneCount === items.length
                ? `${doneCount} upload${doneCount === 1 ? '' : 's'} finished`
                : `Uploading ${doneCount + 1} of ${items.length}`}
          </span>
          <span class="dock-sub">
            {items.length > 0 ? (
              <>
                {formatBytes(totals.done)} / {formatBytes(totals.total)}
                {overallSpeed > 0 ? ` · ${formatSpeed(overallSpeed)}` : ''}
                {Number.isFinite(eta) && eta > 0 ? ` · ${formatDuration(eta)} left` : ''}
              </>
            ) : null}
          </span>
        </button>
        {doneCount > 0 ? (
          <button type="button" class="btn ghost tiny" onClick={() => manager.clearFinished()}>
            Clear finished
          </button>
        ) : null}
      </header>

      {items.length > 0 ? <Progress value={totals.done} total={totals.total} tone={failed ? 'warn' : undefined} /> : null}

      {collapsed ? null : (
        <div class="dock-body">
          {resumable.length > 0 ? (
            <div class="resume-note">
              <p>
                {resumable.length} upload{resumable.length === 1 ? '' : 's'} from an earlier session
                {resumable.length === 1 ? ' was' : ' were'} interrupted. Pick the same file
                {resumable.length === 1 ? '' : 's'} again to carry on from where it stopped.
              </p>
              <ul class="resume-list">
                {resumable.map((t) => (
                  <li key={t.uploadId}>
                    <span class="truncate">{t.name}</span>
                    <span class="dim">{formatBytes(t.size)}</span>
                  </li>
                ))}
              </ul>
              <div class="resume-actions">
                <button type="button" class="btn primary tiny" onClick={onPickResume}>
                  Choose files to resume
                </button>
                <button type="button" class="btn ghost tiny" onClick={onDiscardResume}>
                  Discard
                </button>
              </div>
            </div>
          ) : null}

          <ul class="queue">
            {items.map((item) => (
              <QueueRow key={item.id} item={item} manager={manager} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function QueueRow({ item, manager }: { item: UploadItem; manager: UploadManager }) {
  const speed = speedOf(item);
  const pct = percent(item.status === 'done' ? item.size : item.ackedBytes, item.size);
  const canPause = item.status === 'uploading' || item.status === 'preparing' || item.status === 'queued';
  const canResume = item.status === 'paused' || item.status === 'error';

  return (
    <li class={`queue-item status-${item.status}`}>
      <div class="queue-top">
        <span class="queue-name truncate" title={`${item.name} → ${item.parentName}`}>
          {item.name}
        </span>
        <span class="queue-controls">
          {canPause ? (
            <button
              type="button"
              class="icon-btn"
              aria-label={`Pause ${item.name}`}
              onClick={() => manager.pause(item.id)}
            >
              <IconPause />
            </button>
          ) : null}
          {canResume ? (
            <button
              type="button"
              class="icon-btn"
              aria-label={`${item.status === 'error' ? 'Retry' : 'Resume'} ${item.name}`}
              onClick={() => manager.resume(item.id)}
            >
              <IconPlay />
            </button>
          ) : null}
          <button
            type="button"
            class="icon-btn"
            aria-label={`${item.status === 'done' ? 'Dismiss' : 'Cancel'} ${item.name}`}
            onClick={() => manager.cancel(item.id)}
          >
            <IconClose />
          </button>
        </span>
      </div>

      {item.status === 'done' ? (
        <p class="queue-line ok">
          <IconCheck size={13} /> Uploaded to {item.parentName}
          {item.deduplicated ? ' · already on the server, stored once' : ''}
        </p>
      ) : item.status === 'error' ? (
        <p class="queue-line bad" role="alert">
          <IconAlert size={13} /> {item.error}
        </p>
      ) : (
        <>
          <Progress value={item.ackedBytes} total={item.size} />
          <p class="queue-line">
            <span>
              {formatBytes(item.ackedBytes)} / {formatBytes(item.size)} · {Math.round(pct)}%
            </span>
            <span class="dim">
              {STATUS_LABEL[item.status]}
              {item.resumed && item.ackedBytes > 0 ? ' · resumed' : ''}
              {speed > 0 ? ` · ${formatSpeed(speed)}` : ''}
            </span>
          </p>
        </>
      )}
    </li>
  );
}
