import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Copy, Gauge, KeyRound, ShieldAlert, X } from 'lucide-react';
import { toast } from 'sonner';
import type { QuotaUsageItem } from '../../../api';
import { api } from '../../../api';
import { DateTimePicker, DialogShell, IconButton, LoadingIndicator, QuotaBlockNotice, SegmentedTabs } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { copy } from '../../../lib/clipboard';
import { cn } from '../../../lib/utils';
import { useText } from '../../../locales';
import { queryKeys } from '../../../lib/queryKeys';
import { apiKeysQueryKey, createApiKey } from '../queries';
import { buildApiKeyCreatedNotices } from '../quotaMessages';
import { KeyPolicyFields } from './KeyPolicyFields';
import { KeyScopeFields } from './KeyScopeFields';
import { defaultKeyScope, sameKeyScope, scopeError, scopeForRequest } from '../keyScope';
import { keyDraft, keyPolicy } from '../keyPolicy';
import { useAppStore } from '../../../store';
import { rejected, wholeNumber } from '../../billing/contracts';
import type { APIKey, CreateApiKeyPayload, MailboxStats } from '../types';

export function CreateApiKeyDialog({
  open,
  mailboxStats,
  onClose
}: {
  open: boolean;
  mailboxStats?: MailboxStats;
  onClose: () => void;
}) {
  const text = useText();
  const queryClient = useQueryClient();

  const en = useAppStore(s => s.language) === 'en-US';
  const [draft, setDraft] = useState(() => keyDraft());
  const [scope, setScope] = useState(defaultKeyScope);
  const policy = keyPolicy(draft);
  const [closing, setClosing] = useState(false);
  const [name, setName] = useState('');
  const [dailyLimit, setDailyLimit] = useState('');
  const [totalLimit, setTotalLimit] = useState('');
  const [dailyUnlimited, setDailyUnlimited] = useState(false);
  const [totalUnlimited, setTotalUnlimited] = useState(false);
  const [expiresNever, setExpiresNever] = useState(true);
  const [expiresAt, setExpiresAt] = useState('');
  const [created, setCreated] = useState(false);
  const plainInput = useRef<HTMLInputElement>(null);
  const [createdCopied, setCreatedCopied] = useState(false);
  // 一次性明文回执防误关确认：未勾选前锁定关闭按钮、遮罩点击与 Esc。
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const createButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const hasDailyLimit = dailyUnlimited || dailyLimit.trim() !== '';
  const hasTotalLimit = totalUnlimited || totalLimit.trim() !== '';
  const hasExpiry = expiresNever || expiresAt.trim() !== '';
  const canCreate = policy != null && !scopeError(scope, en) && name.trim() !== '' && hasDailyLimit && hasTotalLimit && hasExpiry;
  const createdNotices = buildApiKeyCreatedNotices(text, mailboxStats, en);

  // 弹窗内预拦截（YYDS 置顶弹窗模式）：达限即置灰按钮并给出出路，而非提交后报错。
  const quotaUsage = useQuery({
    queryKey: queryKeys.quotaUsage,
    queryFn: () => api<QuotaUsageItem[]>('/api/quota/usage'),
    enabled: open,
    staleTime: 15_000
  });
  const apiKeyQuota = quotaUsage.data?.find((item) => item.name === 'api_keys');
  const apiKeyQuotaExhausted = apiKeyQuota != null && apiKeyQuota.limit > 0 && apiKeyQuota.used >= apiKeyQuota.limit;

  useEffect(() => {
    if (open) {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setDraft(keyDraft());
      setScope(defaultKeyScope());
      setName('');
      setDailyLimit('');
      setTotalLimit('');
      setDailyUnlimited(false);
      setTotalUnlimited(false);
      setExpiresNever(true);
      setExpiresAt('');
      setCreated(false);
      if (plainInput.current) plainInput.current.value = '';
      setCreatedCopied(false);
      setSavedConfirmed(false);
      setClosing(false);
      createKey.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  const closeLocked = created && !savedConfirmed;

  const handleClose = () => {
    if (closing || createKey.isPending || closeLocked) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setClosing(false);
      onClose();
    }, 190);
  };

  const buildCreatePayload = (): CreateApiKeyPayload => {
    const trimmedName = name.trim();
    if (!trimmedName) throw new Error(text.apiKeys.nameRequired);

    const daily = dailyUnlimited ? 0 : wholeNumber(dailyLimit);
    const total = totalUnlimited ? 0 : wholeNumber(totalLimit);
    if (daily == null || (!dailyUnlimited && daily < 1)) throw new Error(text.apiKeys.dailyRequired);
    if (total == null || (!totalUnlimited && total < 1)) throw new Error(text.apiKeys.totalRequired);
    if (!policy) throw new Error(en ? 'Invalid exchange budget' : '兑换预算无效');

    const payload: CreateApiKeyPayload = {
      ...policy,
      scope: scopeForRequest(scope),
      name: trimmedName,
      daily_limit: daily,
      total_limit: total
    };
    if (!expiresNever) {
      const date = new Date(expiresAt);
      if (!expiresAt || Number.isNaN(date.getTime())) throw new Error(text.apiKeys.expiryRequired);
      payload.expires_at = date.toISOString();
    }
    return payload;
  };

  const mutationKey = ['api-key-create'];
  const createKey = useMutation({
    mutationKey,
    retry: false,
    mutationFn: async (payload: CreateApiKeyPayload) => {
      const { api_key, plain_key } = await createApiKey(payload);
      if (!api_key?.id || !plain_key || !sameKeyScope(payload.scope, api_key.scope)) throw new Error('Unconfirmed key');
      // 明文仅进入本次回执，避免留在查询和变更缓存中。
      if (plainInput.current) plainInput.current.value = plain_key;
      return api_key;
    },
    onSuccess: (key) => {
      if (!plainInput.current) return;
      setCreated(true);
      setCreatedCopied(false);
      setSavedConfirmed(false);
      setDraft(keyDraft());
      setScope(defaultKeyScope());
      setName('');
      setDailyLimit('');
      setTotalLimit('');
      setDailyUnlimited(false);
      setTotalUnlimited(false);
      setExpiresNever(true);
      setExpiresAt('');
      queryClient.setQueryData<APIKey[]>(apiKeysQueryKey, (current) => {
        const existing = current || [];
        return [key, ...existing.filter(row => row.id !== key.id)];
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
      queryClient.invalidateQueries({ queryKey: ['user-onboarding'] });
      void copy(plainInput.current.value, {
        celebrate: true,
        origin: createButtonRef.current,
        label: text.apiKeys.copiedSecret,
        toastMessage: text.apiKeys.copiedSecret
      }).then(setCreatedCopied);
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: apiKeysQueryKey })
  });
  const unconfirmed = createKey.isError && !rejected(createKey.error);

  const submitCreate = (event: FormEvent) => {
    event.preventDefault();
    if (queryClient.isMutating({ mutationKey })) return;
    if (!canCreate || createKey.isPending || closing || apiKeyQuotaExhausted || unconfirmed || created) return;
    try {
      createKey.mutate(buildCreatePayload());
    } catch (error) {
      if (error instanceof Error) toast.error(error.message);
    }
  };

  if (!open && !closing) return null;

  return (
    <DialogShell
      open={open || closing}
      backdropClassName={cn('modal-backdrop', closing && 'modal-backdrop-closing')}
      className={cn('modal-panel', closing && 'modal-panel-closing')}
      titleId="create-api-key-title"
      descriptionId="create-api-key-desc"
      onClose={handleClose}
      closeOnBackdrop={!closeLocked}
      closeOnEscape={!closeLocked}
      initialFocusRef={nameInputRef}
    >
      <div className="modal-header">
        <div>
          <h2 id="create-api-key-title">
            {created ? (createdCopied ? text.apiKeys.createdCopiedTitle : text.apiKeys.createdKeyTitle) : text.apiKeys.createTitle}
          </h2>
          <p id="create-api-key-desc">
            {created
              ? (en ? 'Store this secret safely in your password manager or environment variables.' : '请立即将此明文密钥存入密码管理器或环境变量。')
              : text.apiKeys.createDesc}
          </p>
        </div>
        <IconButton
          title={closeLocked ? (en ? 'Confirm you have saved this key before closing' : '请先勾选确认已妥善保存此密钥') : text.common.close}
          disabled={createKey.isPending || closeLocked}
          onClick={handleClose}
        >
          <X size={16} />
        </IconButton>
      </div>
      {!created && <form className="api-key-form min-w-0 grid-cols-1" onSubmit={submitCreate}>
        <fieldset className="contents" disabled={createKey.isPending || unconfirmed}>
        <label className="api-key-field">
          <span>{text.apiKeys.name}</span>
          <Input
            ref={nameInputRef}
            value={name}
            placeholder={text.apiKeys.namePlaceholder}
            onChange={(event) => setName(event.target.value)}
            required
          />
        </label>
        <div className="api-key-limit-grid">
          <label className="api-key-field">
            <span>{text.apiKeys.dailyLimit}</span>
            <Input
              type="number"
              min="1"
              step="1"
              value={dailyLimit}
              disabled={dailyUnlimited}
              onChange={(event) => setDailyLimit(event.target.value)}
              required={!dailyUnlimited}
            />
          </label>
          <SegmentedTabs
            variant="solid"
            size="sm"
            fullWidth
            value={dailyUnlimited ? 'unlimited' : 'limited'}
            ariaLabel={text.apiKeys.dailyLimit}
            items={[
              { value: 'limited', label: text.apiKeys.limited },
              { value: 'unlimited', label: text.apiKeys.unlimited }
            ]}
            onValueChange={(next) => setDailyUnlimited(next === 'unlimited')}
          />
        </div>
        <div className="api-key-limit-grid">
          <label className="api-key-field">
            <span>{text.apiKeys.totalLimit}</span>
            <Input
              type="number"
              min="1"
              step="1"
              value={totalLimit}
              disabled={totalUnlimited}
              onChange={(event) => setTotalLimit(event.target.value)}
              required={!totalUnlimited}
            />
          </label>
          <SegmentedTabs
            variant="solid"
            size="sm"
            fullWidth
            value={totalUnlimited ? 'unlimited' : 'limited'}
            ariaLabel={text.apiKeys.totalLimit}
            items={[
              { value: 'limited', label: text.apiKeys.limited },
              { value: 'unlimited', label: text.apiKeys.unlimited }
            ]}
            onValueChange={(next) => setTotalUnlimited(next === 'unlimited')}
          />
        </div>
        <div className="api-key-limit-grid">
          <label className="api-key-field">
            <span>{text.apiKeys.expiresAt}</span>
            <DateTimePicker
              value={expiresAt}
              disabled={expiresNever}
              onChange={setExpiresAt}
              ariaLabel={text.apiKeys.expiresAt}
              required={!expiresNever}
            />
          </label>
          <SegmentedTabs
            variant="solid"
            size="sm"
            fullWidth
            value={expiresNever ? 'never' : 'expires'}
            ariaLabel={text.apiKeys.expiresAt}
            items={[
              { value: 'expires', label: text.apiKeys.expires },
              { value: 'never', label: text.apiKeys.never }
            ]}
            onValueChange={(next) => {
              const never = next === 'never';
              setExpiresNever(never);
              if (never) setExpiresAt('');
            }}
          />
        </div>
        <KeyPolicyFields draft={draft} change={setDraft} />
        <KeyScopeFields scope={scope} change={setScope} />
        </fieldset>
        {createKey.isError && <p role="alert" className="field-error">{unconfirmed
          ? (en ? 'Creation unconfirmed. Check your key list before creating another.' : '创建结果待核对，请先查看密钥列表，勿重复提交。')
          : (en ? 'Creation declined. Check access, limits, expiry and budgets.' : '创建被拒绝，请核对权限范围、额度、有效期与预算。')}</p>}
        {apiKeyQuotaExhausted && (
          <QuotaBlockNotice
            message={text.apiKeys.createBlocked}
            actions={[
              {
                label: text.quota.upgrade,
                onClick: () => {
                  handleClose();
                  useAppStore.getState().setPage('pricing');
                }
              }
            ]}
          />
        )}
        <div className="confirm-modal-actions">
          <Button variant="secondary" type="button" onClick={handleClose} disabled={createKey.isPending}>
            {text.common.cancel}
          </Button>
          <Button
            ref={createButtonRef}
            variant="primary"
            type="submit"
            disabled={!canCreate || apiKeyQuotaExhausted || unconfirmed || closing}
            loading={createKey.isPending}
            leadingIcon={createKey.isPending ? <LoadingIndicator /> : <KeyRound size={16} />}
          >
            {text.common.create}
          </Button>
        </div>
      </form>}
      {/* 单层平铺一次性密钥回执：琥珀提示条 + 单凹槽等宽复制栏 + 防误关保存确认勾选 */}
      <div hidden={!created}>
        <div className="created-key-copy created-key-receipt">
          <div className="created-key-amber-notice" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <p>
              {en
                ? 'Shown only once. Copy and store this key now—it cannot be shown again after closing.'
                : '此明文密钥仅显示一次，请立即复制并妥善保存，关闭后无法再次查看。'}
            </p>
          </div>
          <div className="created-key-trough">
            <Input
              className="created-key-value created-key-trough-input"
              ref={plainInput}
              readOnly
              autoComplete="off"
              spellCheck={false}
              aria-label={text.apiKeys.createdKeyTitle}
              onFocus={(event) => event.currentTarget.select()}
              onClick={(event) => event.currentTarget.select()}
            />
            <Button
              variant={createdCopied ? 'secondary' : 'primary'}
              size="sm"
              type="button"
              className="created-key-copy-btn"
              leadingIcon={createdCopied ? <Check size={14} /> : <Copy size={14} />}
              onClick={(event) => {
                if (!plainInput.current?.value) return;
                void copy(plainInput.current.value, {
                  celebrate: true,
                  event,
                  label: text.apiKeys.copiedSecret,
                  toastMessage: text.apiKeys.copiedSecret
                }).then(setCreatedCopied);
              }}
            >
              {createdCopied ? (en ? 'Copied' : '已复制') : text.common.copy}
            </Button>
          </div>
          {createdNotices.length > 0 && (
            <div className="created-key-notices">
              {createdNotices.map((notice) => (
                <div
                  key={notice.key}
                  className={cn('created-key-notice', `created-key-notice-${notice.tone}`)}
                >
                  {notice.key === 'public-domain-requirement'
                    ? <ShieldAlert size={15} />
                    : <Gauge size={15} />}
                  <p>{notice.message}</p>
                </div>
              ))}
            </div>
          )}
          <div className="created-key-receipt-footer">
            <label className="created-key-confirm-check">
              <input
                type="checkbox"
                checked={savedConfirmed}
                onChange={(event) => setSavedConfirmed(event.target.checked)}
              />
              <span>{en ? 'I have saved this key' : '我已妥善保存此密钥'}</span>
            </label>
            <Button
              variant="primary"
              type="button"
              disabled={!savedConfirmed || closing}
              onClick={handleClose}
            >
              {en ? 'Done' : '完成并关闭'}
            </Button>
          </div>
        </div>
      </div>
    </DialogShell>
  );
}
