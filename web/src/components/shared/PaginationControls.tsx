import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { SelectDropdown } from './SelectDropdown';

export interface PaginationControlsProps {
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  className?: string;
  /** 总条目数，传入后展示统一的「总计：N」标签 */
  totalItems?: number;
  totalLabel?: ReactNode;
  rowsPerPage?: number;
  rowsPerPageOptions?: readonly number[];
  onRowsPerPageChange?: (rowsPerPage: number) => void;
  rowsPerPageLabel?: ReactNode;
  /** 可选禁用全部翻页与页容量切换 */
  disabled?: boolean;
  /** 当页码越界（page > totalPages）时自动纠回最后有效页 */
  autoClampOutOfRange?: boolean;
}

type PageItem = number | 'start-gap' | 'end-gap';

export function PaginationControls({
  page,
  totalPages,
  onPageChange,
  className,
  totalItems,
  totalLabel,
  rowsPerPage,
  rowsPerPageOptions,
  onRowsPerPageChange,
  rowsPerPageLabel,
  disabled = false,
  autoClampOutOfRange = false
}: PaginationControlsProps) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const resolvedRowsPerPageLabel = rowsPerPageLabel ?? text.common.rowsPerPage;
  const resolvedTotalLabel = totalLabel ?? (language === 'en-US' ? 'Total:' : '总计：');
  const safeTotalItems = normalizeNonNegativeInteger(totalItems);
  const isZeroMatches = safeTotalItems === 0;
  // 零匹配时强制钳制到第 1 页且总页数为 1，避免残留旧 totalPages/page 允许误翻页
  const safeTotal = isZeroMatches ? 1 : Math.max(1, Math.floor(totalPages || 1));
  const rawPage = isZeroMatches ? 1 : Math.max(1, Math.floor(page || 1));
  const safePage = Math.min(rawPage, safeTotal);
  const pageSizeOptions = normalizedRowsPerPageOptions(rowsPerPageOptions, rowsPerPage);
  const safeRowsPerPage = normalizePositiveInteger(rowsPerPage);
  const showRowsPerPage = Boolean(safeRowsPerPage && onRowsPerPageChange && pageSizeOptions.length > 0);
  const pageItems = paginationItems(safePage, safeTotal);
  const compactPageItems = compactPaginationItems(safePage, safeTotal);
  const pageLabel = (targetPage: number) => text.dashboard.pageOf
    .replace('{current}', String(targetPage))
    .replace('{total}', String(safeTotal));

  useEffect(() => {
    if (!autoClampOutOfRange || disabled) return;
    if (rawPage > safeTotal) {
      onPageChange(safeTotal);
    }
  }, [autoClampOutOfRange, disabled, onPageChange, rawPage, safeTotal]);

  if (safeTotal <= 1 && !showRowsPerPage && safeTotalItems === undefined) return null;

  const goToPage = (nextPage: number) => {
    if (disabled || isZeroMatches) return;
    const target = Math.min(Math.max(1, nextPage), safeTotal);
    if (target !== safePage) onPageChange(target);
  };

  const changeRowsPerPage = (nextRowsPerPage: number) => {
    if (disabled) return;
    if (nextRowsPerPage !== safeRowsPerPage) {
      onRowsPerPageChange?.(nextRowsPerPage);
    }
  };

  const renderPageItems = (items: PageItem[], keyPrefix: string) => items.map((item) => item === 'start-gap' || item === 'end-gap' ? (
    <span className="pagination-gap" key={`${keyPrefix}-${item}`}>...</span>
  ) : (
    <button
      className="pagination-page"
      key={`${keyPrefix}-${item}`}
      type="button"
      disabled={disabled || (isZeroMatches && item !== safePage)}
      aria-current={item === safePage ? 'page' : undefined}
      aria-label={pageLabel(item)}
      onClick={() => goToPage(item)}
    >
      {item}
    </button>
  ));

  const prevDisabled = disabled || isZeroMatches || safePage <= 1;
  const nextDisabled = disabled || isZeroMatches || safePage >= safeTotal;

  return (
    <nav className={['pagination', className || ''].filter(Boolean).join(' ')} aria-label={text.common.pagination}>
      <div className="pagination-meta">
        {safeTotalItems !== undefined ? (
          <span className="pagination-total">
            <span className="pagination-total-label">{resolvedTotalLabel}</span>
            <strong className="pagination-total-value">{safeTotalItems}</strong>
          </span>
        ) : (
          <span className="pagination-info">{pageLabel(safePage)}</span>
        )}
        {showRowsPerPage ? (
          <label className="pagination-page-size">
            <span>{resolvedRowsPerPageLabel}</span>
            <SelectDropdown
              className="pagination-page-size-select"
              size="sm"
              indicator="updown"
              align="end"
              disabled={disabled}
              value={String(safeRowsPerPage)}
              ariaLabel={typeof resolvedRowsPerPageLabel === 'string' ? resolvedRowsPerPageLabel : text.common.rowsPerPage}
              onChange={(value) => changeRowsPerPage(Number(value))}
              options={pageSizeOptions.map((option) => ({ value: String(option), label: String(option) }))}
            />
          </label>
        ) : null}
      </div>
      <div className="pagination-controls">
        <button className="pagination-btn" type="button" disabled={prevDisabled} onClick={() => goToPage(1)} title={pageLabel(1)} aria-label={pageLabel(1)}>
          <ChevronsLeft size={14} aria-hidden="true" />
          <span className="sr-only">{pageLabel(1)}</span>
        </button>
        <button className="pagination-btn" type="button" disabled={prevDisabled} onClick={() => goToPage(safePage - 1)} title={text.dashboard.prev} aria-label={text.dashboard.prev}>
          <ChevronLeft size={14} aria-hidden="true" />
          <span className="sr-only">{text.dashboard.prev}</span>
        </button>
        <div className="pagination-pages pagination-pages-full">
          {renderPageItems(pageItems, 'full')}
        </div>
        <div className="pagination-pages pagination-pages-compact">
          {renderPageItems(compactPageItems, 'compact')}
        </div>
        <button className="pagination-btn" type="button" disabled={nextDisabled} onClick={() => goToPage(safePage + 1)} title={text.dashboard.next} aria-label={text.dashboard.next}>
          <ChevronRight size={14} aria-hidden="true" />
          <span className="sr-only">{text.dashboard.next}</span>
        </button>
        <button className="pagination-btn" type="button" disabled={nextDisabled} onClick={() => goToPage(safeTotal)} title={pageLabel(safeTotal)} aria-label={pageLabel(safeTotal)}>
          <ChevronsRight size={14} aria-hidden="true" />
          <span className="sr-only">{pageLabel(safeTotal)}</span>
        </button>
      </div>
    </nav>
  );
}

function paginationItems(page: number, totalPages: number): PageItem[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }

  const items = new Set<number>([1, totalPages, page - 1, page, page + 1]);
  if (page <= 3) {
    items.add(2);
    items.add(3);
    items.add(4);
  }
  if (page >= totalPages - 2) {
    items.add(totalPages - 1);
    items.add(totalPages - 2);
    items.add(totalPages - 3);
  }

  const sorted = [...items]
    .filter((item) => item >= 1 && item <= totalPages)
    .sort((a, b) => a - b);

  return sorted.reduce<PageItem[]>((result, item, index) => {
    const previous = sorted[index - 1];
    if (index > 0 && item - previous > 1) {
      result.push(previous === 1 ? 'start-gap' : 'end-gap');
    }
    result.push(item);
    return result;
  }, []);
}

function compactPaginationItems(page: number, totalPages: number): PageItem[] {
  if (totalPages <= 5) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }

  if (page <= 3) {
    return [1, 2, 3, 'end-gap', totalPages];
  }

  if (page >= totalPages - 2) {
    return [1, 'start-gap', totalPages - 2, totalPages - 1, totalPages];
  }

  return [1, 'start-gap', page, 'end-gap', totalPages];
}

function normalizedRowsPerPageOptions(options: readonly number[] | undefined, rowsPerPage: number | undefined) {
  const values = options?.length ? options : [10, 20, 50];
  return uniquePositiveIntegers([...values, rowsPerPage]);
}

function uniquePositiveIntegers(values: Array<number | undefined>) {
  const result: number[] = [];
  for (const value of values) {
    const normalized = normalizePositiveInteger(value);
    if (normalized && !result.includes(normalized)) {
      result.push(normalized);
    }
  }
  return result;
}

function normalizePositiveInteger(value: number | undefined) {
  if (!Number.isFinite(value)) return undefined;
  const normalized = Math.floor(Number(value));
  return normalized > 0 ? normalized : undefined;
}

function normalizeNonNegativeInteger(value: number | undefined) {
  if (!Number.isFinite(value)) return undefined;
  const normalized = Math.floor(Number(value));
  return normalized >= 0 ? normalized : undefined;
}
