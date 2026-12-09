/**
 * The listing table. Folder rows navigate, file rows are real download links, and each row's
 * mutating actions live in a keyboard-navigable menu that is hidden when the caller may not
 * change that row. Columns collapse into a meta line under the name on narrow screens.
 */
import type { NodeDTO, SortDir, SortField } from '../../src/types.ts';
import { api } from './api.ts';
import { formatBytes, formatDate, formatDateFull } from './format.ts';
import {
  IconAlert,
  IconArrowDown,
  IconArrowUp,
  IconDownload,
  IconFile,
  IconFolder,
  IconLink,
  IconMove,
  IconPencil,
  IconTrash,
} from './icons.tsx';
import { Menu } from './Menu.tsx';
import type { MenuAction } from './Menu.tsx';

export type Row = NodeDTO & { path?: string };

export interface FileTableProps {
  rows: Row[];
  loading: boolean;
  empty: string;
  sort: { field: SortField; dir: SortDir };
  sortable: boolean;
  onSort: (field: SortField) => void;
  onOpen: (node: NodeDTO) => void;
  /** Whether the row belongs to the caller (or they are an admin) *and* the folder is writable. */
  canMutate: (node: NodeDTO) => boolean;
  onRename: (node: NodeDTO) => void;
  onMove: (node: NodeDTO) => void;
  onDelete: (node: NodeDTO) => void;
  onShare: (node: NodeDTO) => void;
  /** Search results show where the hit lives; clicking it navigates to the parent. */
  onReveal?: (node: Row) => void;
}

const COLUMNS: { field: SortField; label: string; cls: string }[] = [
  { field: 'name', label: 'Name', cls: 'col-name' },
  { field: 'size', label: 'Size', cls: 'col-size' },
  { field: 'mtime', label: 'Modified', cls: 'col-date' },
];

export function FileTable(props: FileTableProps) {
  const { rows, sort, sortable, loading, empty } = props;

  const ariaSort = (field: SortField): 'ascending' | 'descending' | 'none' => {
    if (!sortable || sort.field !== field) return 'none';
    return sort.dir === 'asc' ? 'ascending' : 'descending';
  };

  return (
    <div class="table-wrap">
      <table class="files">
        <thead>
          <tr>
            <th scope="col" class="col-name" aria-sort={ariaSort('name')}>
              <SortHeader {...props} field="name" label="Name" />
            </th>
            <th scope="col" class="col-size" aria-sort={ariaSort('size')}>
              <SortHeader {...props} field="size" label="Size" />
            </th>
            <th scope="col" class="col-owner">
              Owner
            </th>
            <th scope="col" class="col-date" aria-sort={ariaSort('mtime')}>
              <SortHeader {...props} field="mtime" label="Modified" />
            </th>
            <th scope="col" class="col-actions">
              <span class="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody aria-busy={loading}>
          {rows.map((row) => (
            <FileRow key={row.id} row={row} {...props} />
          ))}
        </tbody>
      </table>
      {rows.length === 0 ? (
        <p class="empty">{loading ? 'Loading…' : empty}</p>
      ) : null}
    </div>
  );
}

function SortHeader({
  field,
  label,
  sort,
  sortable,
  onSort,
}: FileTableProps & { field: SortField; label: string }) {
  if (!sortable) return <span class="th-static">{label}</span>;
  const active = sort.field === field;
  return (
    <button
      type="button"
      class={active ? 'th-sort active' : 'th-sort'}
      onClick={() => onSort(field)}
      title={`Sort by ${label.toLowerCase()}`}
    >
      {label}
      <span class="th-arrow" aria-hidden="true">
        {active ? sort.dir === 'asc' ? <IconArrowUp /> : <IconArrowDown /> : null}
      </span>
    </button>
  );
}

function FileRow({ row, ...props }: FileTableProps & { row: Row }) {
  const isFolder = row.kind === 'folder';
  const mutable = props.canMutate(row);
  const shared = (row.shareCount ?? 0) > 0;

  const actions: MenuAction[] = [];
  if (!isFolder) {
    actions.push({
      label: 'Download',
      icon: <IconDownload />,
      onSelect: () => {
        window.location.assign(api.downloadUrl(row.id));
      },
    });
    actions.push({ label: 'Share link…', icon: <IconLink />, onSelect: () => props.onShare(row) });
  }
  const reason = 'Only the owner (or an admin) can change this.';
  actions.push({
    label: 'Rename…',
    icon: <IconPencil />,
    onSelect: () => props.onRename(row),
    disabled: !mutable,
    reason,
  });
  actions.push({
    label: 'Move…',
    icon: <IconMove />,
    onSelect: () => props.onMove(row),
    disabled: !mutable,
    reason,
  });
  actions.push({
    label: 'Delete…',
    icon: <IconTrash />,
    onSelect: () => props.onDelete(row),
    danger: true,
    disabled: !mutable,
    reason,
  });

  return (
    <tr class={isFolder ? 'row folder' : 'row file'}>
      <td class="col-name">
        <div class="name-cell">
          <span class={isFolder ? 'kind kind-folder' : 'kind kind-file'} aria-hidden="true">
            {isFolder ? <IconFolder /> : <IconFile />}
          </span>
          {isFolder ? (
            <button type="button" class="name" onClick={() => props.onOpen(row)}>
              {row.name}
            </button>
          ) : (
            <a class="name" href={api.downloadUrl(row.id)} title={`Download ${row.name}`}>
              {row.name}
            </a>
          )}
          {shared ? (
            <span class="badge share" title={`${row.shareCount} active share link${row.shareCount === 1 ? '' : 's'}`}>
              <IconLink size={12} />
              {row.shareCount}
            </span>
          ) : null}
        </div>
        <div class="row-meta">
          <span>{isFolder ? 'Folder' : formatBytes(row.size)}</span>
          <span class="dot" aria-hidden="true">
            ·
          </span>
          <span class="truncate">{row.ownerEmail}</span>
          <span class="dot" aria-hidden="true">
            ·
          </span>
          <span>{formatDate(row.updatedAt)}</span>
        </div>
        {row.path !== undefined ? (
          <div class="row-path">
            {props.onReveal && row.parentId ? (
              <button type="button" class="path-link" onClick={() => props.onReveal?.(row)}>
                {row.path}
              </button>
            ) : (
              <span class="path-link static">{row.path}</span>
            )}
          </div>
        ) : null}
      </td>
      <td class="col-size num">{isFolder ? '—' : formatBytes(row.size)}</td>
      <td class="col-owner">
        <span class="truncate" title={row.ownerEmail}>
          {row.ownerEmail}
        </span>
      </td>
      <td class="col-date" title={formatDateFull(row.updatedAt)}>
        {formatDate(row.updatedAt)}
      </td>
      <td class="col-actions">
        <Menu actions={actions} label={`Actions for ${row.name}`} />
      </td>
    </tr>
  );
}

export function ErrorPanel({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div class="panel-error" role="alert">
      <span class="panel-error-icon">
        <IconAlert />
      </span>
      <div>
        <p>{message}</p>
        {onRetry ? (
          <button type="button" class="btn ghost" onClick={onRetry}>
            Try again
          </button>
        ) : null}
      </div>
    </div>
  );
}
