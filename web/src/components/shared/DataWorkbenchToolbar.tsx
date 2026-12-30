import { AlertTriangle, Loader2, RefreshCw, RotateCcw, Search, X } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { cn } from '../../lib/utils';
import { IconButton } from './IconButton';
import { SearchScopeNotice, type SearchScopeNoticeProps } from './SearchScopeNotice';
import { useWorkbenchCopy } from './workbenchCopy';
import '../../styles/data-workspace.css';

export type DataWorkbenchSearchConfig = {
  /** 已提交生效的搜索词（与输入框局部草稿严格解耦） */
  value: string;
  /** 仅在非输入法组词态按 Enter 或点击搜索按钮时提交 */
  onSubmit: (nextKeyword: string) => void;
  /** 外部重置递增序号，用于一键清空尚未提交的局部草稿 */
  resetVersion?: number;
  placeholder?: string;
  ariaLabel?: string;
  submitLabel?: string;
  disabled?: boolean;
};

export type DataWorkbenchScopeAction = {
  label: string;
  /** 跨页匹配总数（为 null 或 <= 0 时自动禁用，严禁退化为全量无条件操作） */
  matchingCount: number | null;
  /** 可选自定义计数文案（例如按人数展示「N 人」而非默认「匹配 N 条」） */
  countBadge?: (count: number) => string;
  disabled?: boolean;
  disabledReason?: string;
  loading?: boolean;
  onClick: () => void;
  icon?: ReactNode;
};

export type DataWorkbenchStatItem = {
  key: string;
  label: string;
  /** 统计数值；null/undefined 或整体 statsUnavailable 时显式展示「—」，绝不冒充 0 */
  value: number | string | null | undefined;
  tone?: 'neutral' | 'primary' | 'good' | 'warn' | 'bad';
  unit?: string;
};

export type DataWorkbenchToolbarProps = {
  ariaLabel: string;
  /** 可选 Q7 缺词/范围降级提示条 */
  scopeNotice?: SearchScopeNoticeProps;
  /** Row 1 左起第 1 位：秒级时间范围插槽（仅记录自身有创建时间时传入，无时间如 A13 严禁传入） */
  timeRange?: ReactNode;
  /** Row 1 左起第 2 位：输入法安全手动提交搜索框 */
  search?: DataWorkbenchSearchConfig;
  /** Row 1 左起第 3 位：下拉筛选插槽（状态、类型、其他枚举，即时生效） */
  filters?: ReactNode;
  /** 是否存在任意已生效筛选/搜索/时间条件（控制动态重置按钮） */
  hasActiveFilters?: boolean;
  /** 一键重置回调（同时清空局部草稿与生效条件、私密槽与 has_q=1，回第 1 页并保留页容量） */
  onReset?: () => void;
  resetLabel?: string;
  /** Row 1 右侧：按条件范围动作（显式标出「匹配 N 条」，零匹配/未就绪/失败/暂停自动禁用） */
  scopeAction?: DataWorkbenchScopeAction;
  /** Row 1 右侧：其他业务动作插槽 */
  actions?: ReactNode;
  /** Row 1 最右侧固定位主创建入口（空库/无匹配/正常态位置固定不跳动） */
  primaryAction?: ReactNode;
  /** Row 2 左侧：只读统计胶囊列表 */
  stats?: readonly DataWorkbenchStatItem[];
  /** 统计区域无障碍标签 */
  statsAriaLabel?: string;
  /** 加载失败或统计不可用时置为 true，所有胶囊展示「—」并显式标不可用，绝不冒充 0 */
  statsUnavailable?: boolean;
  statsUnavailableLabel?: string;
  /** Row 2 左侧附加提示（如 InfoTip） */
  statsExtra?: ReactNode;
  /** 列表处于手动/后台刷新中（保留已有行并显示「刷新中」胶囊） */
  refreshing?: boolean;
  /** Row 2 右侧：可选排序控件（窄屏保底排序入口） */
  sortControl?: ReactNode;
  /** Row 2 右侧：视图配置菜单（DataTableViewOptions） */
  viewOptions?: ReactNode;
  /** Row 2 右侧：手动刷新回调 */
  onRefresh?: () => void;
  refreshDisabled?: boolean;
  refreshLabel?: string;
  /** Row 2 右侧扩展维护控件 */
  maintenanceExtra?: ReactNode;
  className?: string;
};

/**
 * T05 通用数据工作台双行工具栏（UX Q7 + T05.1 + T05.2）：
 * - Row 1：左侧 [时间范围?] → [手动提交搜索框?] → [下拉筛选?] → [动态重置] | 右侧 [按条件范围动作?] [业务动作?] [固定位主创建按钮?]
 * - Row 2（仅留白无分割线）：左侧只读统计胶囊（失败/不可用显式标「—」，不冒充 0）+ 刷新中标识 | 右侧 [排序?] [视图] [刷新]
 */
export function DataWorkbenchToolbar({
  ariaLabel,
  scopeNotice,
  timeRange,
  search,
  filters,
  hasActiveFilters = false,
  onReset,
  resetLabel,
  scopeAction,
  actions,
  primaryAction,
  stats,
  statsAriaLabel,
  statsUnavailable = false,
  statsUnavailableLabel,
  statsExtra,
  refreshing = false,
  sortControl,
  viewOptions,
  onRefresh,
  refreshDisabled = false,
  refreshLabel,
  maintenanceExtra,
  className,
}: DataWorkbenchToolbarProps) {
  const copy = useWorkbenchCopy();
  const [searchDraft, setSearchDraft] = useState(search?.value ?? '');
  const isComposingRef = useRef(false);
  // Safari/WebKit 在确认候选词时会先派发 compositionend 再同周期派发 keydown(Enter)，用短时保护窗拦截误提交
  const compositionEndGuardRef = useRef<{ active: boolean; timestamp: number }>({
    active: false,
    timestamp: 0,
  });
  const compositionGuardTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (compositionGuardTimerRef.current !== null) {
        window.clearTimeout(compositionGuardTimerRef.current);
      }
    };
  }, []);

  // 外部生效搜索词变化（前进/后退/重置/缺词恢复）或显式 resetVersion 变化时同步草稿
  useEffect(() => {
    setSearchDraft(search?.value ?? '');
  }, [search?.resetVersion, search?.value]);

  const draftDirty = Boolean(search) && searchDraft.trim() !== (search?.value ?? '').trim();
  const showResetButton = Boolean(onReset) && (hasActiveFilters || Boolean(searchDraft.trim()));

  const submitSearchDraft = () => {
    if (!search || search.disabled) return;
    search.onSubmit(searchDraft);
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    // T05.2 输入法安全：中文/日文等 IME 组词选词按回车（含 Safari compositionend 后同周期 Enter）绝不提交搜索
    const nativeEvent = event.nativeEvent as KeyboardEvent & { keyCode?: number };
    const withinCompositionEndWindow =
      compositionEndGuardRef.current.active &&
      Date.now() - compositionEndGuardRef.current.timestamp <= 50;
    if (
      isComposingRef.current ||
      withinCompositionEndWindow ||
      nativeEvent.isComposing ||
      nativeEvent.keyCode === 229 ||
      event.keyCode === 229
    ) {
      return;
    }
    event.preventDefault();
    submitSearchDraft();
  };

  const handleClearDraft = () => {
    if (!search || search.disabled) return;
    setSearchDraft('');
    if (search.value.trim() !== '') {
      search.onSubmit('');
    }
  };

  const handleResetClick = () => {
    setSearchDraft('');
    onReset?.();
  };

  const scopeActionDisabled =
    !scopeAction ||
    Boolean(scopeAction.disabled) ||
    Boolean(scopeAction.loading) ||
    scopeAction.matchingCount === null ||
    scopeAction.matchingCount <= 0;

  const hasRightActions = Boolean(scopeAction || actions || primaryAction);
  const hasRow2Left = Boolean((stats && stats.length > 0) || statsUnavailable || refreshing || statsExtra);
  const hasRow2Right = Boolean(sortControl || viewOptions || onRefresh || maintenanceExtra);
  const hasRow2 = hasRow2Left || hasRow2Right;

  return (
    <>
      {scopeNotice ? <SearchScopeNotice {...scopeNotice} /> : null}
      <div
        className={cn('console-list-toolbar', 'dwb-toolbar', className)}
        role="toolbar"
        aria-label={ariaLabel}
        data-workbench-toolbar="true"
      >
        {/* Row 1：查询与动作行 */}
        <div className="dwb-toolbar-row" data-toolbar-row="primary">
          <div className="dwb-toolbar-left">
            {timeRange}
            {search ? (
              <div
                className="dwb-search-box"
                data-draft-dirty={draftDirty ? 'true' : undefined}
              >
                <Search size={14} className="dwb-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  className="dwb-search-input"
                  maxLength={200}
                  value={searchDraft}
                  disabled={search.disabled}
                  placeholder={search.placeholder ?? copy.searchPlaceholder}
                  aria-label={search.ariaLabel ?? copy.searchAriaLabel}
                  onCompositionStart={() => {
                    isComposingRef.current = true;
                    compositionEndGuardRef.current = { active: false, timestamp: 0 };
                    if (compositionGuardTimerRef.current !== null) {
                      window.clearTimeout(compositionGuardTimerRef.current);
                      compositionGuardTimerRef.current = null;
                    }
                  }}
                  onCompositionEnd={() => {
                    isComposingRef.current = false;
                    compositionEndGuardRef.current = { active: true, timestamp: Date.now() };
                    if (compositionGuardTimerRef.current !== null) {
                      window.clearTimeout(compositionGuardTimerRef.current);
                    }
                    compositionGuardTimerRef.current = window.setTimeout(() => {
                      compositionEndGuardRef.current.active = false;
                      compositionGuardTimerRef.current = null;
                    }, 50);
                  }}
                  onChange={(event) => setSearchDraft(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                />
                {searchDraft ? (
                  <button
                    type="button"
                    className="dwb-search-clear"
                    disabled={search.disabled}
                    aria-label={copy.searchClear}
                    title={copy.searchClear}
                    onClick={handleClearDraft}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="dwb-search-submit"
                  data-search-submit="true"
                  disabled={search.disabled}
                  onClick={submitSearchDraft}
                >
                  {search.submitLabel ?? copy.searchSubmit}
                </button>
              </div>
            ) : null}
            {filters}
            {showResetButton ? (
              <button
                type="button"
                className="dwb-reset-btn"
                data-workbench-reset="true"
                aria-label={copy.resetAllAriaLabel}
                onClick={handleResetClick}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>{resetLabel ?? copy.resetAll}</span>
              </button>
            ) : null}
          </div>

          {hasRightActions ? (
            <div className="dwb-toolbar-right">
              {scopeAction ? (
                <button
                  type="button"
                  className="dwb-scope-btn"
                  data-scope-action="true"
                  data-matching-count={scopeAction.matchingCount ?? ''}
                  disabled={scopeActionDisabled}
                  title={scopeActionDisabled ? scopeAction.disabledReason : undefined}
                  onClick={scopeAction.onClick}
                >
                  {scopeAction.loading ? (
                    <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                  ) : (
                    scopeAction.icon
                  )}
                  <span>{scopeAction.label}</span>
                  <span className="dwb-scope-count">
                    {scopeAction.matchingCount !== null
                      ? scopeAction.countBadge
                        ? scopeAction.countBadge(scopeAction.matchingCount)
                        : copy.matchingBadge(scopeAction.matchingCount)
                      : copy.statDash}
                  </span>
                </button>
              ) : null}
              {actions}
              {primaryAction}
            </div>
          ) : null}
        </div>

        {/* Row 2：只读统计胶囊与表维护行（无横向分割线） */}
        {hasRow2 ? (
          <div className="dwb-toolbar-secondary" data-toolbar-row="secondary">
            <div className="dwb-toolbar-stats" aria-label={statsAriaLabel}>
              {stats?.map((item) => {
                const isItemUnavailable = statsUnavailable || item.value === null || item.value === undefined;
                const toneClass =
                  item.tone && item.tone !== 'neutral' ? `is-${item.tone}` : '';
                return (
                  <span
                    key={item.key}
                    className={cn(
                      'dwb-stat-pill',
                      toneClass,
                      isItemUnavailable && 'is-unavailable'
                    )}
                    data-stat-key={item.key}
                    data-stat-unavailable={isItemUnavailable ? 'true' : undefined}
                  >
                    <span>{item.label}</span>
                    <strong className="dwb-stat-value">
                      {isItemUnavailable
                        ? copy.statDash
                        : item.unit
                          ? `${item.value} ${item.unit}`
                          : item.value}
                    </strong>
                  </span>
                );
              })}
              {statsUnavailable ? (
                <span className="dwb-stat-unavailable-badge" role="status" data-stats-unavailable="true">
                  <AlertTriangle size={12} aria-hidden="true" />
                  <span>{statsUnavailableLabel ?? copy.statsUnavailable}</span>
                </span>
              ) : null}
              {refreshing ? (
                <span className="dwb-refreshing-pill" role="status" aria-live="polite" data-refreshing-badge="true">
                  <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                  <span>{copy.refreshing}</span>
                </span>
              ) : null}
              {statsExtra}
            </div>

            {hasRow2Right ? (
              <div className="dwb-toolbar-maint">
                {sortControl}
                {viewOptions}
                {onRefresh ? (
                  <IconButton
                    title={refreshLabel ?? copy.refresh}
                    ariaLabel={refreshLabel ?? copy.refresh}
                    onClick={onRefresh}
                    disabled={refreshDisabled || refreshing}
                    className={refreshing ? 'is-pending' : ''}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                  </IconButton>
                ) : null}
                {maintenanceExtra}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
