/** Small pure formatters shared by the UI. */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

/** Human-readable byte size, base 1024. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const decimals = value < 10 ? 1 : 0;
  return `${value.toFixed(decimals)} ${UNITS[unit]}`;
}

/**
 * types.ts pins every `*At` field to epoch milliseconds, so this only guards against
 * null/NaN rather than guessing at the unit.
 */
export function toMillis(ts: number | null | undefined): number | null {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return null;
  return ts;
}

const DAY = 86_400_000;

/** "14:32", "Mon 09:10", "9 Dec", "9 Dec 2024" depending on distance from now. */
export function formatDate(ts: number | null | undefined): string {
  const ms = toMillis(ts);
  if (ms === null) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const now = Date.now();
  const age = now - ms;
  if (age >= 0 && age < DAY && new Date(now).getDate() === d.getDate()) {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  if (age >= 0 && age < 6 * DAY) {
    return d.toLocaleDateString(undefined, { weekday: 'short' }) + ' ' +
      d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/** Full timestamp for a title/tooltip. */
export function formatDateFull(ts: number | null | undefined): string {
  const ms = toMillis(ts);
  if (ms === null) return 'unknown';
  return new Date(ms).toLocaleString();
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

/** "in 7 days" / "1 hour ago" / "never". */
export function formatRelative(ts: number | null | undefined): string {
  const ms = toMillis(ts);
  if (ms === null) return 'never';
  const delta = ms - Date.now();
  const abs = Math.abs(delta);
  const pick = (): [number, string] => {
    if (abs < 60_000) return [Math.round(abs / 1000), 'second'];
    if (abs < 3_600_000) return [Math.round(abs / 60_000), 'minute'];
    if (abs < DAY) return [Math.round(abs / 3_600_000), 'hour'];
    if (abs < 30 * DAY) return [Math.round(abs / DAY), 'day'];
    if (abs < 365 * DAY) return [Math.round(abs / (30 * DAY)), 'month'];
    return [Math.round(abs / (365 * DAY)), 'year'];
  };
  const [n, unit] = pick();
  const plural = n === 1 ? unit : `${unit}s`;
  return delta >= 0 ? `in ${n} ${plural}` : `${n} ${plural} ago`;
}

/** Percentage clamped to 0..100 with no fractional noise. */
export function percent(done: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return done > 0 ? 100 : 0;
  return Math.max(0, Math.min(100, (done / total) * 100));
}
