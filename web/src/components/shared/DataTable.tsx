import { AlertCircle, ArrowDown, ArrowUp, ArrowUpDown, Loader2, RefreshCw } from 'lucide-react';
import { isValidElement, type CSSProperties, type ReactNode } from 'react';
import { useText } from '../../locales';
import { EmptyState, type EmptyStateTone } from './EmptyState';

export type DataTableSortDirection = 'asc' | 'desc';

export type DataTableSortState = {
  key: string;
  direction: DataTableSortDirection;
};

export type DataTableColumn = {
  key: string;
  role?: 'actions';
  header: ReactNode;
  viewLabel?: ReactNode;
  align?: 'left' | 'center' | 'right';
  width?: string;
  minWidth?: string;
  className?: string;
  headerClassName?: string;
  cellClassName?: string;
  hideable?: boolean;
  /** 是否锁定列顺序（配合 useTableViewPreferences / DataTableViewOptions） */
  lockedOrder?: boolean;
  /** 允许的最小/最大自定义列宽（px） */
  minWidthPx?: number;
  maxWidthPx?: number;
  sortable?: boolean;
  sortLabel?: string;
  mobileTitle?: boolean;
  mobileSubtitle?: boolean;
  mobileBadge?: boolean;
  mobileHidden?: boolean;
  mobilePriority?: number;
  mobileLabel?: ReactNode;
};

export type DataTableCell = {
  content: ReactNode;
  align?: 'left' | 'center' | 'right';
  className?: string;
  title?: string;
  colSpan?: number;
};

export type DataTableRow = {
  key: string | number;
  cells: Array<ReactNode | DataTableCell>;
  className?: string;
  selected?: boolean;
};

export type DataTableProps = {
  columns: DataTableColumn[];
  rows: DataTableRow[];
  emptyLabel?: ReactNode;
  emptyDescription?: ReactNode;
  emptyIcon?: ReactNode;
  emptyAction?: ReactNode;
  emptyTone?: EmptyStateTone;
  hiddenLabel?: ReactNode;
  showAllColumnsLabel?: ReactNode;
  loading?: boolean;
  /** 后台或手动刷新中（保留已有行不退回骨架，同时对外标示刷新态） */
  refreshing?: boolean;
  loadingLabel?: ReactNode;
  loadingRowCount?: number;
  error?: boolean;
  errorLabel?: ReactNode;
  retryLabel?: ReactNode;
  onRetry?: () => void;
  retryPending?: boolean;
  ariaLabel?: string;
  className?: string;
  density?: 'default' | 'compact';
  stickyHeader?: boolean;
  stickyActions?: boolean;
  stickyLastColumn?: boolean;
  hiddenColumnKeys?: readonly string[];
  onHiddenColumnKeysChange?: (hiddenColumnKeys: string[]) => void;
  /** 可选列展示顺序（由 useTableViewPreferences 提供，自动保持行单元格对齐） */
  columnOrder?: readonly string[];
  /** 可选列宽覆盖（px，由 useTableViewPreferences 提供） */
  columnWidths?: Readonly<Record<string, number>>;
  sortState?: DataTableSortState | null;
  onSortChange?: (sortState: DataTableSortState, column: DataTableColumn) => void;
};

export function DataTable({
  columns,
  rows,
  emptyLabel = '-',
  emptyDescription,
  emptyIcon,
  emptyAction,
  emptyTone = 'accent',
  hiddenLabel,
  showAllColumnsLabel,
  loading = false,
  refreshing = false,
  loadingLabel,
  loadingRowCount = 5,
  error = false,
  errorLabel,
  retryLabel,
  onRetry,
  retryPending = false,
  ariaLabel,
  className,
  density = 'default',
  stickyHeader = true,
  stickyActions = true,
  stickyLastColumn = false,
  hiddenColumnKeys = [],
  onHiddenColumnKeysChange,
  columnOrder,
  columnWidths,
  sortState,
  onSortChange
}: DataTableProps) {
  const text = useText();
  const resolvedHiddenLabel = hiddenLabel ?? text.common.noColumnsSelected;
  const resolvedShowAllColumnsLabel = showAllColumnsLabel ?? text.common.showAllColumns;
  const hiddenColumnSet = new Set(hiddenColumnKeys);
  const orderedColumns = orderIndexedColumns(columns, columnOrder);
  const visibleColumns = orderedColumns.filter(({ column }) => !hiddenColumnSet.has(column.key));
  const visibleColumnCount = Math.max(visibleColumns.length, 1);
  const state = error ? 'error' : loading ? 'loading' : null;
  const isEmptyData = !state && visibleColumns.length > 0 && rows.length === 0;
  const isNonDataBody = visibleColumns.length === 0 || state === 'error' || isEmptyData;
  const isRefreshingRows = !state && !isNonDataBody && refreshing;
  const mobileListRole = state === 'loading' || (!state && rows.length > 0) ? 'list' : undefined;
  const lastColumn = visibleColumns[visibleColumns.length - 1]?.column;
  const shouldStickLastColumn =
    !isNonDataBody &&
    visibleColumns.length > 0 &&
    (stickyLastColumn || (stickyActions && Boolean(lastColumn && isActionColumn(lastColumn))));
  const shellClassName = [
    'table-wrap',
    'data-table-shell',
    shouldStickLastColumn ? 'data-table-shell-sticky-last' : '',
    isNonDataBody ? 'data-table-shell-empty' : ''
  ].filter(Boolean).join(' ');
  const tableClassName = [
    'data-table',
    `data-table-${density}`,
    stickyHeader ? 'data-table-sticky' : '',
    shouldStickLastColumn ? 'data-table-sticky-last' : '',
    isNonDataBody ? 'data-table-empty' : '',
    visibleColumns.length === 0 ? 'data-table-all-hidden' : '',
    className || ''
  ].filter(Boolean).join(' ');

  const renderHiddenState = () => (
    <>
      <span>{resolvedHiddenLabel}</span>
      {onHiddenColumnKeysChange ? (
        <button className="data-table-empty-action" type="button" onClick={() => onHiddenColumnKeysChange([])}>
          {resolvedShowAllColumnsLabel}
        </button>
      ) : null}
    </>
  );

  // 纯文本空态自动升级为统一的暖纸徽标空状态，保留自定义 ReactNode 的独立呈现
  const resolvedEmptyContent = (() => {
    if (typeof emptyLabel === 'string' || typeof emptyLabel === 'number') {
      const labelText = String(emptyLabel).trim();
      if (!labelText || labelText === '-') {
        return <span className="data-table-empty-dash">{emptyLabel}</span>;
      }
      return (
        <EmptyState
          variant="table"
          compact={density === 'compact'}
          tone={emptyTone}
          icon={emptyIcon}
          label={labelText}
          description={emptyDescription}
          action={emptyAction}
        />
      );
    }
    return emptyLabel;
  })();

  return (
    <div
      className={shellClassName}
      data-density={density}
      data-refreshing={isRefreshingRows ? 'true' : undefined}
    >
      <table
        className={tableClassName}
        aria-label={ariaLabel}
        aria-busy={loading || isRefreshingRows ? 'true' : undefined}
      >
        <thead>
          <tr>
            {visibleColumns.length > 0 ? visibleColumns.map(({ column }) => {
              const columnSortDirection = sortState?.key === column.key ? sortState.direction : undefined;
              const columnRole = isActionColumn(column) ? 'actions' : undefined;
              return (
                <th
                  key={column.key}
                  className={[column.className, column.headerClassName].filter(Boolean).join(' ') || undefined}
                  data-align={column.align || 'left'}
                  data-column-key={column.key}
                  data-column-role={columnRole}
                  data-sortable={column.sortable ? 'true' : undefined}
                  data-sort-state={columnSortDirection || undefined}
                  aria-sort={ariaSortValue(column, columnSortDirection)}
                  style={columnStyle(column, isNonDataBody, columnWidths)}
                  scope="col"
                >
                  {renderHeader(column, columnSortDirection, onSortChange, text)}
                </th>
              );
            }) : (
              <th className="sr-only" scope="col">{text.common.columns}</th>
            )}
          </tr>
        </thead>
        {!isNonDataBody ? (
          <tbody>
            {state === 'loading'
              ? renderLoadingRows(visibleColumns, visibleColumnCount, loadingRowCount, loadingLabel ?? text.common.loading, columnWidths)
              : rows.map((row) => (
                <tr
                  key={row.key}
                  className={row.className}
                  data-row-key={String(row.key)}
                  data-selected={row.selected ? 'true' : undefined}
                >
                  {renderRowCells(row, visibleColumns, columnWidths)}
                </tr>
              ))}
          </tbody>
        ) : null}
      </table>
      {/* 空态 / 错误态 / 全列隐藏态使用独立居中的弹性舞台，避免受宽表横向滚动宽度偏移或被粘滞操作列遮挡表头 */}
      {isNonDataBody ? (
        <div
          className={[
            'table-empty',
            'data-table-empty-stage',
            density === 'compact' ? 'data-table-empty-stage-compact' : '',
            visibleColumns.length === 0 ? 'data-table-hidden-empty' : '',
            state === 'error' ? 'data-table-state-cell' : ''
          ].filter(Boolean).join(' ')}
        >
          {visibleColumns.length === 0
            ? renderHiddenState()
            : state === 'error'
              ? renderErrorState({
                  label: errorLabel ?? '-',
                  retryLabel: retryLabel ?? text.common.retry,
                  onRetry,
                  retryPending
                })
              : resolvedEmptyContent}
        </div>
      ) : null}
      <div className="data-table-mobile-list" aria-label={ariaLabel} role={mobileListRole}>
        {renderMobileRows({
          rows,
          visibleColumns,
          emptyContent: resolvedEmptyContent,
          hiddenLabel: resolvedHiddenLabel,
          showAllColumnsLabel: resolvedShowAllColumnsLabel,
          onHiddenColumnKeysChange,
          renderHiddenState,
          state,
          loadingLabel: loadingLabel ?? text.common.loading,
          loadingRowCount,
          errorLabel: errorLabel ?? '-',
          retryLabel: retryLabel ?? text.common.retry,
          onRetry,
          retryPending
        })}
      </div>
    </div>
  );
}

function orderIndexedColumns(
  columns: DataTableColumn[],
  columnOrder: readonly string[] | undefined
): Array<{ column: DataTableColumn; index: number }> {
  const indexed = columns.map((column, index) => ({ column, index }));
  if (!columnOrder?.length) return indexed;
  const rankMap = new Map<string, number>();
  columnOrder.forEach((key, rank) => {
    if (!rankMap.has(key)) rankMap.set(key, rank);
  });
  return [...indexed].sort((a, b) => {
    const rankA = rankMap.get(a.column.key);
    const rankB = rankMap.get(b.column.key);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return a.index - b.index;
  });
}

function renderMobileRows({
  rows,
  visibleColumns,
  emptyContent,
  hiddenLabel,
  showAllColumnsLabel,
  onHiddenColumnKeysChange,
  renderHiddenState,
  state,
  loadingLabel,
  loadingRowCount,
  errorLabel,
  retryLabel,
  onRetry,
  retryPending
}: {
  rows: DataTableRow[];
  visibleColumns: Array<{ column: DataTableColumn; index: number }>;
  emptyContent: ReactNode;
  hiddenLabel: ReactNode;
  showAllColumnsLabel: ReactNode;
  onHiddenColumnKeysChange: DataTableProps['onHiddenColumnKeysChange'];
  renderHiddenState: () => ReactNode;
  state: 'loading' | 'error' | null;
  loadingLabel: ReactNode;
  loadingRowCount: number;
  errorLabel: ReactNode;
  retryLabel: ReactNode;
  onRetry?: () => void;
  retryPending: boolean;
}) {
  if (visibleColumns.length === 0) {
    return (
      <div className="table-empty data-table-mobile-empty data-table-hidden-empty">
        {onHiddenColumnKeysChange ? renderHiddenState() : (
          <>
            <span>{hiddenLabel}</span>
            <span>{showAllColumnsLabel}</span>
          </>
        )}
      </div>
    );
  }

  if (state === 'loading') {
    return renderMobileLoadingRows(Math.min(Math.max(loadingRowCount, 1), 6), loadingLabel);
  }

  if (state === 'error') {
    return (
      <div className="table-empty data-table-mobile-empty data-table-state-cell">
        {renderErrorState({ label: errorLabel, retryLabel, onRetry, retryPending })}
      </div>
    );
  }

  if (rows.length === 0) {
    return <div className="table-empty data-table-mobile-empty">{emptyContent}</div>;
  }

  return rows.map((row) => renderMobileCard(row, visibleColumns));
}

function renderLoadingRows(
  visibleColumns: Array<{ column: DataTableColumn; index: number }>,
  visibleColumnCount: number,
  rowCount: number,
  label: ReactNode,
  columnWidths?: Readonly<Record<string, number>>
) {
  const count = Math.min(Math.max(rowCount, 1), 8);
  return Array.from({ length: count }, (_, rowIndex) => (
    <tr className="data-table-skeleton-row" key={`loading-${rowIndex}`} aria-hidden={rowIndex === 0 ? undefined : 'true'}>
      {visibleColumns.map(({ column }, columnIndex) => (
        <td
          key={column.key}
          data-align={column.align || 'left'}
          data-column-key={column.key}
          data-column-role={isActionColumn(column) ? 'actions' : undefined}
          style={columnStyle(column, false, columnWidths)}
        >
          {rowIndex === 0 && columnIndex === 0 ? (
            <span className="sr-only" role="status" aria-live="polite">{label}</span>
          ) : null}
          <span
            className="data-table-skeleton-cell"
            style={{ width: skeletonWidth(rowIndex, columnIndex, visibleColumnCount) }}
          />
        </td>
      ))}
    </tr>
  ));
}

function renderMobileLoadingRows(rowCount: number, label: ReactNode) {
  return Array.from({ length: rowCount }, (_, rowIndex) => (
    <article className="data-table-mobile-card data-table-mobile-card-skeleton" key={`mobile-loading-${rowIndex}`} role="listitem" aria-hidden={rowIndex === 0 ? undefined : 'true'}>
      {rowIndex === 0 ? <span className="sr-only" role="status" aria-live="polite">{label}</span> : null}
      <span className="data-table-skeleton-cell data-table-skeleton-title" />
      <span className="data-table-skeleton-cell data-table-skeleton-subtitle" />
      <div className="data-table-mobile-card-fields">
        <span className="data-table-skeleton-cell" />
        <span className="data-table-skeleton-cell" />
        <span className="data-table-skeleton-cell" />
        <span className="data-table-skeleton-cell" />
      </div>
    </article>
  ));
}

function renderErrorState({
  label,
  retryLabel,
  onRetry,
  retryPending
}: {
  label: ReactNode;
  retryLabel: ReactNode;
  onRetry?: () => void;
  retryPending: boolean;
}) {
  return (
    <div className="data-table-query-state" role="alert">
      <AlertCircle size={16} aria-hidden="true" />
      <span>{label}</span>
      {onRetry ? (
        <button className="data-table-empty-action" type="button" onClick={onRetry} disabled={retryPending}>
          {retryPending ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
          {retryLabel}
        </button>
      ) : null}
    </div>
  );
}

function skeletonWidth(rowIndex: number, columnIndex: number, columnCount: number) {
  if (columnCount <= 1) return '68%';
  const seed = (rowIndex * 17 + columnIndex * 11) % 31;
  return `${48 + seed}%`;
}

function findFullRowSpanCell(row: DataTableRow): DataTableCell | null {
  if (row.cells.length !== 1) return null;
  const normalized = normalizeCell(row.cells[0]);
  return (normalized.colSpan ?? 1) > 1 ? normalized : null;
}

function renderMobileCard(
  row: DataTableRow,
  visibleColumns: Array<{ column: DataTableColumn; index: number }>
) {
  const fullRowSpanCell = findFullRowSpanCell(row);
  if (fullRowSpanCell) {
    return (
      <article
        className={['data-table-mobile-card', 'data-table-mobile-card-span', row.className || ''].filter(Boolean).join(' ')}
        data-row-key={String(row.key)}
        data-selected={row.selected ? 'true' : undefined}
        key={row.key}
        role="listitem"
      >
        <div className={fullRowSpanCell.className}>{fullRowSpanCell.content}</div>
      </article>
    );
  }

  const items = visibleColumns.map(({ column, index }, visibleIndex) => {
    const cell = normalizeCell(row.cells[index]);
    return {
      column,
      cell,
      isAction: isActionColumn(column),
      visibleIndex,
      align: cell.align || column.align || 'left',
      label: mobileColumnLabel(column)
    };
  });
  const spanningItem = items.find((item) => (item.cell.colSpan || 1) >= visibleColumns.length);
  if (spanningItem) {
    return (
      <article
        className={['data-table-mobile-card', 'data-table-mobile-card-span', row.className || ''].filter(Boolean).join(' ')}
        data-row-key={String(row.key)}
        data-selected={row.selected ? 'true' : undefined}
        key={row.key}
        role="listitem"
      >
        <div className={spanningItem.cell.className}>{spanningItem.cell.content}</div>
      </article>
    );
  }

  const mobileItems = items.filter((item) => !item.column.mobileHidden);
  const contentItems = mobileItems.filter((item) => !item.isAction);
  const titleItem = contentItems.find((item) => item.column.mobileTitle) || contentItems[0];
  const subtitleItems = contentItems.filter((item) => item.column.mobileSubtitle && item !== titleItem);
  const badgeItems = contentItems.filter((item) => item.column.mobileBadge && item !== titleItem && !subtitleItems.includes(item));
  const actionItems = mobileItems.filter((item) => item.isAction);
  const summaryItems = new Set([...subtitleItems, ...badgeItems, ...actionItems, titleItem].filter(Boolean));
  const detailItems = mobileItems
    .filter((item) => !summaryItems.has(item))
    .sort((a, b) => (a.column.mobilePriority ?? a.visibleIndex) - (b.column.mobilePriority ?? b.visibleIndex));
  const hasHeader = Boolean(titleItem || subtitleItems.length || badgeItems.length);

  return (
    <article
      className={['data-table-mobile-card', row.className || ''].filter(Boolean).join(' ')}
      data-row-key={String(row.key)}
      data-selected={row.selected ? 'true' : undefined}
      key={row.key}
      role="listitem"
    >
      {hasHeader ? (
        <div className="data-table-mobile-card-head">
          <div className="data-table-mobile-card-title-group">
            {titleItem ? (
              <div className="data-table-mobile-card-title">{titleItem.cell.content}</div>
            ) : null}
            {subtitleItems.length > 0 ? (
              <div className="data-table-mobile-card-subtitle">
                {subtitleItems.map((item) => (
                  <span key={item.column.key}>{item.cell.content}</span>
                ))}
              </div>
            ) : null}
          </div>
          {badgeItems.length > 0 ? (
            <div className="data-table-mobile-card-badges">
              {badgeItems.map((item) => (
                <span key={item.column.key}>{item.cell.content}</span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {detailItems.length > 0 ? (
        <dl className="data-table-mobile-card-fields">
          {detailItems.map((item) => (
            <div
              className={['data-table-mobile-card-field', item.cell.className || ''].filter(Boolean).join(' ')}
              data-align={item.align}
              key={item.column.key}
              title={item.cell.title}
            >
              <dt>{item.label}</dt>
              <dd>{item.cell.content}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {actionItems.length > 0 ? (
        <div className="data-table-mobile-card-actions">
          {actionItems.map((item) => (
            <div key={item.column.key}>{item.cell.content}</div>
          ))}
        </div>
      ) : null}
    </article>
  );
}

function renderRowCells(
  row: DataTableRow,
  visibleColumns: Array<{ column: DataTableColumn; index: number }>,
  columnWidths?: Readonly<Record<string, number>>
) {
  // 全行单格跨列行（如展开详情行）优先绕过列索引映射，确保列重排或隐藏第 0 列时不错位、不消失
  const fullRowSpanCell = findFullRowSpanCell(row);
  if (fullRowSpanCell) {
    return [
      <td
        key={visibleColumns[0]?.column.key ?? 'span'}
        className={fullRowSpanCell.className || undefined}
        data-align={fullRowSpanCell.align || 'left'}
        title={fullRowSpanCell.title}
        colSpan={Math.max(1, visibleColumns.length)}
      >
        {fullRowSpanCell.content}
      </td>
    ];
  }

  const cells: ReactNode[] = [];
  for (let visibleIndex = 0; visibleIndex < visibleColumns.length; visibleIndex += 1) {
    const { column, index } = visibleColumns[visibleIndex];
    const cell = normalizeCell(row.cells[index]);
    const align = cell.align || column.align || 'left';
    const classNames = [column.className, column.cellClassName, cell.className].filter(Boolean).join(' ');
    const colSpan = Math.max(1, Math.min(cell.colSpan || 1, visibleColumns.length - visibleIndex));
    const style = colSpan === 1 ? columnStyle(column, false, columnWidths) : undefined;
    const columnRole = colSpan === 1 && isActionColumn(column) ? 'actions' : undefined;
    cells.push(
      <td
        key={column.key}
        className={classNames || undefined}
        data-align={align}
        data-column-key={column.key}
        data-column-role={columnRole}
        title={cell.title}
        colSpan={colSpan > 1 ? colSpan : undefined}
        style={style}
      >
        {cell.content}
      </td>
    );
    visibleIndex += colSpan - 1;
  }
  return cells;
}

function normalizeCell(cell: ReactNode | DataTableCell | undefined): DataTableCell {
  if (
    cell &&
    typeof cell === 'object' &&
    !isValidElement(cell) &&
    'content' in cell
  ) {
    return cell as DataTableCell;
  }
  return { content: cell ?? '' };
}

function columnStyle(
  column: DataTableColumn,
  compactForEmpty = false,
  columnWidths?: Readonly<Record<string, number>>
): CSSProperties | undefined {
  const isAction = isActionColumn(column);
  if (compactForEmpty) {
    // 空态下仅保留窄勾选列与操作列紧致宽度，去掉宽列 minWidth，避免表头溢出和横向滚动条
    if (column.key === 'select' && column.width) return { width: column.width };
    if (isAction) return { width: '1%' };
    return undefined;
  }
  const customWidthPx = columnWidths?.[column.key];
  if (typeof customWidthPx === 'number' && Number.isFinite(customWidthPx) && customWidthPx > 0) {
    const px = `${Math.round(customWidthPx)}px`;
    return {
      width: px,
      minWidth: px
    };
  }
  if (!column.width && !column.minWidth && !isAction) return undefined;
  return {
    width: column.width || (isAction ? '1%' : undefined),
    minWidth: column.minWidth
  };
}

function isActionColumn(column: DataTableColumn) {
  return column.role === 'actions';
}

function mobileColumnLabel(column: DataTableColumn) {
  return column.mobileLabel ?? column.viewLabel ?? column.header;
}

function renderHeader(
  column: DataTableColumn,
  sortDirection: DataTableSortDirection | undefined,
  onSortChange: DataTableProps['onSortChange'],
  text: ReturnType<typeof useText>
) {
  if (!column.sortable) return column.header;

  const nextDirection: DataTableSortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
  const Icon = sortDirection === 'asc' ? ArrowUp : sortDirection === 'desc' ? ArrowDown : ArrowUpDown;
  const label = column.sortLabel || (typeof column.header === 'string' ? column.header : column.key);
  const directionLabel = nextDirection === 'asc' ? text.common.ascending : text.common.descending;

  return (
    <button
      className="data-table-sort"
      type="button"
      data-sort-state={sortDirection || 'none'}
      disabled={!onSortChange}
      aria-label={text.common.sortBy.replace('{label}', label).replace('{direction}', directionLabel)}
      onClick={() => onSortChange?.({ key: column.key, direction: nextDirection }, column)}
    >
      <span className="data-table-sort-label">{column.header}</span>
      <Icon className="data-table-sort-icon" size={14} aria-hidden="true" />
    </button>
  );
}

function ariaSortValue(column: DataTableColumn, sortDirection: DataTableSortDirection | undefined) {
  if (!column.sortable) return undefined;
  if (sortDirection === 'asc') return 'ascending';
  if (sortDirection === 'desc') return 'descending';
  return 'none';
}
