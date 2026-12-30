import { ChevronDown, Download, FileSpreadsheet, FileText, History, Loader2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { FloatingDropdown } from '../../components/shared';
import { cn } from '../../lib/utils';
import { useExportCopy } from './copy';
import type { ConsoleExportFormat, ConsoleExportScopeMode } from './types';
import '../../styles/data-workspace.css';

export type ExportSplitButtonVariant = 'toolbar' | 'dock';

export type ExportSplitButtonProps = {
  /** 按钮样式变体：toolbar 用于工作台顶部工具栏，dock 用于底部勾选浮动操作条 */
  variant?: ExportSplitButtonVariant;
  /** 导出范围：matching（按已生效条件跨页）或 selected（仅当前页勾选） */
  scopeMode: ConsoleExportScopeMode;
  /** 当前范围条数：matching 传跨页总数（未就绪/失败传 null），selected 传已勾选条数 */
  count: number | null;
  /** 经 resolveExportColumns 解析后的有序可见可导出后端列名；为空时禁用导出 */
  columns: readonly string[];
  /** 是否正在提交导出请求 */
  submitting?: boolean;
  /** Q7 缺词/范围未确认暂停态，为 true 时强制禁用导出 */
  scopeActionsPaused?: boolean;
  /** 外部禁用标志 */
  disabled?: boolean;
  /** 外部禁用原因提示（覆盖默认通用禁用提示） */
  disabledReason?: string;
  /** 权限门禁：为 false 时完全隐藏组件，不渲染按钮或菜单 */
  canExport?: boolean;
  /** 自定义主按钮标签 */
  label?: string;
  /** 点击导出动作回调（主按钮固定导出 xlsx，下拉菜单可选 xlsx / csv） */
  onExport: (format: ConsoleExportFormat) => void;
  /** 打开统一导出记录抽屉（仅 toolbar 变体渲染「查看导出记录」菜单项） */
  onOpenHistory?: () => void;
  /** 容器自定义无障碍标签 */
  ariaLabel?: string;
  className?: string;
};

/**
 * Q34 / Q35 统一导出分体式按钮（无字段配置弹窗）：
 * - 主点直接导出 `.xlsx`，右侧下拉选择 `.xlsx` / `.csv` 或（仅 toolbar 变体）「查看导出记录」；
 * - 隐藏列绝不传入，零可导出可见列 / 零匹配 / Q7 暂停态均强制禁用并给出清晰 `title` 提示；
 * - 权限门禁 `canExport === false` 时返回 `null`。
 */
export function ExportSplitButton({
  variant = 'toolbar',
  scopeMode,
  count,
  columns,
  submitting = false,
  scopeActionsPaused = false,
  disabled = false,
  disabledReason,
  canExport = true,
  label,
  onExport,
  onOpenHistory,
  ariaLabel,
  className,
}: ExportSplitButtonProps) {
  const copy = useExportCopy();
  const [menuOpen, setMenuOpen] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const hasValidCount = count !== null && count > 0;
  const exportDisabled = Boolean(
    disabled || submitting || scopeActionsPaused || columns.length === 0 || !hasValidCount
  );

  const showHistoryAction = variant === 'toolbar' && Boolean(onOpenHistory);
  // toolbar 变体带「查看导出记录」时，仅硬禁用或提交中才禁用下拉箭头，避免零匹配/暂停态下无法打开历史记录
  const triggerDisabled = showHistoryAction ? Boolean(disabled || submitting) : exportDisabled;

  const computedDisabledReason = (() => {
    if (!exportDisabled) return undefined;
    if (submitting) return copy.splitButton.disabledReasons.submitting;
    if (scopeActionsPaused) return copy.splitButton.disabledReasons.paused;
    if (columns.length === 0) return copy.splitButton.disabledReasons.noColumns;
    if (scopeMode === 'matching' && count === null) {
      return copy.splitButton.disabledReasons.countPending;
    }
    if (!hasValidCount) {
      return scopeMode === 'matching'
        ? copy.splitButton.disabledReasons.emptyMatching
        : copy.splitButton.disabledReasons.emptySelected;
    }
    return disabledReason || copy.splitButton.disabledReasons.generic;
  })();

  useEffect(() => {
    if (triggerDisabled && menuOpen) {
      setMenuOpen(false);
    }
  }, [menuOpen, triggerDisabled]);

  useEffect(() => {
    if (!menuOpen) return undefined;

    const handleOutsidePointer = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (splitRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setMenuOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
        return;
      }

      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ??
            []
        );
        if (items.length === 0) return;
        event.preventDefault();
        const currentIndex = items.findIndex((el) => el === document.activeElement);
        let nextIndex: number;
        if (event.key === 'Home') {
          nextIndex = 0;
        } else if (event.key === 'End') {
          nextIndex = items.length - 1;
        } else if (event.key === 'ArrowDown') {
          nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
        } else {
          nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
        }
        items[nextIndex]?.focus();
      }
    };

    document.addEventListener('pointerdown', handleOutsidePointer);
    document.addEventListener('mousedown', handleOutsidePointer);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointer);
      document.removeEventListener('mousedown', handleOutsidePointer);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [menuOpen]);

  if (!canExport) {
    return null;
  }

  const primaryLabel = submitting
    ? copy.splitButton.submittingLabel
    : label ??
      (variant === 'dock' ? copy.splitButton.dockLabel : copy.splitButton.toolbarLabel);

  const countText =
    variant === 'toolbar' && scopeMode === 'matching'
      ? count !== null
        ? copy.splitButton.matchingCountBadge(count)
        : copy.dash
      : null;

  const handlePrimaryExport = () => {
    if (exportDisabled) return;
    setMenuOpen(false);
    onExport('xlsx');
  };

  const handleMenuExport = (format: ConsoleExportFormat) => {
    if (exportDisabled) return;
    setMenuOpen(false);
    onExport(format);
  };

  const handleOpenHistory = () => {
    setMenuOpen(false);
    onOpenHistory?.();
  };

  return (
    <div
      ref={splitRef}
      className={cn('dwb-export-split', className)}
      role="group"
      aria-label={ariaLabel ?? primaryLabel}
      data-export-split={variant}
      data-variant={variant}
      data-export-scope={scopeMode}
      data-open={menuOpen ? 'true' : undefined}
      data-disabled={exportDisabled ? 'true' : undefined}
    >
      <button
        type="button"
        className="dwb-export-split-primary"
        data-export-primary="true"
        disabled={exportDisabled}
        title={computedDisabledReason}
        aria-busy={submitting || undefined}
        onClick={handlePrimaryExport}
      >
        {submitting ? (
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
        ) : (
          <Download size={13} aria-hidden="true" />
        )}
        <span>{primaryLabel}</span>
        {countText ? <span className="dwb-export-split-count">{countText}</span> : null}
      </button>

      <span className="dwb-export-split-divider" aria-hidden="true" />

      <button
        ref={triggerRef}
        type="button"
        className="dwb-export-split-trigger"
        data-export-menu-trigger="true"
        disabled={triggerDisabled}
        title={triggerDisabled ? computedDisabledReason : copy.splitButton.menuAriaLabel}
        aria-label={copy.splitButton.menuAriaLabel}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <ChevronDown
          size={13}
          className="dwb-export-split-chevron"
          data-open={menuOpen ? 'true' : undefined}
          aria-hidden="true"
        />
      </button>

      <FloatingDropdown
        open={menuOpen}
        anchorRef={splitRef}
        menuRef={menuRef}
        align="end"
        width={220}
        className="dwb-export-split-menu"
        id={menuId}
        role="menu"
        onPortalMounted={() => {
          const firstEnabled = menuRef.current?.querySelector<HTMLButtonElement>(
            '[role="menuitem"]:not(:disabled)'
          );
          firstEnabled?.focus();
        }}
      >
        <button
          type="button"
          role="menuitem"
          className="dwb-export-split-item"
          data-export-format="xlsx"
          disabled={exportDisabled}
          title={computedDisabledReason}
          onClick={() => handleMenuExport('xlsx')}
        >
          <span className="dwb-export-split-item-main">
            <FileSpreadsheet size={14} aria-hidden="true" />
            <span>{copy.splitButton.exportExcel}</span>
          </span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="dwb-export-split-item"
          data-export-format="csv"
          disabled={exportDisabled}
          title={computedDisabledReason}
          onClick={() => handleMenuExport('csv')}
        >
          <span className="dwb-export-split-item-main">
            <FileText size={14} aria-hidden="true" />
            <span>{copy.splitButton.exportCsv}</span>
          </span>
        </button>

        {showHistoryAction ? (
          <>
            <div className="dwb-export-split-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="dwb-export-split-item"
              data-export-history="true"
              onClick={handleOpenHistory}
            >
              <span className="dwb-export-split-item-main">
                <History size={14} aria-hidden="true" />
                <span>{copy.splitButton.viewHistory}</span>
              </span>
            </button>
          </>
        ) : null}
      </FloatingDropdown>
    </div>
  );
}
