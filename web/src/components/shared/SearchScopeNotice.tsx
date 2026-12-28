import { AlertTriangle } from 'lucide-react';
import { useAppStore } from '../../store';

export type SearchScopeNoticeProps = {
  /** 地址栏含 has_q=1 但本标签页私密槽缺少对应搜索词 */
  missingSearchKeyword: boolean;
  /** 查询参数被降级或丢失，导致列表筛选范围已放宽 */
  queryScopeDegraded?: boolean;
  /** 用户显式确认在放宽后的范围下恢复批量/范围操作 */
  onConfirmBroadenedScope: () => void;
  className?: string;
};

/**
 * Q7 搜索词隐私缺失 / 查询范围降级警示条：
 * 当通过复制链接、新标签页或换号打开携带 `has_q=1` 的列表页时，提示原搜索关键词未带入且已暂停依赖筛选范围的批量操作，
 * 直到用户重新输入搜索词或显式点击「确认放宽范围」。
 */
export function SearchScopeNotice({
  missingSearchKeyword,
  queryScopeDegraded = false,
  onConfirmBroadenedScope,
  className,
}: SearchScopeNoticeProps) {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  if (!missingSearchKeyword && !queryScopeDegraded) return null;

  const title = missingSearchKeyword
    ? (isZh
        ? '原搜索关键词未随链接带入，范围与批量操作已暂停'
        : 'Original search keyword was not carried in this link — scope actions are paused')
    : (isZh
        ? '部分查询筛选已降级，范围与批量操作已暂停'
        : 'Some query filters were degraded — scope actions are paused');

  const description = missingSearchKeyword
    ? (isZh
        ? '为保护搜索词隐私，链接不包含明文关键词；当前展示的是放宽后的结果范围。请重新输入关键词，或确认以当前范围继续操作。'
        : 'Search terms are omitted from shareable URLs for privacy. Re-enter your search keyword or confirm to act on the broadened scope.')
    : (isZh
        ? '当前列表范围已较原链接放宽，请核对筛选条件后重新操作，或确认放宽范围。'
        : 'The visible list scope is broader than the original link. Review filters or confirm to continue.');

  const confirmLabel = isZh ? '确认放宽范围' : 'Confirm broadened scope';

  return (
    <div
      role="alert"
      data-search-scope-notice="true"
      className={className ? `search-scope-notice ${className}` : 'search-scope-notice'}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.75rem',
        flexWrap: 'wrap',
        padding: '0.625rem 0.875rem',
        marginBottom: '0.75rem',
        borderRadius: 'var(--radius-md, 0.5rem)',
        border: '1px solid color-mix(in srgb, var(--warning, #d97706) 40%, var(--border))',
        background: 'color-mix(in srgb, var(--warning, #d97706) 9%, var(--panel))',
        color: 'var(--foreground)',
        fontSize: '0.8125rem',
        lineHeight: 1.45,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: '0.5rem',
          minWidth: 0,
          flex: '1 1 18rem',
        }}
      >
        <AlertTriangle
          size={16}
          aria-hidden="true"
          style={{ color: 'var(--warning, #d97706)', flexShrink: 0, marginTop: '0.125rem' }}
        />
        <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
          <strong style={{ fontWeight: 600 }}>{title}</strong>
          <span style={{ color: 'var(--muted)' }}>{description}</span>
        </div>
      </div>
      <button
        type="button"
        className="btn-secondary"
        data-confirm-broadened-scope="true"
        onClick={onConfirmBroadenedScope}
      >
        {confirmLabel}
      </button>
    </div>
  );
}
