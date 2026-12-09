/**
 * Small keyboard-navigable action menu. Positioned with fixed coordinates set from JS so it is
 * never clipped by the scrolling table (setting element.style from script is not CSP-relevant).
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { IconDots } from './icons.tsx';

export interface MenuAction {
  label: string;
  icon?: ComponentChildren;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Shown as a tooltip explaining why the action is unavailable. */
  reason?: string;
}

export function Menu({ actions, label }: { actions: MenuAction[]; label: string }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const btn = button.current;
    const panel = list.current;
    if (!btn || !panel) return;
    const rect = btn.getBoundingClientRect();
    const width = panel.offsetWidth || 200;
    const height = panel.offsetHeight || 160;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom;
    const top = spaceBelow < height + 12 ? Math.max(8, rect.top - height - 4) : rect.bottom + 4;
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    panel.querySelector<HTMLElement>('button:not([disabled])')?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (): void => setOpen(false);
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setOpen(false);
        button.current?.focus();
        return;
      }
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
      const items = Array.from(list.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? []);
      if (items.length === 0) return;
      ev.preventDefault();
      const at = items.findIndex((el) => el === document.activeElement);
      const next = ev.key === 'ArrowDown' ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
      items[next]?.focus();
    };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown, true);
    function onPointerDown(ev: PointerEvent): void {
      const target = ev.target as Node | null;
      if (target && (list.current?.contains(target) || button.current?.contains(target))) return;
      setOpen(false);
    }
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open]);

  return (
    <>
      <button
        type="button"
        class="icon-btn"
        ref={button}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((v) => !v)}
      >
        <IconDots />
      </button>
      {open ? (
        <div class="menu" role="menu" ref={list} aria-label={label}>
          {actions.map((action) => (
            <button
              type="button"
              role="menuitem"
              key={action.label}
              class={action.danger ? 'menu-item danger' : 'menu-item'}
              disabled={action.disabled}
              title={action.disabled ? action.reason : undefined}
              onClick={() => {
                setOpen(false);
                action.onSelect();
              }}
            >
              <span class="menu-icon">{action.icon}</span>
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}
