/** Path navigation driven entirely by ListingDTO.breadcrumbs. */
import type { BreadcrumbEntry } from '../../src/types.ts';
import { IconChevronRight } from './icons.tsx';

export function Breadcrumb({
  entries,
  onNavigate,
}: {
  entries: BreadcrumbEntry[];
  onNavigate: (id: string) => void;
}) {
  if (entries.length === 0) return null;
  const last = entries.length - 1;

  return (
    <nav class="crumbs" aria-label="Breadcrumb">
      <ol>
        {entries.map((entry, i) => (
          <li key={entry.id} class={i > 0 && i < last ? 'crumb-mid' : undefined}>
            {i > 0 ? (
              <span class="crumb-sep" aria-hidden="true">
                <IconChevronRight />
              </span>
            ) : null}
            {i === last ? (
              <span class="crumb current" aria-current="page" title={entry.name}>
                {entry.name}
              </span>
            ) : (
              <button type="button" class="crumb link" onClick={() => onNavigate(entry.id)} title={entry.name}>
                {entry.name}
              </button>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
