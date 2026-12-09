/** Text-input and confirmation dialogs, so the app never falls back to window.prompt/confirm. */
import { useState } from 'preact/hooks';
import { Dialog } from './Dialog.tsx';
import { IconAlert } from './icons.tsx';

/** Mirrors the server's name validation so the UI rejects a bad name before the round trip. */
const BAD_NAME = /[\u0000-\u001f\u007f/\\]/;

export function isValidName(raw: string): boolean {
  const name = raw.trim();
  if (name.length === 0 || name.length > 255) return false;
  if (name === '.' || name === '..') return false;
  return !BAD_NAME.test(name);
}

export function PromptDialog({
  title,
  label,
  initial = '',
  confirmLabel = 'Save',
  description,
  busy = false,
  onSubmit,
  onClose,
}: {
  title: string;
  label: string;
  initial?: string;
  confirmLabel?: string;
  description?: string;
  busy?: boolean;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  const trimmed = value.trim();
  const valid = isValidName(value);

  const submit = (): void => {
    if (!valid || busy) return;
    onSubmit(trimmed);
  };

  return (
    <Dialog
      title={title}
      onClose={onClose}
      description={description}
      footer={
        <>
          <button type="button" class="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" class="btn primary" disabled={!valid || busy} onClick={submit}>
            {busy ? 'Working...' : confirmLabel}
          </button>
        </>
      }
    >
      <label class="field">
        <span class="field-label">{label}</span>
        <input
          class="input"
          type="text"
          value={value}
          autoComplete="off"
          spellcheck={false}
          onInput={(ev) => setValue(ev.currentTarget.value)}
          onKeyDown={(ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              submit();
            }
          }}
        />
      </label>
      {trimmed.length > 0 && !valid ? (
        <p class="field-error">
          A name cannot contain a slash or control character, cannot be "." or "..", and must be
          255 characters or fewer.
        </p>
      ) : null}
    </Dialog>
  );
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Delete',
  danger = true,
  busy = false,
  onConfirm,
  onClose,
}: {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" class="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            class={danger ? 'btn danger' : 'btn primary'}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? 'Working...' : confirmLabel}
          </button>
        </>
      }
    >
      <div class="confirm">
        {danger ? (
          <span class="confirm-icon">
            <IconAlert />
          </span>
        ) : null}
        <p>{message}</p>
      </div>
    </Dialog>
  );
}
