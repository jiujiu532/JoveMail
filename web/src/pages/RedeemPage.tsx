import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, ClipboardPaste, Gift, RefreshCw, Search, Sparkles, Wallet, X } from 'lucide-react';
import { toast } from 'sonner';
import { api, type CDKRedemptionPage, type CDKRedemptionSummaryDTO } from '../api';
import { DataTable, IconButton, InfoTip, PaginationControls, SelectDropdown, type SelectDropdownOption } from '../components/shared';
import { Button, Input, PageHeader, Panel } from '../components/ui';
import { relativeTime } from '../lib/display';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { redeemCDK } from '../features/cdk/api';
import type { CDKRedemptionDTO } from '../features/cdk/types';
import '../styles/automation.css';

const PAGE_SIZE = 20;

type RedemptionTypeFilter = 'all' | 'balance' | 'plan';

function buildCDKRedemptionsQuery(page: number, perPage: number, q: string, type: RedemptionTypeFilter) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage)
  });
  const trimmed = q.trim();
  if (trimmed) params.set('q', trimmed);
  if (type !== 'all') params.set('type', type);
  return params.toString();
}

export function redeemErrorMessage(message: string, text: ReturnType<typeof useText>) {
  if (message === 'invalid code') return text.redeem.invalid;
  if (message === 'code is required') return text.redeem.required;
  if (message === 'already redeemed') return text.redeem.already;
  if (message === 'code fully redeemed') return text.redeem.full;
  return message;
}

export function RedeemPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const setPageNav = useAppStore((state) => state.setPage);
  const isEn = language === 'en-US';
  const queryClient = useQueryClient();
  const [code, setCode] = useState('');
  const [page, setPage] = useState(1);
  const [searchPrefix, setSearchPrefix] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<RedemptionTypeFilter>('all');
  const [recent, setRecent] = useState<CDKRedemptionDTO | null>(null);

  // 搜索输入 250ms 防抖，清空时立即生效，避免逐字触发服务端查询
  useEffect(() => {
    const trimmed = searchPrefix.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 250);
    return () => window.clearTimeout(timer);
  }, [searchPrefix]);

  const history = useQuery({
    queryKey: [...queryKeys.cdk.redemptions(page, PAGE_SIZE), debouncedSearch, typeFilter],
    queryFn: ({ signal }) =>
      api<CDKRedemptionPage>(
        `/api/cdk/redemptions?${buildCDKRedemptionsQuery(page, PAGE_SIZE, debouncedSearch, typeFilter)}`,
        { signal }
      ),
    // 筛选、搜索或翻页切换 queryKey 时保留上一页数据，避免表格骨架屏、统计胶囊与分页栏闪烁跳动
    placeholderData: keepPreviousData
  });

  const redeem = useMutation({
    mutationFn: () => redeemCDK(code.trim()),
    onSuccess: (result) => {
      toast.success(text.redeem.success);
      setCode('');
      setRecent(result);
      setPage(1);
      queryClient.invalidateQueries({ queryKey: queryKeys.cdk.redemptionsRoot });
      queryClient.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot });
      queryClient.invalidateQueries({ queryKey: queryKeys.billing.timelineRoot });
      queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
      queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
    onError: (error: Error) => toast.error(redeemErrorMessage(error.message, text))
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!code.trim() || redeem.isPending) return;
    redeem.mutate();
  };

  const pasteFromClipboard = async () => {
    try {
      const clip = await navigator.clipboard.readText();
      const trimmed = clip.trim();
      if (!trimmed) {
        toast.info(isEn ? 'Clipboard is empty.' : '剪贴板为空');
        return;
      }
      setCode(trimmed);
    } catch {
      toast.error(isEn ? 'Unable to read clipboard. Paste manually with Ctrl+V.' : '无法读取剪贴板，请直接按 Ctrl+V 粘贴');
    }
  };

  // 仅向活跃 UI 暴露余额与套餐；历史库中的旧类型（如 addon）优雅回退为中性文案
  const typeLabel = (type: string) => {
    if (type === 'balance') return text.redeem.typeBalance;
    if (type === 'plan') return text.redeem.typePlan;
    return text.redeem.typeLegacy;
  };

  const typeBadgeClass = (type: string) => {
    if (type === 'balance') return 'status-pill status-ok';
    if (type === 'plan') return 'status-pill status-warn';
    return 'status-pill';
  };

  const typeFilterOptions: SelectDropdownOption[] = [
    { value: 'all', label: isEn ? 'All types' : '全部类型' },
    { value: 'balance', label: text.redeem.typeBalance },
    { value: 'plan', label: text.redeem.typePlan }
  ];

  const historyItems = useMemo(() => history.data?.items || [], [history.data?.items]);
  const matchedTotal = history.data?.total ?? historyItems.length;

  // 统计胶囊优先使用服务端全量 summary，旧响应缺 summary 时安全回退到当前列表计算
  const summary = useMemo<CDKRedemptionSummaryDTO>(() => {
    if (history.data?.summary) {
      return history.data.summary;
    }
    let balanceCount = 0;
    let planCount = 0;
    for (const row of historyItems) {
      if (row.code_type === 'balance') balanceCount += 1;
      else if (row.code_type === 'plan') planCount += 1;
    }
    return {
      total: history.data?.total ?? historyItems.length,
      balance_count: balanceCount,
      plan_count: planCount
    };
  }, [history.data?.summary, history.data?.total, historyItems]);

  const hasActiveFilter = typeFilter !== 'all' || Boolean(searchPrefix.trim());
  const hasAppliedFilter = typeFilter !== 'all' || Boolean(debouncedSearch);

  const handleSearchChange = (value: string) => {
    setSearchPrefix(value);
    if (!value.trim()) setDebouncedSearch('');
    setPage(1);
  };

  const handleTypeFilterChange = (nextType: string) => {
    setTypeFilter(nextType as RedemptionTypeFilter);
    setPage(1);
  };

  const resetFilter = () => {
    setSearchPrefix('');
    setDebouncedSearch('');
    setTypeFilter('all');
    setPage(1);
  };

  const infoTipText = [text.redeem.pasteHint, text.redeem.quotaHint].filter(Boolean).join('\n');

  return (
    <div className="automation-page redeem-page">
      <PageHeader title={text.navLabels.redeem} />
      {/* 紧凑单卡 CDK 兑换台：顶栏标题 + 支持权益徽标 + 单行输入操作栏 */}
      <Panel className="automation-panel redeem-unified-panel">
        <div className="redeem-unified-main">
          <div className="redeem-unified-head">
            <div className="redeem-console-head">
              <span className="redeem-console-icon" aria-hidden="true">
                <Gift size={16} />
              </span>
              <div className="redeem-console-title-row">
                <span className="redeem-console-title">
                  {isEn ? 'Redeem CDK' : 'CDK 兑换'}
                </span>
                <InfoTip wide text={infoTipText} />
              </div>
            </div>
            <div className="redeem-supported-tags" aria-label={isEn ? 'Supported reward types' : '支持权益类型'}>
              <span className="redeem-supported-tag is-balance">
                <Wallet size={12} aria-hidden="true" />
                <span>{text.redeem.typeBalance}</span>
              </span>
              <span className="redeem-supported-tag is-plan">
                <Sparkles size={12} aria-hidden="true" />
                <span>{text.redeem.typePlan}</span>
              </span>
            </div>
          </div>

          <form className="redeem-form" onSubmit={submit}>
            <div className="redeem-form-row">
              <Input
                controlSize="md"
                className="redeem-code-input"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder={text.redeem.codePlaceholder}
                aria-label={text.redeem.code}
                autoComplete="off"
                spellCheck={false}
                required
              />
              <Button
                type="button"
                variant="secondary"
                size="md"
                leadingIcon={<ClipboardPaste size={15} />}
                onClick={() => void pasteFromClipboard()}
                disabled={redeem.isPending}
              >
                {isEn ? 'Paste' : '粘贴'}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="md"
                className="redeem-submit-btn"
                leadingIcon={<Gift size={15} />}
                loading={redeem.isPending}
                disabled={!code.trim()}
              >
                {text.redeem.submit}
              </Button>
            </div>
            <p className="redeem-form-hint">{text.redeem.pasteHint}</p>
          </form>

          {recent ? (
            <div className="redeem-receipt-card" role="status">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--good)]">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  {text.redeem.recentReceipt}
                </span>
                <span className={typeBadgeClass(recent.code_type)}>{typeLabel(recent.code_type)}</span>
              </div>
              <p className="text-xs text-[var(--muted)]">{text.redeem.recentReceiptDesc}</p>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <code className="billing-order-code">{recent.code_prefix}</code>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    trailingIcon={<ArrowRight size={13} />}
                    onClick={() => setPageNav('billing')}
                  >
                    {text.redeem.goBilling}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setPageNav('inbox')}
                  >
                    {text.redeem.goInbox}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </Panel>

      {/* 我的兑换记录：统一四象限双行统计胶囊工具栏 + 标准 4 列 DataTable */}
      <section className="billing-record-block">
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.redeem.history}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <h2 className="billing-block-title">{text.redeem.history}</h2>
              <label className="table-toolbar-search console-list-toolbar-search">
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={searchPrefix}
                  onChange={(event) => handleSearchChange(event.target.value)}
                  placeholder={isEn ? 'Search code prefix...' : '搜索兑换码前缀...'}
                  aria-label={isEn ? 'Search code prefix' : '搜索兑换码前缀'}
                />
                {searchPrefix ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => handleSearchChange('')}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </label>
              <SelectDropdown
                size="sm"
                className={typeFilter !== 'all' ? 'console-toolbar-select is-active' : 'console-toolbar-select'}
                ariaLabel={isEn ? 'Filter redemptions by type' : '按权益类型筛选'}
                value={typeFilter}
                options={typeFilterOptions}
                onChange={handleTypeFilterChange}
              />
              {hasActiveFilter ? (
                <button type="button" className="console-toolbar-reset" onClick={resetFilter}>
                  {text.common.reset}
                </button>
              ) : null}
            </div>
          </div>

          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={isEn ? 'Redemption summary' : '兑换统计摘要'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isEn ? 'Total' : '总兑换'}</span>
                <strong className="external-stat-value">{history.isSuccess ? summary.total : '—'}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{text.redeem.typeBalance}</span>
                <strong className="external-stat-value">{history.isSuccess ? summary.balance_count : '—'}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{text.redeem.typePlan}</span>
                <strong className="external-stat-value">{history.isSuccess ? summary.plan_count : '—'}</strong>
              </span>
              {hasAppliedFilter && history.isSuccess ? (
                <span className="external-toolbar-match-meta">
                  {isEn
                    ? `Matched ${matchedTotal} / ${summary.total}`
                    : `已匹配 ${matchedTotal} / ${summary.total}`}
                </span>
              ) : null}
            </div>
            <div className="external-toolbar-maint">
              <IconButton
                title={text.common.refresh}
                ariaLabel={text.common.refresh}
                disabled={history.isFetching}
                className={history.isFetching ? 'is-pending' : ''}
                onClick={() => void history.refetch()}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.redeem.history}
            density="compact"
            emptyLabel={
              hasActiveFilter
                ? (isEn ? 'No matching redemptions' : '没有匹配的兑换记录')
                : text.redeem.empty
            }
            emptyDescription={
              hasActiveFilter
                ? (isEn
                    ? 'No redemptions match your search or type filter.'
                    : '没有符合搜索或类型条件的兑换记录。')
                : (isEn
                    ? 'Enter a balance or plan code above for instant credit. Your redemption records appear here.'
                    : '在上方输入余额或套餐兑换码即可立即到账，历史兑换凭证会安全归档在此。')
            }
            emptyIcon={
              hasActiveFilter
                ? <Search size={18} strokeWidth={1.65} />
                : <Gift size={18} strokeWidth={1.65} />
            }
            emptyTone={hasActiveFilter ? 'neutral' : 'accent'}
            emptyAction={
              hasActiveFilter ? (
                <Button type="button" variant="secondary" size="sm" onClick={resetFilter}>
                  {text.common.reset}
                </Button>
              ) : undefined
            }
            loading={history.isLoading}
            loadingLabel={text.common.loading}
            error={history.isError}
            errorLabel={history.error instanceof Error ? history.error.message : text.redeem.empty}
            retryLabel={text.common.retry}
            onRetry={() => history.refetch()}
            retryPending={history.isFetching}
            columns={[
              { key: 'prefix', header: text.redeem.colPrefix, minWidth: '14rem', mobileTitle: true },
              { key: 'type', header: text.redeem.colType, width: '10rem', mobileBadge: true },
              { key: 'status', header: text.redeem.colStatus, width: '9rem', mobilePriority: 1 },
              { key: 'time', header: text.redeem.colTime, align: 'right', width: '11rem', mobilePriority: 2 }
            ]}
            rows={historyItems.map((row) => ({
              key: row.id,
              cells: [
                <code key="prefix" className="billing-order-code">{row.code_prefix}</code>,
                <span key="type" className={typeBadgeClass(row.code_type)}>{typeLabel(row.code_type)}</span>,
                <span key="status" className="status-pill status-ok">{text.redeem.statusCredited}</span>,
                relativeTime(row.created_at)
              ]
            }))}
          />
        </div>

        {history.isSuccess && history.data && (
          <div className="console-list-pager-bar">
            <PaginationControls
              page={history.data.page || page}
              totalPages={history.data.total_pages || 1}
              totalItems={matchedTotal}
              onPageChange={setPage}
            />
          </div>
        )}
      </section>
    </div>
  );
}
