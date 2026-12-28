import { ArrowDown, ArrowUp, Check, ChevronDown, Columns3, RotateCcw } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { clampTableColumnWidthPx, isTableColumnOrderLocked } from '../../hooks/useTableViewPreferences';
import { useText } from '../../locales';
import type { DataTableColumn } from './DataTable';
import { FloatingDropdown } from './FloatingDropdown';
import { useWorkbenchCopy } from './workbenchCopy';
import '../../styles/data-workspace.css';

export type DataTableToolbarProps = {
  search?: ReactNode;
  filters?: ReactNode;
  state?: ReactNode;
  viewOptions?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
};

export function DataTableToolbar({
  search,
  filters,
  state,
  viewOptions,
  actions,
  children,
  className
}: DataTableToolbarProps) {
  const hasMain = Boolean(children || search || filters || state);
  const hasActions = Boolean(viewOptions || actions);

  return (
    <div className={['data-table-toolbar', className || ''].filter(Boolean).join(' ')}>
      {hasMain ? (
        <div className="data-table-toolbar-main">
          {children ? <div className="data-table-toolbar-content">{children}</div> : null}
          {search ? <div className="data-table-toolbar-search">{search}</div> : null}
          {filters ? <div className="data-table-toolbar-filters">{filters}</div> : null}
          {state ? <div className="data-table-toolbar-state">{state}</div> : null}
        </div>
      ) : null}
      {hasActions ? (
        <div className="data-table-toolbar-actions">
          {viewOptions}
          {actions}
        </div>
      ) : null}
    </div>
  );
}

const WIDTH_PRESETS = [
  { key: 'narrow', widthPx: 120 },
  { key: 'auto', widthPx: null },
  { key: 'wide', widthPx: 260 },
] as const;

export type DataTableViewOptionsProps = {
  columns: DataTableColumn[];
  hiddenColumnKeys?: readonly string[];
  onHiddenColumnKeysChange: (hiddenColumnKeys: string[]) => void;
  /** 可选列顺序（配合 useTableViewPreferences） */
  columnOrder?: readonly string[];
  /** 可选列上移/下移回调（自动跳过 select/actions 锁定列） */
  onMoveColumn?: (columnKey: string, direction: 'up' | 'down') => void;
  /** 可选列宽覆盖表（px） */
  columnWidths?: Readonly<Record<string, number>>;
  /** 可选列宽预设回调（传 null 恢复默认宽度） */
  onColumnWidthChange?: (columnKey: string, widthPx: number | null) => void;
  /** 可选行密度 */
  density?: 'default' | 'compact';
  /** 可选行密度切换回调 */
  onDensityChange?: (density: 'default' | 'compact') => void;
  /** 视图是否已被自定义（控制「恢复默认视图」按钮可用态） */
  isCustomized?: boolean;
  /** 仅作用于当前表的「恢复默认视图」回调 */
  onResetView?: () => void;
  label?: ReactNode;
  menuLabel?: ReactNode;
  resetLabel?: ReactNode;
  emptyLabel?: ReactNode;
  className?: string;
  size?: 'sm' | 'md';
  align?: 'start' | 'end';
  disabled?: boolean;
  getColumnLabel?: (column: DataTableColumn) => ReactNode;
};

export function DataTableViewOptions({
  columns,
  hiddenColumnKeys = [],
  onHiddenColumnKeysChange,
  columnOrder,
  onMoveColumn,
  columnWidths,
  onColumnWidthChange,
  density,
  onDensityChange,
  isCustomized,
  onResetView,
  label,
  menuLabel,
  resetLabel,
  emptyLabel,
  className,
  size = 'md',
  align = 'end',
  disabled = false,
  getColumnLabel
}: DataTableViewOptionsProps) {
  const text = useText();
  const copy = useWorkbenchCopy();
  const hasEnhancedLayoutControls = Boolean(onMoveColumn || onColumnWidthChange || onDensityChange);
  const resolvedLabel = label ?? text.common.view;
  const resolvedMenuLabel = menuLabel ?? text.common.toggleColumns;
  const resolvedResetLabel = resetLabel ?? (onResetView ? copy.resetDefaultView : text.common.reset);
  const resolvedEmptyLabel = emptyLabel ?? text.common.noToggleColumns;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const id = useId();

  const orderedColumns = useMemo(() => {
    if (!columnOrder?.length) return columns;
    const rankMap = new Map<string, number>();
    columnOrder.forEach((key, idx) => {
      if (!rankMap.has(key)) rankMap.set(key, idx);
    });
    return [...columns].sort((a, b) => {
      const rankA = rankMap.get(a.key);
      const rankB = rankMap.get(b.key);
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
      if (rankA !== undefined) return -1;
      if (rankB !== undefined) return 1;
      return 0;
    });
  }, [columnOrder, columns]);

  const hideableColumns = useMemo(
    () => orderedColumns.filter((column) => column.hideable !== false && column.key !== 'select' && column.role !== 'actions'),
    [orderedColumns]
  );

  // 参与布局调整（排序/宽度）的列集合（隐藏 select 与 actions 固定操作列）
  const layoutColumns = useMemo(
    () => orderedColumns.filter((column) => column.key !== 'select' && column.role !== 'actions'),
    [orderedColumns]
  );

  // 可自由调整顺序的列集合（排除显式 lockedOrder: true 列，以准确计算首尾禁用态）
  const movableColumnKeys = useMemo(
    () => layoutColumns.filter((column) => !isTableColumnOrderLocked(column)).map((column) => column.key),
    [layoutColumns]
  );

  const normalizedHiddenKeys = useMemo(() => uniqueKeys(hiddenColumnKeys), [hiddenColumnKeys]);
  const hideableColumnKeys = useMemo(() => new Set(hideableColumns.map((column) => column.key)), [hideableColumns]);
  const hiddenColumnSet = useMemo(() => new Set(normalizedHiddenKeys), [normalizedHiddenKeys]);
  const visibleCount = hideableColumns.filter((column) => !hiddenColumnSet.has(column.key)).length;
  const hasHiddenHideableColumns = normalizedHiddenKeys.some((key) => hideableColumnKeys.has(key));
  const effectiveCustomized = isCustomized ?? hasHiddenHideableColumns;
  const displayColumns = hasEnhancedLayoutControls ? layoutColumns : hideableColumns;
  const triggerDisabled = disabled || (displayColumns.length === 0 && !onDensityChange);

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const setColumnVisible = (columnKey: string, visible: boolean) => {
    const nextHiddenKeys = visible
      ? normalizedHiddenKeys.filter((key) => key !== columnKey)
      : [...normalizedHiddenKeys, columnKey];
    onHiddenColumnKeysChange(uniqueKeys(nextHiddenKeys));
  };

  const resetHiddenColumns = () => {
    if (onResetView) {
      onResetView();
      return;
    }
    onHiddenColumnKeysChange(normalizedHiddenKeys.filter((key) => !hideableColumnKeys.has(key)));
  };

  const renderColumnLabel = (column: DataTableColumn) => (
    getColumnLabel?.(column) ?? column.viewLabel ?? column.header
  );

  const plainColumnName = (column: DataTableColumn) => {
    const labelNode = renderColumnLabel(column);
    return typeof labelNode === 'string' || typeof labelNode === 'number'
      ? String(labelNode)
      : column.key;
  };

  const triggerAriaLabel =
    typeof resolvedLabel === 'string' && typeof resolvedMenuLabel === 'string'
      ? `${resolvedLabel} (${resolvedMenuLabel})`
      : typeof resolvedMenuLabel === 'string'
        ? resolvedMenuLabel
        : undefined;

  const menuWidth = hasEnhancedLayoutControls ? 304 : 204;

  return (
    <div
      className={['data-table-view', className || ''].filter(Boolean).join(' ')}
      data-size={size}
    >
      <button
        ref={triggerRef}
        className="data-table-view-trigger"
        type="button"
        disabled={triggerDisabled}
        aria-label={triggerAriaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-active={effectiveCustomized ? 'true' : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        <Columns3 size={14} aria-hidden="true" />
        <span>{resolvedLabel}</span>
        {hasHiddenHideableColumns ? (
          <span className="data-table-view-trigger-badge" aria-hidden="true">
            {visibleCount}/{hideableColumns.length}
          </span>
        ) : null}
        <ChevronDown className="data-table-view-trigger-chevron" size={14} aria-hidden="true" data-open={open ? 'true' : undefined} />
      </button>
      <FloatingDropdown
        open={open}
        anchorRef={triggerRef}
        menuRef={menuRef}
        align={align}
        width={menuWidth}
        className="data-table-view-menu"
        id={id}
        role="dialog"
        labelledBy={`${id}-label`}
        onPortalMounted={() => {
          const firstFocusable = menuRef.current?.querySelector<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])'
          );
          firstFocusable?.focus();
        }}
      >
        <div className="data-table-view-menu-head">
          <span id={`${id}-label`} className="data-table-view-menu-title">{resolvedMenuLabel}</span>
          <span
            className="data-table-view-count"
            data-filtered={hasHiddenHideableColumns ? 'true' : undefined}
          >
            {visibleCount}/{hideableColumns.length}
          </span>
        </div>

        {onDensityChange ? (
          <div className="dwb-view-section">
            <span className="dwb-view-section-label">{copy.densityLabel}</span>
            <div className="dwb-density-group" role="group" aria-label={copy.densityLabel}>
              <button
                type="button"
                className="dwb-density-btn"
                aria-pressed={density !== 'compact'}
                onClick={() => onDensityChange('default')}
              >
                {copy.densityDefault}
              </button>
              <button
                type="button"
                className="dwb-density-btn"
                aria-pressed={density === 'compact'}
                onClick={() => onDensityChange('compact')}
              >
                {copy.densityCompact}
              </button>
            </div>
          </div>
        ) : null}

        <div className="data-table-view-options">
          {displayColumns.length > 0 ? displayColumns.map((column) => {
            const canHide = column.hideable !== false;
            const visible = !hiddenColumnSet.has(column.key);
            const colName = plainColumnName(column);
            const currentWidth = columnWidths?.[column.key] ?? null;
            const orderLocked = isTableColumnOrderLocked(column);
            const movableIdx = orderLocked ? -1 : movableColumnKeys.indexOf(column.key);
            const disableMoveUp = orderLocked || movableIdx <= 0;
            const disableMoveDown = orderLocked || movableIdx < 0 || movableIdx >= movableColumnKeys.length - 1;

            const checkboxOption = (
              <label
                className="data-table-view-option"
                key={hasEnhancedLayoutControls ? undefined : column.key}
                data-checked={visible ? 'true' : undefined}
                data-disabled={!canHide ? 'true' : undefined}
              >
                <input
                  className="sr-only"
                  type="checkbox"
                  checked={visible}
                  disabled={!canHide}
                  onChange={(event) => canHide && setColumnVisible(column.key, event.currentTarget.checked)}
                />
                <span className="data-table-view-option-indicator" aria-hidden="true">
                  {visible ? <Check size={11} strokeWidth={2.75} /> : null}
                </span>
                <span className="data-table-view-option-label">{renderColumnLabel(column)}</span>
              </label>
            );

            if (!hasEnhancedLayoutControls) {
              return checkboxOption;
            }

            return (
              <div className="dwb-view-col-row" key={column.key} data-view-column-key={column.key}>
                {checkboxOption}
                <div className="dwb-view-col-controls">
                  {onColumnWidthChange ? (
                    <div className="dwb-view-width-group" role="group" aria-label={copy.columnWidthGroupLabel(colName)}>
                      {WIDTH_PRESETS.map((preset) => {
                        const presetLabel =
                          preset.key === 'narrow'
                            ? copy.columnWidthNarrow
                            : preset.key === 'wide'
                              ? copy.columnWidthWide
                              : copy.columnWidthAuto;
                        const clampedPresetWidth =
                          preset.widthPx === null
                            ? null
                            : clampTableColumnWidthPx(preset.widthPx, column);
                        const active =
                          clampedPresetWidth === null
                            ? currentWidth === null
                            : currentWidth === clampedPresetWidth;
                        return (
                          <button
                            key={preset.key}
                            type="button"
                            className="dwb-view-width-btn"
                            aria-pressed={active}
                            onClick={() => onColumnWidthChange(column.key, clampedPresetWidth)}
                          >
                            {presetLabel}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {onMoveColumn ? (
                    <div className="dwb-view-move-group">
                      <button
                        type="button"
                        className="dwb-view-move-btn"
                        disabled={disableMoveUp}
                        aria-label={copy.moveColumnUp(colName)}
                        onClick={() => onMoveColumn(column.key, 'up')}
                      >
                        <ArrowUp size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="dwb-view-move-btn"
                        disabled={disableMoveDown}
                        aria-label={copy.moveColumnDown(colName)}
                        onClick={() => onMoveColumn(column.key, 'down')}
                      >
                        <ArrowDown size={12} aria-hidden="true" />
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            );
          }) : (
            <div className="data-table-view-empty">{resolvedEmptyLabel}</div>
          )}
        </div>
        <div className="data-table-view-menu-footer">
          <button className="data-table-view-reset" type="button" disabled={!effectiveCustomized} onClick={resetHiddenColumns}>
            <RotateCcw size={13} aria-hidden="true" />
            <span>{resolvedResetLabel}</span>
          </button>
        </div>
      </FloatingDropdown>
    </div>
  );
}

function uniqueKeys(keys: readonly string[]) {
  return [...new Set(keys.filter(Boolean))];
}
