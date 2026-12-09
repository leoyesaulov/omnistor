/**
 * Tiny non-blocking toast store. Module-level so non-component code (the uploader) can surface
 * failures without prop drilling.
 */

export type ToastKind = 'info' | 'error' | 'success';

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  /** Optional second line with more detail (e.g. the server's own message). */
  detail?: string;
}

const listeners = new Set<(toasts: Toast[]) => void>();
let toasts: Toast[] = [];
let seq = 0;

function emit(): void {
  const snapshot = toasts;
  for (const fn of listeners) fn(snapshot);
}

export function subscribeToasts(fn: (toasts: Toast[]) => void): () => void {
  listeners.add(fn);
  fn(toasts);
  return () => {
    listeners.delete(fn);
  };
}

export function dismissToast(id: number): void {
  const next = toasts.filter((t) => t.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
}

export function pushToast(kind: ToastKind, message: string, detail?: string): number {
  const id = ++seq;
  const toast: Toast = detail ? { id, kind, message, detail } : { id, kind, message };
  // Collapse an identical message that is already on screen.
  toasts = [...toasts.filter((t) => !(t.kind === kind && t.message === message)), toast];
  emit();
  const ttl = kind === 'error' ? 9000 : 4500;
  setTimeout(() => dismissToast(id), ttl);
  return id;
}

export const toastError = (message: string, detail?: string): number =>
  pushToast('error', message, detail);
export const toastInfo = (message: string, detail?: string): number =>
  pushToast('info', message, detail);
export const toastSuccess = (message: string, detail?: string): number =>
  pushToast('success', message, detail);
