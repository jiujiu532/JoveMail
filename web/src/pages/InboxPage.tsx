import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useReducedMotion } from 'framer-motion';
import { ArrowRight, Check, Copy, MailPlus, Share2, ShieldCheck, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import type { MailboxInfo, ShareLinkDTO } from '../api';
import { api, postJSON } from '../api';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { useCopyState } from '../hooks/useCopyState';
import { copy } from '../lib/clipboard';
import { notifySuccess, runDeleteContainerEffect, runDeleteEffect } from '../lib/feedback';
import { ConfirmModal, IconButton } from '../components/shared';
import { Button } from '../components/ui';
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
import { PurchasePlaneStatus } from './mail/PurchaseCountField';
import '../styles/inbox.css';

function isNarrowInbox() {
  return window.matchMedia('(max-width: 1279px)').matches;
}

export function InboxPage() {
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
  const [confirmClear, setConfirmClear] = useState(false);
  const [pendingDeleteMessageId, setPendingDeleteMessageId] = useState<string | null>(null);
  const [emailCopied, markEmailCopied] = useCopyState();
  const [mailboxShareLink, setMailboxShareLink] = useState<ShareLinkDTO | null>(null);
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

  const clear = useMutation({
    mutationFn: () => api(`/api/emails/clear?email=${encodeURIComponent(email)}`, { method: 'DELETE', apiKey }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['emails'] });
      queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
      queryClient.invalidateQueries({ queryKey: ['mailbox-stats'] });
      setSelectedID('');
      notifySuccess(text.toast.inboxCleared, { burst: false });
    },
    onError: (error) => toast.error(error.message)
  });

  const deleteEmail = useMutation({
    mutationFn: (id: string) => api(`/api/email/${encodeURIComponent(id)}`, { method: 'DELETE', apiKey }),
    onSuccess: (_data, id) => {
      setPendingDeleteMessageId(null);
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
    mutationFn: (mailbox: MailboxInfo) => api(`/api/mailboxes/${mailbox.id}`, { method: 'DELETE', apiKey }),
    onSuccess: (_data, mailbox) => {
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
    onSuccess: (link) => {
      setMailboxShareLink(link);
      queryClient.invalidateQueries({ queryKey: ['share-links'] });
      toast.success(text.shareLinks.mailboxCreatedFromInbox);
    },
    onError: (error) => toast.error(shareErrorMessage(error, text))
  });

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

  useEffect(() => {
    setMailboxShareLink(null);
  }, [email]);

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

  const handleClear = async () => {
    if (confirmClear) {
      if (mailListRef.current && inbox.emailItems.length > 0) {
        await runDeleteContainerEffect(mailListRef.current, { duration: 700, blockSize: 6 });
      }
      clear.mutate();
      setConfirmClear(false);
    } else {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 3000);
    }
  };

  const handleDeleteMailbox = (mailbox: MailboxInfo, row: HTMLElement | null) => {
    deleteMailbox.mutate(mailbox, {
      onSuccess: async () => {
        await runDeleteEffect(row);
      }
    });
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

  if (planes.data?.domain_enabled === false) {
    return <PurchasePlaneStatus planes={planes} title={text.page.inbox} description={text.placeholders.domainDesc} />;
  }

  // 只有开关明确开启且域名列表读取成功，才能判断是否有可用域名。
  const planeError = planes.isError || (planes.isSuccess && planes.data?.domain_enabled !== true);
  const domainError = inbox.domains.isError || (inbox.domains.isSuccess && !hasDomainList);
  const hasDomains = availabilityGroups.publicDomains.length > 0 || availabilityGroups.privateDomains.length > 0;
  const domainState = planeError || domainError ? 'error'
    : planes.isPending || inbox.domains.isPending ? 'loading'
    : hasDomains ? 'ready' : 'empty';

  const hasMailboxes =
    inbox.mailboxTotal > 0
    || inbox.mailboxItems.length > 0
    || Boolean(mailboxSearch)
    || Boolean(generation.receipt)
    || Boolean(inbox.mailboxes.error);
  const showEmptyStage = !email && !hasMailboxes;
  const isZh = language === 'zh-CN';
  const hasGenOptions =
    generation.options.publicDomains.length > 0 || generation.options.privateDomains.length > 0;
  const privateOnlyGen =
    generation.addressType === 'root' && generation.options.publicDomains.length === 0;
  const domainGenReady =
    hasGenOptions
    && (!privateOnlyGen || generation.options.privateDomains.some((d) => d.domain === generation.domainName));
  const ttlGenValid =
    Number.isInteger(generation.ttlHours)
    && generation.ttlHours >= generation.ttlMin
    && generation.ttlHours <= generation.ttlMax;
  const canQuickGenerate =
    domainState === 'ready'
    && !generation.rulesIssue
    && domainGenReady
    && generation.quantity.valid
    && ttlGenValid
    && !generation.isGenerating;

  const emptyStage = showEmptyStage ? (
    <div className="mail-stage-canvas" data-onboarding-target="inbox-messages" role="status">
      <div className="mail-stage-hero">
        <span className="mail-stage-badge" aria-hidden="true">
          <MailPlus size={22} strokeWidth={1.75} />
        </span>
        <h3 className="mail-stage-title">
          {isZh ? '准备好接收第一封邮件' : 'Ready for your first message'}
        </h3>
        <p className="mail-stage-desc">
          {isZh
            ? '在左侧选择公开域或自有域生成收件地址，来信将实时推送至此工作台并自动提取验证码。'
            : 'Generate an address from any available domain on the left—incoming mail streams live with automatic code detection.'}
        </p>
      </div>

      <ol className="mail-stage-steps">
        <li className="mail-stage-step is-current">
          <div className="mail-stage-step-head">
            <span className="mail-stage-step-num">01</span>
            <Sparkles size={14} className="mail-stage-step-icon" aria-hidden="true" />
          </div>
          <p className="mail-stage-step-title">{isZh ? '左侧选域生成' : 'Generate address'}</p>
          <p className="mail-stage-step-copy">
            {isZh ? '选定公开或自有域名，留空前缀即可一键随机创建' : 'Pick a public or private domain—leave prefix blank for random'}
          </p>
        </li>
        <li className="mail-stage-step">
          <div className="mail-stage-step-head">
            <span className="mail-stage-step-num">02</span>
            <Copy size={14} className="mail-stage-step-icon" aria-hidden="true" />
          </div>
          <p className="mail-stage-step-title">{isZh ? '复制地址注册' : 'Copy & sign up'}</p>
          <p className="mail-stage-step-copy">
            {isZh ? '一键复制生成的邮箱地址，填入注册页面或测试流程' : 'Copy the new address in one click for signups or tests'}
          </p>
        </li>
        <li className="mail-stage-step">
          <div className="mail-stage-step-head">
            <span className="mail-stage-step-num">03</span>
            <ShieldCheck size={14} className="mail-stage-step-icon" aria-hidden="true" />
          </div>
          <p className="mail-stage-step-title">{isZh ? '实时收信提码' : 'Receive & extract'}</p>
          <p className="mail-stage-step-copy">
            {isZh ? '新信毫秒级直达列表，自动高亮提取验证码一键复制' : 'Messages stream in live with one-click verification codes'}
          </p>
        </li>
      </ol>

      <div className="mail-stage-actions">
        {canQuickGenerate ? (
          <Button
            size="sm"
            leadingIcon={<Sparkles size={14} aria-hidden="true" />}
            loading={generation.isGenerating}
            onClick={() => generation.generate()}
          >
            {isZh ? '一键生成邮箱' : 'Generate mailbox'}
          </Button>
        ) : domainState === 'empty' ? (
          <Button
            size="sm"
            variant="secondary"
            trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
            onClick={() => useAppStore.getState().setPage('domain-management')}
          >
            {isZh ? '前往接入域名' : 'Connect a domain'}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              const trigger = generation.generateButtonRef.current;
              if (trigger && !trigger.disabled) trigger.focus();
              else countInputRef.current?.focus();
            }}
          >
            {isZh ? '前往左侧配置邮箱' : 'Configure on the left'}
          </Button>
        )}
      </div>
    </div>
  ) : undefined;

  return (
    <MailPlaneLayout
      mobileStep={mobileStep}
      emptyStage={emptyStage}
      left={(
        <>
        <div className="panel-header inbox-column-header">
          <div className="min-w-0">
            <h2>{text.page.inbox}</h2>
          </div>
          <MailboxStatsBar text={text} stats={inbox.mailboxStats.data} variant="header" />
        </div>

        <div className="inbox-pane-scroll">
        <InboxComposer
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
        />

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
            {activeMailbox && (
              <IconButton title={text.shareLinks.shareMailbox} onClick={() => shareMailbox.mutate(activeMailbox)} disabled={shareMailbox.isPending}>
                <Share2 size={16} />
              </IconButton>
            )}
            <InboxActions
              text={text}
              confirmClear={confirmClear}
              clearDisabled={!email || inbox.emailTotal === 0}
              isRefetching={inbox.emails.isRefetching}
              onRefresh={() => inbox.emails.refetch()}
              onClear={handleClear}
            />
          </div>
        </div>

        {mailboxShareLink && <OneTimeLinkCard link={mailboxShareLink} onClose={() => setMailboxShareLink(null)} />}

        <MessageList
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
          error={inbox.emails.error}
          onRetry={() => inbox.emails.refetch()}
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
