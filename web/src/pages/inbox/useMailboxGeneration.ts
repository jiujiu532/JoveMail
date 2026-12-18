import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { ApiError, postJSON, type PublicDomainItem } from '../../api';
import type { useMailPlanes } from '../../hooks/useMailPlanes';
import { notifySuccess } from '../../lib/feedback';
import type { ApiSchema } from '../../lib/openapiClient';
import { queryKeys } from '../../lib/queryKeys';
import { validRange } from '../../lib/walletPurchase';
import { invalidatePurchaseQuery, usePurchaseCount, usePurchaseQueryIssue } from '../mail/usePurchaseCount';
import { termsVersions } from '../../features/billing/contracts';
import type { Payment } from './DomainPurchaseDialog';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import type { MeResponse } from '../../types';
import type { InboxText } from './types';
import { invalidateMailboxInventory, type useInboxQueries } from './useInboxQueries';
import { domainSupportsAddressType, isConflictError, MAX_GENERATE_EMAIL_CONFLICT_RETRIES } from './utils';

type MailboxGenerationOptions = {
  apiKey: string;
  planes: ReturnType<typeof useMailPlanes>;
  domainsQuery: ReturnType<typeof useInboxQueries>['domains'];
  hasDomainList: boolean;
  availabilityGroups: { publicDomains: PublicDomainItem[]; privateDomains: PublicDomainItem[] };
  onGenerated: (kind: 'single' | 'batch') => void;
  showMailboxes: () => void;
};

export type MailboxAddressType = 'root' | 'subdomain';

type GenerateEmailRequest = {
  terms_version: string;
  prefix: string;
  domain: string;
  address_type: MailboxAddressType;
  subdomain: string;
} & Partial<Payment>;

type GenerationRequest = {
  payload: GenerateEmailRequest;
  count: number;
  ttlHours: number;
  quoteRequired: boolean;
  controller: AbortController;
};

type PurchaseItem = ApiSchema<'DomainPurchaseItem'>;
export type MailboxReceipt = { kind: 'batch'; items: PurchaseItem[] } | { kind: 'unconfirmed' };
type GenerationResult = MailboxReceipt | { kind: 'single'; email: string; reuse?: boolean };

function isMailboxAddress(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+$/.test(value);
}

export function isCompletePurchase(items: PurchaseItem[] | undefined, count: number, ttlHours: number): items is PurchaseItem[] {
  if (!Array.isArray(items) || count < 1 || items.length !== count) return false;
  const emails = new Set<string>();
  const ids = new Set<number>();
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.id) || item.id <= 0 || !isMailboxAddress(item.email)) return false;
    const email = item.email.toLowerCase();
    if (emails.has(email) || ids.has(item.id)) return false;
    emails.add(email);
    ids.add(item.id);
    const expires = item.expires_at;
    if (ttlHours === 0 ? expires != null : typeof expires !== 'string' || !Number.isFinite(Date.parse(expires))) return false;
  }
  return true;
}

function rejectionMessage(error: Error, text: InboxText) {
  if (isConflictError(error)) return text.inbox.addressInUse;
  switch (error.message) {
    case 'count is outside the allowed range': return text.inbox.generationCountInvalid;
    case 'ttl is outside the allowed range': return text.inbox.generationTtlInvalid;
    case 'domain plane is disabled': return text.placeholders.planeClosed;
    default: return error.message;
  }
}

async function requestMailboxes(request: GenerationRequest, apiKey: string): Promise<GenerationResult> {
  const { count, ttlHours, payload, controller: { signal } } = request;
  const unconfirmed = { kind: 'unconfirmed' } as const;
  if (signal.aborted) return unconfirmed;
  try {
    if (count === 1 && ttlHours === 0 && !payload.payment_mode) {
      const result = await postJSON<ApiSchema<'GenerateEmailData'>>('/api/generate-email', payload, { apiKey, signal });
      if (!isMailboxAddress(result?.email)) return unconfirmed;
      return { kind: 'single', email: result.email, reuse: result.reuse };
    }
    const result = await postJSON<{ items: PurchaseItem[] }>('/api/domain-catalog/purchase', {
      ...payload, count, ttl_hours: ttlHours
    }, { apiKey, signal });
    if (!isCompletePurchase(result?.items, count, ttlHours)) return unconfirmed;
    if (count === 1) return { kind: 'single', email: result.items[0].email };
    return { kind: 'batch', items: result.items.map(({ id, email, expires_at }) => ({ id, email, expires_at })) };
  } catch (error) {
    // 断线、超时、网关和解析异常不能证明写入失败，也不把响应片段交给全局错误上报。
    if (!signal.aborted && error instanceof ApiError && (error.kind === 'business' ||
      (error.kind === 'http' && error.status >= 400 && error.status < 500 && error.status !== 408))) {
      throw error;
    }
    return unconfirmed;
  }
}

export function useMailboxGeneration({
  apiKey, planes, domainsQuery, hasDomainList, availabilityGroups, onGenerated, showMailboxes
}: MailboxGenerationOptions) {
  const queryClient = useQueryClient();
  const text = useText();
  const page = useAppStore((state) => state.page);
  const setEmail = useAppStore((state) => state.setEmail);
  const [prefix, setPrefix] = useState('');
  const [domainName, setDomainName] = useState('');
  const [addressType, setAddressType] = useState<MailboxAddressType>('root');
  const [subdomain, setSubdomain] = useState('');
  const [enteredTtl, setTtlHours] = useState<number>();
  const [receipt, setReceipt] = useState<MailboxReceipt | null>(null);
  const [proposal, setProposal] = useState<GenerationRequest | null>(null);
  const pending = useRef<GenerationRequest | null>(null);
  const generateButtonRef = useRef<HTMLButtonElement | null>(null);

  const options = useMemo(() => ({
    publicDomains: availabilityGroups.publicDomains.filter((item) => domainSupportsAddressType(item, addressType)),
    privateDomains: availabilityGroups.privateDomains.filter((item) => domainSupportsAddressType(item, addressType))
  }), [addressType, availabilityGroups]);
  // 公开域即使保留私用也按 mode 扣量。普通随机地址只取公开池，泛子域还会取本人的域名。
  const modes = useMemo(() => {
    const pool = !domainName && addressType === 'root'
      ? options.publicDomains
      : [...options.privateDomains, ...options.publicDomains];
    return new Set(pool.filter((item) => !domainName || item.domain === domainName).map((item) => item.mode));
  }, [addressType, domainName, options]);
  const mixedDomain = modes.has('public') && modes.has('private');
  const rules = planes.data;
  const quoteRequired = (rules?.domain_unit_cents ?? 0) > 0 && modes.has('public');
  const quantity = usePurchaseCount({
    plane: 'domain', min: rules?.domain_buy_min, max: rules?.domain_buy_max
  }, rules?.domain_enabled === true);
  const ttlMin = rules?.domain_ttl_min_hours ?? 0;
  const ttlMax = rules?.domain_ttl_max_hours ?? 0;
  const ttlHours = enteredTtl ?? ttlMin;
  const rulesIssue = usePurchaseQueryIssue(text.placeholders, [
    {
      query: planes, failure: text.placeholders.buyRulesFailed,
      incomplete: rules?.domain_enabled !== false && (rules?.domain_enabled !== true || quantity.missing === 'rules'
        || !validRange(rules?.domain_ttl_min_hours, rules?.domain_ttl_max_hours, 0))
    },
    {
      query: domainsQuery, failure: text.inbox.domainLoadFailed, manual: !!apiKey,
      incomplete: !hasDomainList
    }
  ], quantity.issue) ?? (domainName && !modes.size ? { message: text.inbox.selectedDomainGone } : undefined);

  const { mutate, reset, isPending } = useMutation({
    // 回执只保留在本页；请求结束后立即解除对 mutation 结果的引用。
    gcTime: 0,
    networkMode: 'always',
    mutationFn: (request: GenerationRequest) => requestMailboxes(request, apiKey),
    retry: (failureCount, error) => {
      const request = pending.current;
      if (!request || request.payload.payment_mode || request.count !== 1 || request.ttlHours !== 0 ||
        failureCount >= MAX_GENERATE_EMAIL_CONFLICT_RETRIES || !isConflictError(error)) return false;
      const previous = request.payload.prefix;
      request.payload = { ...request.payload, prefix: '' };
      setPrefix((current) => current === previous ? '' : current);
      return true;
    },
    retryDelay: (failureCount) => Math.min(500 * 2 ** failureCount, 2000),
    onSuccess: (result, request) => {
      if (pending.current !== request) return;
      invalidateMailboxInventory(queryClient, apiKey);
      queryClient.invalidateQueries({ queryKey: queryKeys.userOnboarding });
      if (result.kind !== 'single') {
        setReceipt(result);
        showMailboxes();
      }
      if (result.kind === 'unconfirmed') return;
      setEmail(result.kind === 'single' ? result.email : result.items[0].email);
      onGenerated(result.kind);
      if (result.kind === 'single') {
        notifySuccess(result.reuse ? text.inbox.emailReuse : text.toast.emailGenerated, { origin: generateButtonRef.current });
      }
    },
    onError: (error, request) => {
      if (pending.current !== request) return;
      if (error instanceof ApiError && error.quota) {
        void invalidatePurchaseQuery(queryClient, queryKeys.quotaUsage);
        return;
      }
      if (error instanceof ApiError && error.status === 409 &&
        (error.message === 'price or entitlement changed, request a new quote' || error.message === 'monthly free mailbox allowance exhausted')) {
        void invalidatePurchaseQuery(queryClient, queryKeys.mailPlanes);
        toast.error(text.inbox.generationPriceChanged);
        return;
      }
      toast.error(rejectionMessage(error, text));
    }
  });

  const clearPreviousSelection = useEffectEvent(() => {
    // 关闭回执会保留选箱；直接换人时，即使回执已关也不能继续展示上一用户的邮件。
    if (useAppStore.getState().email) setEmail('');
    showMailboxes();
  });

  useLayoutEffect(() => {
    const cancel = () => {
      setProposal(null);
      pending.current?.controller.abort();
      pending.current = null;
    };
    setReceipt(null);
    reset();
    // 只监听现有登录探针，不另发请求。切换用户时同步作废在途操作，不能等到响应回来再判断。
    const currentUserId = () => queryClient.getQueryData<MeResponse>(queryKeys.me)?.user?.id;
    let userId = currentUserId();
    const unsubscribe = queryClient.getQueryCache().subscribe(({ type, query }) => {
      if (query.queryKey[0] !== queryKeys.me[0] || (type !== 'updated' && type !== 'removed')) return;
      const nextUserId = currentUserId();
      if (nextUserId === userId) return;
      cancel();
      if (userId !== undefined) clearPreviousSelection();
      userId = nextUserId;
      setReceipt(null);
      reset();
    });
    return () => {
      unsubscribe();
      cancel();
    };
  }, [apiKey, page, queryClient, reset]);

  const ttlInvalid = !Number.isInteger(ttlHours) || ttlHours < ttlMin || ttlHours > ttlMax;
  const validationMessage = !rulesIssue && ttlInvalid ? text.inbox.generationTtlInvalid : '';

  useLayoutEffect(() => {
    if (rules?.domain_enabled === false) setProposal(null);
  }, [rules?.domain_enabled]);
  const generate = () => {
    if (rules?.domain_enabled !== true || pending.current || proposal || rulesIssue || !quantity.valid || validationMessage) return;
    const request: GenerationRequest = {
      payload: { terms_version: termsVersions.domain, prefix, domain: domainName, address_type: addressType, subdomain: addressType === 'subdomain' ? subdomain : '' },
      count: quantity.count,
      ttlHours,
      quoteRequired,
      controller: new AbortController()
    };
    setProposal(request);
  };

  const cannotConfirm = rules?.domain_enabled !== true || proposal?.quoteRequired !== quoteRequired || !!rulesIssue || !quantity.valid || !!validationMessage || quantity.count !== proposal?.count ||
    ttlHours !== proposal?.ttlHours || domainName !== proposal?.payload.domain || addressType !== proposal?.payload.address_type ||
    prefix !== proposal?.payload.prefix || (addressType === 'subdomain' && subdomain !== proposal?.payload.subdomain);
  const confirmGeneration = (payment?: Payment) => {
    if (!proposal || pending.current || cannotConfirm || proposal.quoteRequired !== quoteRequired || (!!payment !== quoteRequired)) return;
    // 免费也要明确确认单价；实付为零并不能排除套餐全额抵扣。
    const request = { ...proposal, payload: { ...proposal.payload, ...(payment ?? { expected_unit_cents: 0 }) } };
    setProposal(null);
    pending.current = request;
    setReceipt(null);
    mutate(request, {
      onSettled: () => {
        pending.current = null;
        reset();
      }
    });
  };

  return {
    prefix,
    domainName,
    addressType,
    subdomain,
    quantity,
    rulesIssue,
    options,
    mixedDomain,
    ttlHours,
    ttlMin,
    ttlMax,
    generate,
    proposal,
    cannotConfirm,
    confirmGeneration,
    cancelGeneration: () => setProposal(null),
    isGenerating: isPending,
    validationMessage,
    receipt,
    dismissReceipt: () => setReceipt(null),
    generateButtonRef,
    setPrefix,
    setDomainName,
    setAddressType,
    setSubdomain,
    setTtlHours
  };
}
