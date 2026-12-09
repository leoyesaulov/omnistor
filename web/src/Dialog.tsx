/**
 * Accessible modal: role=dialog + aria-modal, focus moved in on open and restored on close,
 * Tab cycles inside the panel, Escape closes, backdrop click closes.
 */
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useId, useRef } from 'preact/hooks';
import { IconClose } from './icons.tsx';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface DialogProps {
  title: string;
  onClose: () => void;
  children: ComponentChildren;
  footer?: ComponentChildren;
  /** Narrow dialogs for confirmations, wide for pickers. */
  width?: 'sm' | 'md' | 'lg';
  description?: string;
}

export function Dialog({ title, onClose, children, footer, width = 'sm', description }: DialogProps) {
  const panel = useRef<HTMLDivElement | null>(null);
  const restoreTo = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descId = useId();

  const focusables = useCallback((): HTMLElement[] => {
    const node = panel.current;
    if (!node) return [];
    return Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => el.offsetParent !== null || el === document.activeElement,
    );
  }, []);

  useEffect(() => {
    restoreTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.classList.add('modal-open');
    const first = focusables()[0] ?? panel.current;
    first?.focus();
    return () => {
      document.body.classList.remove('modal-open');
      restoreTo.current?.focus();
    };
  }, [focusables]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        ev.preventDefault();
        onClose();
        return;
      }
      if (ev.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) {
        ev.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!first || !last) return;
      if (ev.shiftKey && (active === first || active === panel.current)) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && active === last) {
        ev.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, focusables]);

  return (
    <div class="backdrop" onMouseDown={(ev) => ev.target === ev.currentTarget && onClose()}>
      <div
        class={`dialog dialog-${width}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        ref={panel}
      >
        <header class="dialog-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" class="icon-btn" onClick={onClose} aria-label="Close dialog">
            <IconClose />
          </button>
        </header>
        <div class="dialog-body">
          {description ? (
            <p id={descId} class="dialog-desc">
              {description}
            </p>
          ) : null}
          {children}
        </div>
        {footer ? <footer class="dialog-foot">{footer}</footer> : null}
      </div>
    </div>
  );
}
