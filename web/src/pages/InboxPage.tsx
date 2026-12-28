import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useReducedMotion } from 'framer-motion';
import { Check, Copy, ListChecks, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import type { MailboxInfo, PaginatedResponse, ShareLinkDTO } from '../api';
import { api, ApiError, postJSON } from '../api';
import { useSessionUser } from '../hooks/useSessionUser';
import { queryKeys } from '../lib/queryKeys';
import type { MeResponse } from '../types';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { useCopyState } from '../hooks/useCopyState';
import { copy } from '../lib/clipboard';
import { notifySuccess, runDeleteContainerEffect, runDeleteEffect, runDeleteRowsEffect } from '../lib/feedback';
import { ConfirmModal, IconButton } from '../components/shared';
import { Button } from '../components/ui';
import { DomainPurchaseDialog } from './inbox/DomainPurchaseDialog';
import { InboxActions } from './inbox/InboxActions';
import { InboxComposer } from './inbox/InboxComposer';
import { MailboxGenerationReceipt } from './inbox/MailboxGenerationReceipt';
import { MailboxList } from './inbox/MailboxList';
import { MailboxStatsAlert, MailboxStatsBar } from './inbox/MailboxStatsBar';
import { MessageList } from './inbox/MessageList';
import { MessagePreviewPane } from './inbox/MessagePreviewPane';
import { useActiveMailboxStream } from './inbox/useActiveMailboxStream';
import { invalidateMailboxInventory, useInboxQueries, validDomainList } from './inbox/useInboxQueries';
import { useMailboxGeneration } from './inbox/useMailboxGeneration';
import { useMailboxSelection } from './inbox/useMailboxSelection';
import { domainAvailabilityGroups, formatCount } from './inbox/utils';
import { useMailPlanes } from '../hooks/useMailPlanes';
import { OneTimeLinkCard, shareErrorMessage } from './ShareLinksPage';
import { MailPlaneLayout } from './mail/MailPlaneLayout';
import { PurchaseNotice } from './mail/PurchaseCountField';
import '../styles/inbox.css';

type ClearTarget = { email: string; mailboxId: number; userId: number };

function isNarrowInbox() {
  return window.matchMedia('(max-width: 1279px)').matches;
}

export function InboxPage({ onReview }: { onReview?: (emails: string[]) => void }) {
  const queryClient = useQueryClient();
  const email = useAppStore((s) => s.email);
  const setEmail = useAppStore((s) => s.setEmail);
  const apiKey = useAppStore((s) => s.apiKey);
  const language = useAppStore((s) => s.language);
  const shouldReduceMotion = useReducedMotion();
  const text = useText();
  const planes = useMailPlanes();
  const mailListRef = useRef<HTMLDivElement>(null);
  const messagesBackRef = useRef<HTMLButtonElement>(null);
  const detailBackRef = useRef<HTMLButtonElement>(null);
  const mailboxSearchRef = useRef<HTMLInputElement>(null);
  const countInputRef = useRef<HTMLInputElement>(null);
  const userId = useSessionUser()?.id;
  const [confirmation, setConfirmation] = useState<ClearTarget | null>(null);
  const [pendingDeleteMessageId, setPendingDeleteMessageId] = useState<string | null>(null);
  const [emailCopied, markEmailCopied] = useCopyState();
  const clearTarget = useRef<ClearTarget | null>(null);
  const [mobileStep, setMobileStep] = useState<'mailboxes' | 'messages' | 'detail'>('mailboxes');
  const previousStep = useRef(mobileStep);

  const selection = useMailboxSelection({ email });
  const {
    mailboxSearch,
    mailboxQuery,
    mailboxPage,
    selectedID,
    pulseIds,
    confirmingId,
    setMailboxSearch,
    setMailboxPage,
    setSelectedID,
    setConfirmingId,
    resetAfterGenerate,
    trackMessageItems
  } = selection;
  const inbox = useInboxQueries({
    apiKey,
    domainsEnabled: planes.data?.domain_enabled === true,
    email,
    mailboxQuery,
    mailboxPage,
    selectedID
  });
  const domains = inbox.domains.data;
  const hasDomainList = useMemo(() => validDomainList(domains), [domains]);
  const availabilityGroups = useMemo(() => domainAvailabilityGroups(hasDomainList ? domains : undefined), [domains, hasDomainList]);
  const generation = useMailboxGeneration({
    apiKey,
    planes,
    domainsQuery: inbox.domains,
    hasDomainList,
    availabilityGroups,
    onGenerated: (kind) => {
      resetAfterGenerate();
      if (kind === 'single') setMobileStep('messages');
    },
    showMailboxes: () => setMobileStep('mailboxes')
  });
  const activeMailbox = useMemo(
    () => inbox.mailboxItems.find((mailbox) => mailbox.email === email),
    [email, inbox.mailboxItems]
  );

  // 分页、搜索或批量回执选中的地址可能不在当前页，不能直接推断为私域泛收。
  const lookup = useQuery({
    queryKey: ['mailboxes', apiKey, 'clear-target', userId, email],
    enabled: Boolean(userId && email && inbox.emailTotal && !activeMailbox && inbox.mailboxes.isSuccess),
    queryFn: ({ signal }) => api<PaginatedResponse<MailboxInfo>>(
      `/api/mailboxes?scope=own&page=1&per_page=50&q=${encodeURIComponent(email)}`, { apiKey, signal }
    ),
    retry: false
  });
  const mailboxId = activeMailbox?.id ?? (lookup.isSuccess && !lookup.isFetching
    ? lookup.data.items.find((item) => item.email === email)?.id ?? (lookup.data.items.length === lookup.data.total ? 0 : undefined)
    : undefined);
  const confirmClear = confirmation !== null && confirmation.email === email && confirmation.mailboxId === mailboxId &&
    confirmation.userId === userId;
  const isCurrentClear = (target: ClearTarget) => clearTarget.current === target &&
    queryClient.getQueryData<MeResponse>(queryKeys.me)?.user?.id === target.userId;
  const clear = useMutation({
    mutationFn: async (target: ClearTarget) => {
      if (!isCurrentClear(target)) return false;
      const list = mailListRef.current;
      if (list && inbox.emailItems.length > 0 && !shouldReduceMotion) {
        try {
          await runDeleteContainerEffect(list, { duration: 700, blockSize: 6 });
        } finally {
          // 动画会隐藏整个列表，不能在请求失败后让旧信一直不可见。
          list.style.visibility = '';
        }
      }
      if (!isCurrentClear(target)) return false;
      await api(`/api/emails/clear?email=${encodeURIComponent(target.email)}&mailbox_id=${target.mailboxId}`, {
        method: 'DELETE', apiKey
      });
      return true;
    },
    onSuccess: (cleared, target) => {
      if (!cleared) return;
      void queryClient.invalidateQueries({ queryKey: ['emails', target.email] });
      void queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
      void queryClient.invalidateQueries({ queryKey: ['mailbox-stats'] });
      if (!isCurrentClear(target)) return;
      setSelectedID('');
      notifySuccess(text.toast.inboxCleared, { burst: false });
    },
    onError: (error, target) => {
      if (!isCurrentClear(target)) return;
      if (error instanceof ApiError && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
        void queryClient.invalidateQueries({ queryKey: ['emails', target.email] });
        toast.error(language === 'zh-CN' ? '邮箱已变更，请刷新后重新确认。' : 'Mailbox changed. Refresh and confirm again.');
        return;
      }
      toast.error(error.message);
    },
    onSettled: (_data, _error, target) => {
      if (clearTarget.current === target) clearTarget.current = null;
    }
  });

  const deleteEmail = useMutation({
    mutationFn: (id: string) => api(`/api/email/${encodeURIComponent(id)}`, { method: 'DELETE', apiKey }),
    onSuccess: async (_data, id) => {
      setPendingDeleteMessageId(null);
      await runDeleteRowsEffect([id]);
      if (selectedID === id) {
        setSelectedID('');
        setMobileStep('messages');
      }
      queryClient.invalidateQueries({ queryKey: ['emails'] });
      queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
      queryClient.invalidateQueries({ queryKey: ['mailbox-stats'] });
      notifySuccess(language === 'zh-CN' ? '邮件已删除' : 'Message deleted', { burst: false });
    },
    onError: (error) => toast.error(error.message)
  });

  const deleteMailbox = useMutation({
    mutationFn: ({ mailbox }: { mailbox: MailboxInfo; row: HTMLElement | null }) =>
      api(`/api/mailboxes/${mailbox.id}`, { method: 'DELETE', apiKey }),
    onSuccess: async (_data, { mailbox, row }) => {
      // 等待行粒子消散结束后再刷新邮箱列表，避免行先被卸载导致动画丢失
      await runDeleteEffect(row);
      invalidateMailboxInventory(queryClient, apiKey);
      if (mailbox.email === email) {
        setEmail('');
        setSelectedID('');
      }
      if (inbox.mailboxItems.length <= 1 && mailboxPage > 1) {
        setMailboxPage((page) => Math.max(1, page - 1));
      }
      notifySuccess(text.inbox.mailboxDeleted, { burst: false });
    },
    onError: (error) => toast.error(error.message)
  });
  const shareMailbox = useMutation({
    mutationFn: (mailbox: MailboxInfo) => postJSON<ShareLinkDTO>('/api/share-links', {
      resource_type: 'mailbox',
      mailbox_id: mailbox.id
    }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['share-links'] }); }
  });
  const { reset: resetShare } = shareMailbox;

  useActiveMailboxStream({
    email,
    onMessage: () => undefined
  });

  useEffect(() => {
    if (inbox.mailboxes.data && inbox.mailboxes.data.page !== mailboxPage) {
      setMailboxPage(inbox.mailboxes.data.page);
    }
  }, [inbox.mailboxes.data, mailboxPage, setMailboxPage]);

  useEffect(() => {
    return trackMessageItems(inbox.emails.data ? inbox.emailItems : undefined);
  }, [inbox.emails.data, inbox.emailItems, trackMessageItems]);

  useLayoutEffect(() => {
    setConfirmation(null);
    // 切箱时解除对旧分享的观察；已发出的创建请求仍会使分享列表失效。
    resetShare();
    return () => { clearTarget.current = null; };
  }, [email, mailboxId, userId, apiKey, resetShare]);

  useEffect(() => {
    if (!confirmClear) return;
    const timer = window.setTimeout(() => setConfirmation(null), 3000);
    return () => window.clearTimeout(timer);
  }, [confirmClear, confirmation]);

  useEffect(() => {
    const previous = previousStep.current;
    previousStep.current = mobileStep;
    if (previous === mobileStep || !isNarrowInbox()) return;
    const list = mailListRef.current;
    if (mobileStep === 'messages') {
      // 读完返回时继续停在原邮件；刚选箱时先聚焦列表顶部。
      const current = list?.querySelector<HTMLButtonElement>('.mail-row-select[aria-current="true"]');
      (current ?? messagesBackRef.current)?.focus();
    } else if (mobileStep === 'detail') {
      detailBackRef.current?.focus();
    } else {
      const layout = list?.closest('.inbox-layout');
      const receipt = layout?.querySelector<HTMLElement>('.inbox-generation-receipt');
      if (receipt && generation.receipt?.kind === 'unconfirmed') {
        // 待核对时选中的是旧邮箱；刷新按钮可能还不可用，先聚焦回执本身。
        receipt.tabIndex = -1;
        receipt.focus();
        return;
      }
      const current = layout?.querySelector<HTMLButtonElement>('.mailbox-row-active .mailbox-row-main');
      (current ?? mailboxSearchRef.current ?? countInputRef.current)?.focus();
    }
  }, [mobileStep, generation.receipt?.kind]);

  const handleClear = () => {
    if (!email || !userId || mailboxId === undefined || clearTarget.current || clear.isPending) return;
    if (!confirmClear) {
      setConfirmation({ email, mailboxId, userId });
      return;
    }
    // 在下一次渲染和动画开始前就锁定本次确认的邮箱，挡住同一帧内的重复点击。
    clearTarget.current = confirmation;
    setConfirmation(null);
    clear.mutate(confirmation);
  };

  const handleDeleteMailbox = (mailbox: MailboxInfo, row: HTMLElement | null) => {
    deleteMailbox.mutate({ mailbox, row });
  };

  const selectMailbox = (mailbox: Pick<MailboxInfo, 'email'>) => {
    setEmail(mailbox.email);
    setSelectedID('');
    setMobileStep('messages');
  };

  const selectMessage = (id: string) => {
    // 再点选中行时列表传空值。宽屏收起正文，窄屏则重新进入这封信。
    const nextID = id || (isNarrowInbox() ? selectedID : '');
    setSelectedID(nextID);
    setMobileStep(nextID ? 'detail' : 'messages');
  };

  const paused = planes.data?.domain_enabled === false;

  // 只有开关明确开启且域名列表读取成功，才能判断是否有可用域名。
  const planeError = planes.isError || (planes.isSuccess && planes.data?.domain_enabled !== true);
  const domainError = inbox.domains.isError || (inbox.domains.isSuccess && !hasDomainList);
  const hasDomains = availabilityGroups.publicDomains.length > 0 || availabilityGroups.privateDomains.length > 0;
  const domainState = planeError || domainError ? 'error'
    : planes.isPending || inbox.domains.isPending ? 'loading'
    : hasDomains ? 'ready' : 'empty';

  return (
    <MailPlaneLayout
      mobileStep={mobileStep}
      left={(
        <>
        <div className="panel-header inbox-column-header">
          <div className="min-w-0">
            <h2>{text.page.inbox}</h2>
          </div>
          <MailboxStatsBar text={text} stats={inbox.mailboxStats.data} variant="header" />
        </div>

        <div className="inbox-pane-scroll">
        {paused ? (
          <PurchaseNotice issue={{ message: `${text.placeholders.planeClosed} ${language === 'zh-CN' ? '已暂停新建。已有邮箱可按原期限查看，新信可能受影响。' : 'New mailboxes are paused. Existing mail remains available until expiry. Delivery may be interrupted.'}` }} />
        ) : <InboxComposer
          text={text}
          language={language}
          prefix={generation.prefix}
          domainName={generation.domainName}
          addressType={generation.addressType}
          subdomain={generation.subdomain}
          quantity={generation.quantity}
          rulesIssue={generation.rulesIssue}
          mixedDomain={generation.mixedDomain}
          ttlHours={generation.ttlHours}
          ttlMin={generation.ttlMin}
          ttlMax={generation.ttlMax}
          availabilityGroups={generation.options}
          domainState={domainState}
          onRetryDomains={() => (planeError ? planes : inbox.domains).refetch({ cancelRefetch: false })}
          domainErrorMessage={planeError ? text.placeholders.buyRulesFailed : text.inbox.domainLoadFailed}
          isGenerating={generation.isGenerating}
          validationMessage={generation.validationMessage}
          countInputRef={countInputRef}
          generateButtonRef={generation.generateButtonRef}
          onPrefixChange={generation.setPrefix}
          onDomainChange={generation.setDomainName}
          onAddressTypeChange={generation.setAddressType}
          onSubdomainChange={generation.setSubdomain}
          onTtlHoursChange={generation.setTtlHours}
          onGenerate={generation.generate}
        />}

        {generation.proposal && (
          <DomainPurchaseDialog generation={generation} />
        )}
        {generation.receipt && (
          <MailboxGenerationReceipt
            text={text}
            language={language}
            receipt={generation.receipt}
            selectedEmail={email}
            onSelect={selectMailbox}
            onClose={() => {
              generation.dismissReceipt();
              const trigger = generation.generateButtonRef.current;
              if (!trigger?.disabled) trigger?.focus();
              else if (inbox.mailboxTotal > 0 || mailboxSearch) mailboxSearchRef.current?.focus();
              else countInputRef.current?.focus();
            }}
            onRefresh={() => {
              setMailboxPage(1);
              setMailboxSearch('');
              queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
              mailboxSearchRef.current?.focus();
            }}
            refreshing={inbox.mailboxes.isFetching}
          />
        )}

        {onReview && generation.receipt?.kind === 'batch' && (
          <Button variant="secondary" size="sm" leadingIcon={<ListChecks size={15} />} onClick={() => {
            if (generation.receipt?.kind === 'batch') onReview(generation.receipt.items.map(item => item.email));
          }}>
            {language === 'zh-CN' ? '核对本批邮箱' : 'Review this batch'}
          </Button>
        )}

        <MailboxStatsAlert text={text} stats={inbox.mailboxStats.data} />

        <MailboxList
          text={text}
          items={inbox.mailboxItems}
          showWhenEmpty={generation.receipt?.kind === 'unconfirmed'}
          emptyLabel={text.inbox.mailboxSearchEmpty}
          selectedEmail={email}
          search={mailboxSearch}
          searchInputRef={mailboxSearchRef}
          total={inbox.mailboxTotal}
          page={inbox.mailboxes.data?.page || 1}
          totalPages={inbox.mailboxes.data?.total_pages || 1}
          isLoading={inbox.mailboxes.isLoading}
          error={inbox.mailboxes.error}
          onRetry={() => inbox.mailboxes.refetch()}
          confirmingId={confirmingId}
          onSearchChange={setMailboxSearch}
          onPageChange={setMailboxPage}
          onSelectMailbox={selectMailbox}
          onDeleteMailbox={handleDeleteMailbox}
          setConfirmingId={setConfirmingId}
        />
        </div>
        </>
      )}
      middle={(
        <>
        <div className="inbox-mobile-stepbar">
          <button ref={messagesBackRef} className="btn-ghost" type="button" onClick={() => setMobileStep('mailboxes')}>{text.inbox.backToMailboxes}</button>
          <span>{text.inbox.messages}</span>
        </div>

        <div className="panel-header inbox-column-header" data-onboarding-target="inbox-messages">
          <div className="min-w-0 flex-1">
            <div className="inbox-header-title-row">
              <h2>{text.inbox.messages}</h2>
              <span className="inbox-header-count">
                {formatCount(inbox.emailTotal === 1 ? text.inbox.messageCountOne : text.inbox.messageCount, inbox.emailTotal)}
              </span>
            </div>
            <p className="truncate inbox-active-mailbox">{email || text.inbox.noEmail}</p>
          </div>
          <div className="inbox-message-actions">
            {email && (
              <IconButton title={emailCopied ? text.common.copied : text.inbox.copyEmail} onClick={() => { copy(email); markEmailCopied(); }}>
                {emailCopied ? <Check size={16} /> : <Copy size={16} />}
              </IconButton>
            )}
            {activeMailbox && onReview && (
              <IconButton title={text.page['batch-review']} onClick={() => onReview([activeMailbox.email])}>
                <ListChecks size={16} />
              </IconButton>
            )}
            {activeMailbox && (
              <IconButton
                title={text.shareLinks.shareMailbox}
                onClick={() => shareMailbox.mutate(activeMailbox, {
                  onSuccess: () => toast.success(text.shareLinks.mailboxCreatedFromInbox),
                  onError: (error) => toast.error(shareErrorMessage(error, text))
                })}
                disabled={shareMailbox.isPending}
              >
                <Share2 size={16} />
              </IconButton>
            )}
            <InboxActions
              text={text}
              confirmClear={confirmClear}
              clearDisabled={!email || !userId || mailboxId === undefined || inbox.emailTotal === 0 || clear.isPending}
              isRefetching={inbox.emails.isRefetching}
              onRefresh={() => {
                if (lookup.isError && !activeMailbox) void lookup.refetch();
                void inbox.emails.refetch();
              }}
              onClear={handleClear}
            />
          </div>
        </div>

        {shareMailbox.data && shareMailbox.variables.id === activeMailbox?.id && (
          <OneTimeLinkCard link={shareMailbox.data} onClose={resetShare} />
        )}

        <MessageList
          key={email}
          ref={mailListRef}
          text={text}
          email={email}
          items={inbox.emailItems}
          total={inbox.emailTotal}
          selectedID={selectedID}
          pulseIds={pulseIds}
          isLoading={inbox.emails.isPending}
          isFetching={inbox.emails.isFetching}
          hasMore={inbox.hasMoreEmails}
          isLoadingMore={inbox.isLoadingMoreEmails}
          emptyLabel={inbox.emailTotal === 0 ? text.inbox.waitingForMail : text.inbox.empty}
          error={inbox.emails.error ?? inbox.loadMoreError}
          onRetry={inbox.retryEmails}
          shouldReduceMotion={Boolean(shouldReduceMotion)}
          onSelectMessage={selectMessage}
          onLoadMore={inbox.loadMoreEmails}
        />
        </>
      )}
      right={(
        <div className="w-full min-w-0 xl:contents">
          <button ref={detailBackRef} className="btn-ghost inbox-mobile-back" type="button" onClick={() => setMobileStep('messages')}>
            {text.inbox.backToMessages}
          </button>
          <MessagePreviewPane
            message={selectedID ? inbox.detail.data : undefined}
            loading={Boolean(selectedID) && inbox.detail.isLoading}
            error={selectedID ? inbox.detail.error : null}
            onRetry={() => inbox.detail.refetch()}
            onDelete={(id) => setPendingDeleteMessageId(id)}
            deleting={deleteEmail.isPending}
          />
          <ConfirmModal
            open={Boolean(pendingDeleteMessageId)}
            title={text.common.delete}
            description={language === 'zh-CN' ? '确定永久删除这封邮件吗？此操作无法撤销。' : 'Permanently delete this message? This cannot be undone.'}
            confirmText={text.common.delete}
            cancelText={text.common.cancel}
            danger
            confirmLoading={deleteEmail.isPending}
            onCancel={() => setPendingDeleteMessageId(null)}
            onConfirm={() => {
              if (pendingDeleteMessageId) deleteEmail.mutate(pendingDeleteMessageId);
            }}
          />
        </div>
      )}
    />
  );
}
