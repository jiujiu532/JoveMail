import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useAppStore } from '../../store';
import { cn } from '../../lib/utils';

export type BulkActionDockProps = {
  /** 已选中项总数；为 0 时不渲染任何占位，实现 0px 表格跳动 */
  count: number;
  /** 可选自定义计数文案（如跨页场景「已选 3 项（本页 1 项）」），默认渲染「已选 N 项」 */
  summary?: ReactNode;
  /** 业务定制的批量动作按钮（无框幽灵风格，推荐使用 .bulk-dock-btn / .bulk-dock-btn.is-danger） */
  children: ReactNode;
  /** 清空全部选择回调（点击 × Esc 或按下 Escape 触发） */
  onClear: () => void;
  /** 清空按钮自定义无障碍标签 */
  clearLabel?: string;
  /** 批量操作整体禁用态（未显式指定 clearDisabled 时同时禁用清空按钮与 Esc） */
  disabled?: boolean;
  /** 单独控制清空按钮（×）与 Esc 的禁用态；缺词/降级暂停态下应传 false 以允许清空选择 */
  clearDisabled?: boolean;
  /** 区域无障碍标签 */
  ariaLabel?: string;
  className?: string;
};

/**
 * DawmUI v4.3 底部轻浮层批量操作条：
 * - 未勾选（count === 0）完全隐藏，绝不在工具栏下方常驻死行或令表格跳动；
 * - 勾选 >= 1 项后于整屏视口底部中轴居中抬高浮现（bottom: 76px，稳居分页分割线上方）；
 * - 支持 Esc 一键清空选择（有弹窗打开时自动让位不抢焦点）。
 */
export function BulkActionDock({
  count,
  summary,
  children,
  onClear,
  clearLabel,
  disabled = false,
  clearDisabled,
  ariaLabel,
  className,
}: BulkActionDockProps) {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const isClearDisabled = clearDisabled ?? disabled;

  useEffect(() => {
    if (count <= 0 || isClearDisabled) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // 有弹窗或确认框打开时，Esc 优先交给弹窗关闭，不误清空底层选择。
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      onClear();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [count, isClearDisabled, onClear]);

  if (count <= 0) return null;

  const resolvedAriaLabel = ariaLabel ?? (isZh ? '批量操作' : 'Bulk actions');
  const resolvedClearLabel = clearLabel ?? (isZh ? '清空选择' : 'Clear selection');

  return (
    <div
      className={cn('bulk-dock', className)}
      role="region"
      aria-label={resolvedAriaLabel}
    >
      <div className="bulk-dock-count" aria-live="polite">
        <span className="bulk-dock-count-num">{count}</span>
        <span className="bulk-dock-count-text">
          {summary ?? (isZh ? '项已选' : 'selected')}
        </span>
      </div>

      <span className="bulk-dock-sep" aria-hidden="true" />

      <div className="bulk-dock-actions">{children}</div>

      <span className="bulk-dock-sep" aria-hidden="true" />

      <button
        type="button"
        className="bulk-dock-close"
        disabled={isClearDisabled}
        title={`${resolvedClearLabel} (Esc)`}
        aria-label={resolvedClearLabel}
        onClick={onClear}
      >
        <X size={14} aria-hidden="true" />
        <kbd className="bulk-dock-esc" aria-hidden="true">Esc</kbd>
      </button>
    </div>
  );
}
