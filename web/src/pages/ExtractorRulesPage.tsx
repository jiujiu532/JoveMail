import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  Copy,
  FlaskConical,
  PauseCircle,
  Pencil,
  Plus,
  RefreshCw,
  ScanSearch,
  Search,
  Trash2,
  X
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, patchJSON } from '../api';
import {
  BulkActionDock,
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  EmptyState,
  IconButton,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SearchScopeNotice,
  SelectDropdown,
  StatusPill,
  type DataTableColumn,
  type DataTableSortState
} from '../components/shared';
import { Button, Switch } from '../components/ui';
import { useTableSelection } from '../hooks/useTableSelection';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { ExtractorRuleDialog } from '../features/extractor-rules/ExtractorRuleDialog';
import {
  RULES_KEY,
  RULES_PATH,
  type Extraction,
  type ExtractorDialogMode,
  type ExtractorRule,
  type RuleStatusFilter
} from '../features/extractor-rules/types';
import {
  fieldLabels,
  formatResultModeLabel,
  normalizeTargetFields,
  ruleProblem
} from '../features/extractor-rules/utils';
import { copy } from '../lib/clipboard';
import { runDeleteRowsEffect } from '../lib/feedback';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/automation.css';

const RULE_STATUS_OPTIONS: readonly RuleStatusFilter[] = ['all', 'enabled', 'disabled'];
const DEFAULT_RULE_FILTERS: { status: RuleStatusFilter } = { status: 'all' };
const RULE_SORT_KEYS = ['name', 'enabled'] as const;

type DialogState = {
  mode: ExtractorDialogMode;
  rule: ExtractorRule | null;
};

type DeleteTarget = {
  rule: ExtractorRule;
  row: HTMLElement | null;
};

// 只挂载在第一方邮件详情，展示入站时保存的结果，不在本地重新匹配正文。
export function MessageExtractions({ messageId }: { messageId: string }) {
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const text = useText();
  const fields = fieldLabels(isZh);
  const results = useQuery({
    queryKey: ['message-extractions', messageId],
    queryFn: async ({ signal }) => {
      const rows = await api<Extraction[]>(`/api/messages/${encodeURIComponent(messageId)}/extractions`, { signal });
      if (!Array.isArray(rows) || rows.some((row) => row.message_id !== messageId)) throw new Error('Invalid extractions');
      return rows;
    },
    enabled: Boolean(messageId),
    retry: false,
    gcTime: 0
  });
  if (!messageId) return null;
  const title = isZh ? '规则提取结果' : 'Rule extractions';
  return (
    <section className="grid min-w-0 gap-1 text-sm" aria-label={title}>
      <strong>{title}</strong>
      {results.isError ? (
        <div role="alert">
          {isZh ? '无法读取提取结果' : 'Could not load extractions'}
          <Button size="sm" variant="ghost" onClick={() => void results.refetch()} disabled={results.isFetching}>
            {text.common.retry}
          </Button>
        </div>
      ) : results.isPending ? (
        <span role="status">{text.common.loading}</span>
      ) : results.data.length === 0 ? (
        <span className="automation-muted-cell">
          {isZh ? '此邮件没有已保存的提取结果' : 'No saved extractions for this message'}
        </span>
      ) : (
        <dl className="max-h-40 overflow-auto">
          {results.data.map((row) => (
            <div key={row.id} className="flex min-w-0 flex-wrap gap-2 py-1">
              <dt className="break-all">
                {row.rule_name} · {fields[row.source_field] ?? row.source_field}
              </dt>
              <dd className="min-w-0 whitespace-pre-wrap break-all">
                {row.value || (isZh ? '空字符串' : 'Empty string')}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

export function ExtractorRulesPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const queryClient = useQueryClient();

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    search,
    setSearch,
    filters,
    setFilter,
    sort,
    direction,
    setSort,
    resetAll,
    clampPage,
    missingSearchKeyword,
    queryScopeDegraded,
    scopeActionsPaused,
    confirmBroadenedScope
  } = useTableUrlState<{ status: RuleStatusFilter }>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_RULE_FILTERS,
    filterOptions: { status: RULE_STATUS_OPTIONS },
    sortParam: 'sort',
    directionParam: 'direction',
    sortOptions: RULE_SORT_KEYS
  });

  const statusFilter = filters.status;
  const [searchDraft, setSearchDraft] = useState(search);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [dialogState, setDialogState] = useState<DialogState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [singleDeleteAnimating, setSingleDeleteAnimating] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const tableBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSearchDraft(search);
  }, [search]);

  const sortState = useMemo<DataTableSortState | null>(
    () => (sort ? { key: sort, direction } : null),
    [direction, sort]
  );

  const fields = useMemo(() => fieldLabels(isZh), [isZh]);

  const rules = useQuery({
    queryKey: RULES_KEY,
    queryFn: ({ signal }) => api<ExtractorRule[]>(RULES_PATH, { signal })
  });

  const list = useMemo(() => (Array.isArray(rules.data) ? rules.data : []), [rules.data]);

  const summary = useMemo(() => {
    let enabled = 0;
    for (const rule of list) {
      if (rule.enabled) enabled += 1;
    }
    return {
      all: list.length,
      enabled,
      disabled: list.length - enabled
    };
  }, [list]);

  const normalizedSearch = search.trim().toLowerCase();
  const filteredList = useMemo(
    () =>
      list.filter((rule) => {
        if (statusFilter === 'enabled' && !rule.enabled) return false;
        if (statusFilter === 'disabled' && rule.enabled) return false;
        if (!normalizedSearch) return true;
        const haystack = [
          rule.name,
          rule.pattern,
          rule.sender_contains || '',
          rule.subject_contains || ''
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(normalizedSearch);
      }),
    [list, normalizedSearch, statusFilter]
  );

  const sortedList = useMemo(() => sortExtractorRules(filteredList, sortState), [filteredList, sortState]);

  const totalPages = Math.max(1, Math.ceil(sortedList.length / pageSize));
  const safePage = Math.min(page, totalPages);

  useEffect(() => {
    if (rules.isSuccess) {
      clampPage(totalPages);
    }
  }, [clampPage, rules.isSuccess, totalPages]);

  const pagedList = useMemo(
    () => sortedList.slice((safePage - 1) * pageSize, safePage * pageSize),
    [sortedList, safePage, pageSize]
  );

  const pagedOwnedIds = useMemo(
    () => pagedList.filter((rule) => Boolean(rule.owner_id)).map((rule) => rule.id),
    [pagedList]
  );

  const selectionScopeKey = `${safePage}|${pageSize}|${search}|${statusFilter}|${sort}|${direction}`;
  const selection = useTableSelection<number>({
    pageItemIds: pagedOwnedIds,
    matchingCount: rules.isSuccess ? sortedList.length : null,
    scopeKey: selectionScopeKey,
    loading: rules.isLoading,
    error: rules.isError,
    scopeActionsPaused,
    onMembersInvalidated: () => {
      toast.info(
        isZh
          ? '当前页提取规则列表已变更，已清空原勾选，请重新确认。'
          : 'Current page extractor rules changed; selection was cleared.'
      );
    }
  });
  const selectedIds = selection.selectedIds;

  const hasActiveFilter =
    Boolean(searchDraft.trim()) ||
    Boolean(normalizedSearch) ||
    statusFilter !== 'all' ||
    missingSearchKeyword ||
    queryScopeDegraded;
  const isFilteredEmpty = hasActiveFilter && list.length > 0;

  const submitSearch = useCallback((value: string) => {
    const trimmed = value.trim();
    setSearchDraft(trimmed);
    selection.clearSelection();
    setSearch(trimmed);
  }, [selection, setSearch]);

  const resetFilters = useCallback(() => {
    setSearchDraft('');
    selection.clearSelection();
    resetAll({ keepPageSize: true });
  }, [resetAll, selection]);

  const refreshRules = useCallback(async () => {
    await queryClient.cancelQueries({ queryKey: RULES_KEY });
    await queryClient.invalidateQueries({ queryKey: RULES_KEY });
  }, [queryClient]);

  const toggleRule = useMutation({
    mutationFn: (rule: ExtractorRule) => patchJSON(`${RULES_PATH}/${rule.id}`, { enabled: !rule.enabled }),
    onError: (err: Error) =>
      toast.error(
        ruleProblem(err.message, isZh) ||
          (isZh ? '保存结果未确认，请刷新列表核对。' : 'Save not confirmed. Refresh the list to check.')
      ),
    onSettled: () => void refreshRules()
  });

  const deleteRule = useMutation({
    mutationFn: (id: number) => api(`${RULES_PATH}/${id}`, { method: 'DELETE' }),
    onError: (err: Error) =>
      toast.error(
        ruleProblem(err.message, isZh) ||
          (isZh ? '删除未确认，请刷新核对。' : 'Deletion not confirmed. Refresh to check.')
      )
  });

  const handleConfirmDelete = async () => {
    const target = deleteTarget;
    if (!target || busy) return;
    try {
      await deleteRule.mutateAsync(target.rule.id);
    } catch {
      // 删除请求失败时不隐藏也不消散行，由 onError 提示用户。
      return;
    }
    setDeleteTarget(null);
    if (dialogState?.rule?.id === target.rule.id) setDialogState(null);
    selection.clearSelection();
    setSingleDeleteAnimating(true);
    try {
      await runDeleteRowsEffect([target.rule.id], {
        singleTarget: target.row,
        scope: tableBoxRef.current
      });
      await refreshRules();
      toast.success(text.extractorRules.deleted);
    } finally {
      setSingleDeleteAnimating(false);
    }
  };

  const bulkToggle = useMutation({
    mutationFn: async ({ targets, enabled }: { targets: ExtractorRule[]; enabled: boolean }) => {
      let succeeded = 0;
      let failed = 0;
      for (const rule of targets) {
        try {
          await patchJSON(`${RULES_PATH}/${rule.id}`, { enabled });
          succeeded += 1;
        } catch {
          failed += 1;
        }
      }
      return { enabled, succeeded, failed };
    },
    onSuccess: async ({ enabled, succeeded, failed }) => {
      selection.clearSelection();
      await refreshRules();
      if (failed === 0 && succeeded > 0) {
        toast.success(
          isZh
            ? `已${enabled ? '启用' : '停用'} ${succeeded} 条规则`
            : `${enabled ? 'Enabled' : 'Disabled'} ${succeeded} rule(s)`
        );
      } else if (failed > 0 && succeeded > 0) {
        toast.warning(
          isZh
            ? `已${enabled ? '启用' : '停用'} ${succeeded} 条，${failed} 条失败`
            : `${enabled ? 'Enabled' : 'Disabled'} ${succeeded}, ${failed} failed`
        );
      } else if (failed > 0) {
        toast.error(
          isZh ? '批量状态变更未确认，请刷新核对。' : 'Bulk state change not confirmed. Refresh to check.'
        );
      }
    },
    onError: () => {
      void refreshRules();
      toast.error(
        isZh ? '批量状态变更未确认，请刷新核对。' : 'Bulk state change not confirmed. Refresh to check.'
      );
    }
  });

  const bulkDelete = useMutation({
    mutationFn: async (targets: ExtractorRule[]) => {
      const deletedIds: number[] = [];
      let failed = 0;
      for (const rule of targets) {
        try {
          await api(`${RULES_PATH}/${rule.id}`, { method: 'DELETE' });
          deletedIds.push(rule.id);
        } catch {
          failed += 1;
        }
      }
      return { deletedIds, failed };
    },
    onSuccess: async ({ deletedIds, failed }) => {
      const deleted = deletedIds.length;
      setBulkDeleteOpen(false);
      selection.clearSelection();
      if (deleted > 0) {
        if (dialogState?.rule && deletedIds.includes(dialogState.rule.id)) {
          setDialogState(null);
        }
        await runDeleteRowsEffect(deletedIds, { scope: tableBoxRef.current });
      }
      await refreshRules();
      if (failed === 0 && deleted > 0) {
        toast.success(isZh ? `已删除 ${deleted} 条规则` : `Deleted ${deleted} rule(s)`);
      } else if (failed > 0 && deleted > 0) {
        toast.warning(
          isZh ? `已删除 ${deleted} 条，${failed} 条失败` : `Deleted ${deleted}, ${failed} failed`
        );
      } else if (failed > 0) {
        toast.error(isZh ? '批量删除未确认，请刷新核对。' : 'Bulk deletion not confirmed. Refresh to check.');
      }
    },
    onError: () => {
      void refreshRules();
      toast.error(isZh ? '批量删除未确认，请刷新核对。' : 'Bulk deletion not confirmed. Refresh to check.');
    }
  });

  const bulkBusy = bulkToggle.isPending || bulkDelete.isPending;
  const busy = toggleRule.isPending || deleteRule.isPending || singleDeleteAnimating || bulkBusy;

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allPageOwnedSelected = selection.allPageSelected;
  const somePageOwnedSelected = selection.somePageSelected;

  const selectedOwnedRules = useMemo(
    () => pagedList.filter((rule) => Boolean(rule.owner_id) && selectedIdSet.has(rule.id)),
    [pagedList, selectedIdSet]
  );
  const disabledSelectedRules = useMemo(
    () => selectedOwnedRules.filter((rule) => !rule.enabled),
    [selectedOwnedRules]
  );
  const enabledSelectedRules = useMemo(
    () => selectedOwnedRules.filter((rule) => rule.enabled),
    [selectedOwnedRules]
  );

  const toggleSelectRow = useCallback((id: number) => {
    if (scopeActionsPaused) return;
    selection.toggleRow(id);
  }, [scopeActionsPaused, selection]);

  const toggleSelectAllPage = useCallback(() => {
    if (scopeActionsPaused) return;
    selection.toggleAllOnPage();
  }, [scopeActionsPaused, selection]);

  const statusOptions = useMemo(
    () => [
      { value: 'all', label: isZh ? `全部状态 (${summary.all})` : `All (${summary.all})` },
      { value: 'enabled', label: isZh ? `启用 (${summary.enabled})` : `Enabled (${summary.enabled})` },
      { value: 'disabled', label: isZh ? `停用 (${summary.disabled})` : `Disabled (${summary.disabled})` }
    ],
    [isZh, summary.all, summary.disabled, summary.enabled]
  );

  const pageSelectionLabel = isZh ? '全选当前页个人规则' : 'Select owned rules on page';

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'select',
        align: 'center',
        width: '2.75rem',
        hideable: false,
        mobileBadge: true,
        header: (
          <label className="table-select">
            <input
              type="checkbox"
              checked={allPageOwnedSelected}
              disabled={pagedOwnedIds.length === 0 || bulkBusy || scopeActionsPaused}
              ref={(node) => {
                if (node) node.indeterminate = somePageOwnedSelected;
              }}
              onChange={toggleSelectAllPage}
              aria-label={pageSelectionLabel}
            />
            <span className="sr-only">{pageSelectionLabel}</span>
          </label>
        )
      },
      {
        key: 'name',
        header: text.extractorRules.name,
        minWidth: '10.5rem',
        sortable: true,
        sortLabel: String(text.extractorRules.name),
        mobileTitle: true
      },
      {
        key: 'pattern',
        header: text.extractorRules.pattern,
        minWidth: '13rem',
        mobileSubtitle: true
      },
      {
        key: 'scope',
        header: isZh ? '提取方式与字段' : 'Mode & fields',
        minWidth: '11.5rem',
        mobilePriority: 1
      },
      {
        key: 'enabled',
        header: text.extractorRules.colStatus,
        align: 'center',
        width: '5.5rem',
        sortable: true,
        sortLabel: String(text.extractorRules.colStatus),
        mobileBadge: true
      },
      {
        key: 'actions',
        role: 'actions',
        header: isZh ? '操作' : 'Actions',
        align: 'right',
        width: '7.5rem',
        hideable: false
      }
    ],
    [
      allPageOwnedSelected,
      bulkBusy,
      isZh,
      pageSelectionLabel,
      pagedOwnedIds.length,
      scopeActionsPaused,
      somePageOwnedSelected,
      text.extractorRules.colStatus,
      text.extractorRules.name,
      text.extractorRules.pattern,
      toggleSelectAllPage
    ]
  );

  // 编辑弹窗实时读取最新规则对象，确保启停状态变更后试匹配与列表保持一致。
  const activeDialogRule = dialogState?.rule
    ? (list.find((item) => item.id === dialogState.rule!.id) ?? dialogState.rule)
    : null;

  return (
    <div className="console-list-page extractor-rules-list-page">
      <section className="console-list-shell">
        <header className="console-list-head">
          <div className="console-list-title">
            <h1 className="title-with-help">
              <span>{text.extractorRules.title}</span>
              <InfoTip
                wide
                text={
                  isZh
                    ? '提取规则会在域名邮箱（本地 SMTP）收到新邮件入库时自动执行，命中结果会保存在邮件详情和 API 响应中，方便脚本与自动化流程直接读取。'
                    : 'Extractor rules run automatically when new domain (local SMTP) mail is stored. Extracted values appear in message details and API responses.'
                }
              />
            </h1>
          </div>
        </header>

        <div className="console-list-body">
          {rules.isError ? (
            <div className="console-list-table-box">
              <EmptyState
                variant="table"
                tone="error"
                label={isZh ? '读取规则失败，请刷新重试。' : 'Could not load rules. Refresh to retry.'}
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void rules.refetch()}
                    loading={rules.isFetching}
                  >
                    {text.common.retry}
                  </Button>
                }
              />
            </div>
          ) : (
            <>
              <SearchScopeNotice
                missingSearchKeyword={missingSearchKeyword}
                queryScopeDegraded={queryScopeDegraded}
                onConfirmBroadenedScope={confirmBroadenedScope}
              />
              <div
                className="console-list-toolbar is-quadrant"
                role="toolbar"
                aria-label={isZh ? '提取规则筛选与操作工具栏' : 'Extractor rules toolbar'}
              >
                {/* Row 1：左搜索 + 状态筛选 + 动态重置 | 右新增规则 */}
                <div className="console-list-toolbar-row">
                  <div className="console-list-toolbar-left">
                    <form
                      className="table-toolbar-search console-list-toolbar-search"
                      onSubmit={(event) => {
                        event.preventDefault();
                        submitSearch(searchDraft);
                      }}
                    >
                      <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                      <input
                        type="search"
                        value={searchDraft}
                        onChange={(event) => setSearchDraft(event.target.value)}
                        placeholder={
                          isZh
                            ? '搜索规则名称、正则、发件人或主题…'
                            : 'Search name, pattern, sender, or subject…'
                        }
                        aria-label={
                          isZh
                            ? '搜索规则名称、正则、发件人或主题'
                            : 'Search rule name, pattern, sender, or subject'
                        }
                      />
                      {searchDraft || search ? (
                        <button
                          type="button"
                          className="table-toolbar-search-clear"
                          onClick={() => submitSearch('')}
                          aria-label={text.common.clear}
                          title={text.common.clear}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      ) : null}
                    </form>
                    <SelectDropdown
                      size="sm"
                      className={`console-toolbar-select${statusFilter !== 'all' ? ' is-active' : ''}`}
                      value={statusFilter}
                      options={statusOptions}
                      onChange={(next) => {
                        setFilter('status', next as RuleStatusFilter);
                        selection.clearSelection();
                      }}
                      ariaLabel={isZh ? '按状态筛选提取规则' : 'Filter extractor rules by status'}
                    />
                    {hasActiveFilter ? (
                      <button
                        type="button"
                        className="console-toolbar-reset"
                        onClick={resetFilters}
                      >
                        {text.common.reset}
                      </button>
                    ) : null}
                  </div>

                  <div className="console-list-toolbar-right">
                    <div className="external-toolbar-ops">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        leadingIcon={<Plus size={15} />}
                        data-onboarding-target="extractor-create"
                        onClick={() => setDialogState({ mode: 'create', rule: null })}
                      >
                        {text.extractorRules.add}
                      </Button>
                    </div>
                  </div>
                </div>

                {/* Row 2：左只读竖条统计胶囊 + 匹配提示 | 右视图列显隐 + 刷新 */}
                <div className="external-toolbar-row-secondary">
                  <div
                    className="external-stat-pills"
                    aria-label={isZh ? '提取规则指标概览' : 'Extractor rules summary'}
                  >
                    <span className="external-stat-pill">
                      <span className="external-stat-bar is-neutral" aria-hidden="true" />
                      <span>{isZh ? '全部' : 'Total'}</span>
                      <strong className="external-stat-value">{summary.all}</strong>
                    </span>
                    <span className="external-stat-pill">
                      <span className="external-stat-bar is-good" aria-hidden="true" />
                      <span>{isZh ? '启用' : 'Enabled'}</span>
                      <strong className="external-stat-value">{summary.enabled}</strong>
                    </span>
                    <span className="external-stat-pill">
                      <span className="external-stat-bar is-warn" aria-hidden="true" />
                      <span>{isZh ? '停用' : 'Disabled'}</span>
                      <strong className="external-stat-value">{summary.disabled}</strong>
                    </span>
                    {hasActiveFilter ? (
                      <span className="external-toolbar-match-meta">
                        {isZh
                          ? `已匹配 ${filteredList.length} / ${list.length}`
                          : `Matched ${filteredList.length} / ${list.length}`}
                      </span>
                    ) : null}
                  </div>

                  <div className="external-toolbar-maint">
                    <DataTableViewOptions
                      size="sm"
                      columns={columns}
                      hiddenColumnKeys={hiddenColumnKeys}
                      onHiddenColumnKeysChange={setHiddenColumnKeys}
                      label={text.common.view}
                      menuLabel={text.common.toggleColumns}
                      resetLabel={text.common.reset}
                      emptyLabel={text.common.noToggleColumns}
                    />
                    <IconButton
                      title={text.common.refresh}
                      ariaLabel={text.common.refresh}
                      onClick={() => void rules.refetch()}
                      disabled={rules.isFetching}
                      className={rules.isFetching ? 'is-pending' : ''}
                    >
                      <RefreshCw size={14} />
                    </IconButton>
                  </div>
                </div>
              </div>

              <div className="console-list-table-box" ref={tableBoxRef}>
                <DataTable
                  ariaLabel={text.extractorRules.title}
                  columns={columns}
                  hiddenColumnKeys={hiddenColumnKeys}
                  onHiddenColumnKeysChange={setHiddenColumnKeys}
                  sortState={sortState}
                  onSortChange={(nextSort) => {
                    selection.clearSelection();
                    if (nextSort) {
                      setSort(nextSort.key, nextSort.direction);
                    } else {
                      setSort('', undefined);
                    }
                  }}
                  hiddenLabel={text.common.noColumnsSelected}
                  showAllColumnsLabel={text.common.showAllColumns}
                  emptyLabel={
                    isFilteredEmpty
                      ? (isZh ? '没有匹配的提取规则' : 'No matching extractor rules')
                      : text.extractorRules.empty
                  }
                  emptyDescription={
                    isFilteredEmpty
                      ? (isZh ? '尝试调整搜索关键词或状态筛选条件。' : 'Try adjusting the search term or status filter.')
                      : (isZh
                        ? '规则在域名邮箱（本地 SMTP）收到新邮件入库时自动执行。'
                        : 'Rules run automatically when new domain (local SMTP) mail is stored.')
                  }
                  emptyIcon={
                    isFilteredEmpty ? (
                      <Search size={18} strokeWidth={1.65} />
                    ) : (
                      <ScanSearch size={18} strokeWidth={1.65} />
                    )
                  }
                  emptyTone={isFilteredEmpty ? 'neutral' : 'accent'}
                  emptyAction={
                    isFilteredEmpty ? (
                      <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
                        {text.common.reset}
                      </Button>
                    ) : undefined
                  }
                  loading={rules.isLoading}
                  loadingLabel={text.common.loading}
                  rows={pagedList.map((rule) => {
                    const isOwned = Boolean(rule.owner_id);
                    const cleanedFields = normalizeTargetFields(rule.target_fields);
                    const fieldsSummary = cleanedFields.map((field) => fields[field]).join(' · ');
                    const modeSummary = formatResultModeLabel(
                      rule.result_mode,
                      rule.capture_group_index,
                      isZh
                    );
                    const trimmedFlags = rule.flags?.trim() || '';
                    return {
                      key: rule.id,
                      selected: isOwned && selectedIdSet.has(rule.id),
                      cells: [
                        <label
                          className="table-select"
                          title={!isOwned ? (isZh ? '全站只读规则不可批量操作' : 'Site rule is read-only') : undefined}
                        >
                          <input
                            type="checkbox"
                            checked={isOwned && selectedIdSet.has(rule.id)}
                            disabled={!isOwned || bulkBusy || scopeActionsPaused}
                            onChange={() => toggleSelectRow(rule.id)}
                            aria-label={`${isZh ? '选择规则' : 'Select rule'} ${rule.name}`}
                          />
                        </label>,
                        <div className="extractor-name-cell">
                          <div className="extractor-name-line">
                            <span className="automation-primary-cell" title={rule.name}>
                              {rule.name}
                            </span>
                            {!isOwned ? (
                              <span className="extractor-scope-chip">
                                {isZh ? '全站只读' : 'Site rule'}
                              </span>
                            ) : null}
                          </div>
                          {rule.sender_contains || rule.subject_contains ? (
                            <div className="extractor-rule-filters">
                              {rule.sender_contains ? (
                                <span className="extractor-scope-chip is-muted" title={rule.sender_contains}>
                                  {isZh
                                    ? `发件人: ${rule.sender_contains}`
                                    : `From: ${rule.sender_contains}`}
                                </span>
                              ) : null}
                              {rule.subject_contains ? (
                                <span className="extractor-scope-chip is-muted" title={rule.subject_contains}>
                                  {isZh
                                    ? `主题: ${rule.subject_contains}`
                                    : `Subject: ${rule.subject_contains}`}
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                        </div>,
                        <div className="extractor-pattern-cell">
                          <code className="automation-code extractor-rule-pattern" title={rule.pattern}>
                            {rule.pattern}
                          </code>
                          {trimmedFlags ? (
                            <span
                              className="extractor-flag-pill"
                              title={isZh ? `修饰符: ${trimmedFlags}` : `Flags: ${trimmedFlags}`}
                            >
                              {trimmedFlags}
                            </span>
                          ) : null}
                          <IconButton
                            title={isZh ? '复制正则' : 'Copy pattern'}
                            ariaLabel={`${isZh ? '复制正则' : 'Copy pattern'} ${rule.name}`}
                            onClick={(event) => void copy(rule.pattern, { event })}
                          >
                            <Copy size={13} aria-hidden="true" />
                          </IconButton>
                        </div>,
                        <div className="extractor-scope-cell">
                          <span className="extractor-scope-mode">{modeSummary}</span>
                          <span className="extractor-scope-fields">{fieldsSummary}</span>
                        </div>,
                        isOwned ? (
                          <Switch
                            size="sm"
                            aria-label={`${rule.enabled ? (isZh ? '停用' : 'Disable') : (isZh ? '启用' : 'Enable')} ${rule.name}`}
                            checked={rule.enabled}
                            disabled={busy}
                            pending={toggleRule.isPending && toggleRule.variables?.id === rule.id}
                            onCheckedChange={() => toggleRule.mutate(rule)}
                          />
                        ) : (
                          <StatusPill ok={rule.enabled}>
                            {rule.enabled ? text.extractorRules.enabled : text.extractorRules.disabled}
                          </StatusPill>
                        ),
                        <div className="table-actions">
                          {isOwned ? (
                            <>
                              <IconButton
                                title={isZh ? '编辑规则' : 'Edit rule'}
                                ariaLabel={`${isZh ? '编辑规则' : 'Edit rule'} ${rule.name}`}
                                disabled={busy}
                                onClick={() => setDialogState({ mode: 'edit', rule })}
                              >
                                <Pencil size={14} />
                              </IconButton>
                              <IconButton
                                title={text.common.delete}
                                ariaLabel={`${text.common.delete} ${rule.name}`}
                                disabled={busy}
                                onClick={(event) => {
                                  const row = (event.currentTarget as HTMLElement).closest(
                                    'tr, .data-table-mobile-card'
                                  ) as HTMLElement | null;
                                  setDeleteTarget({ rule, row });
                                }}
                              >
                                <Trash2 size={14} />
                              </IconButton>
                            </>
                          ) : (
                            <IconButton
                              title={isZh ? '试测' : 'Test rule'}
                              ariaLabel={`${isZh ? '试测' : 'Test rule'} ${rule.name}`}
                              disabled={busy}
                              onClick={() => setDialogState({ mode: 'sandbox', rule })}
                            >
                              <FlaskConical size={14} />
                            </IconButton>
                          )}
                        </div>
                      ]
                    };
                  })}
                />
              </div>
            </>
          )}
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={safePage}
            totalPages={totalPages}
            totalItems={sortedList.length}
            disabled={rules.isError}
            onPageChange={(nextPage) => {
              setPage(nextPage);
              selection.clearSelection();
            }}
            rowsPerPage={pageSize}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={(nextSize) => {
              setPageSize(nextSize);
              selection.clearSelection();
            }}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </section>

      <BulkActionDock
        count={selectedOwnedRules.length}
        onClear={selection.clearSelection}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={bulkBusy || scopeActionsPaused}
        clearDisabled={bulkBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={bulkBusy || scopeActionsPaused || disabledSelectedRules.length === 0}
          onClick={() => {
            if (scopeActionsPaused || bulkBusy || disabledSelectedRules.length === 0) return;
            bulkToggle.mutate({ targets: disabledSelectedRules, enabled: true });
          }}
        >
          <CheckCircle2 size={13} aria-hidden="true" />
          <span>{isZh ? '启用' : 'Enable'}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={bulkBusy || scopeActionsPaused || enabledSelectedRules.length === 0}
          onClick={() => {
            if (scopeActionsPaused || bulkBusy || enabledSelectedRules.length === 0) return;
            bulkToggle.mutate({ targets: enabledSelectedRules, enabled: false });
          }}
        >
          <PauseCircle size={13} aria-hidden="true" />
          <span>{isZh ? '停用' : 'Disable'}</span>
        </button>
        <span className="bulk-dock-sep" aria-hidden="true" />
        <button
          type="button"
          className="bulk-dock-btn is-danger"
          disabled={bulkBusy || scopeActionsPaused}
          onClick={() => {
            if (scopeActionsPaused || bulkBusy) return;
            setBulkDeleteOpen(true);
          }}
        >
          <Trash2 size={13} aria-hidden="true" />
          <span>{`${text.common.delete} (${selectedOwnedRules.length})`}</span>
        </button>
      </BulkActionDock>

      {dialogState ? (
        <ExtractorRuleDialog
          key={`${dialogState.mode}-${dialogState.rule?.id ?? 'new'}`}
          mode={dialogState.mode}
          rule={activeDialogRule}
          onClose={() => setDialogState(null)}
          onSaved={refreshRules}
        />
      ) : null}

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title={isZh ? '删除提取规则' : 'Delete extractor rule'}
        description={
          isZh
            ? `删除「${deleteTarget?.rule.name ?? ''}」后，新邮件将不再执行这条规则。`
            : `New messages will no longer use “${deleteTarget?.rule.name ?? ''}”.`
        }
        danger
        confirmLoading={deleteRule.isPending}
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />

      <ConfirmModal
        open={bulkDeleteOpen}
        title={
          isZh
            ? `删除 ${selectedOwnedRules.length} 条提取规则`
            : `Delete ${selectedOwnedRules.length} extractor rule(s)`
        }
        description={
          isZh
            ? '删除后，新入库的邮件将不再执行这些规则。已保存的历史提取结果不受影响。'
            : 'New messages will no longer run these rules. Previously saved extractions remain intact.'
        }
        danger
        confirmDisabled={selectedOwnedRules.length === 0 || scopeActionsPaused}
        confirmLoading={bulkDelete.isPending}
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        onCancel={() => setBulkDeleteOpen(false)}
        onConfirm={() => {
          if (selectedOwnedRules.length > 0 && !bulkBusy && !scopeActionsPaused) {
            bulkDelete.mutate(selectedOwnedRules);
          }
        }}
      />
    </div>
  );
}

function sortExtractorRules(rules: ExtractorRule[], sortState: DataTableSortState | null) {
  if (!sortState) return rules;
  const direction = sortState.direction === 'asc' ? 1 : -1;
  return [...rules].sort((a, b) => {
    switch (sortState.key) {
      case 'name':
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * direction;
      case 'enabled':
        return (Number(a.enabled) - Number(b.enabled)) * direction;
      default:
        return 0;
    }
  });
}
