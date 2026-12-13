import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, ApiError, postJSON, type QuotaUsageItem } from '../../api';
import { useMailPlanes } from '../../hooks/useMailPlanes';
import { notifySuccess } from '../../lib/feedback';
import type { ApiSchema } from '../../lib/openapiClient';
import { queryKeys } from '../../lib/queryKeys';
import { clampPurchasable, walletRemaining } from '../../lib/walletPurchase';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import type { MeResponse } from '../../types';
import type { InboxText } from './types';
import { isConflictError, MAX_GENERATE_EMAIL_CONFLICT_RETRIES } from './utils';

type MailboxGenerationOptions = {
  apiKey: string;
  onGenerated: (kind: 'single' | 'batch') => void;
  showMailboxes: () => void;
};

export type MailboxAddressType = 'root' | 'subdomain';

type GenerateEmailRequest = {
  prefix: string;
  domain: string;
  address_type: MailboxAddressType;
  subdomain: string;
};

type GenerationRequest = {
  payload: GenerateEmailRequest;
  count: number;
  ttlHours: number;
  controller: AbortController;
};

// 无期限时批量接口实际返回 null，生成的可选时间字段只声明了 string。
type PurchaseItem = Pick<ApiSchema<'DomainPurchaseItem'>, 'id' | 'email'> & { expires_at?: string | null };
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
    if (count === 1 && ttlHours === 0) {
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

const DEFAULT_BUY_MIN = 1;
const DEFAULT_BUY_MAX = 20;
const DEFAULT_TTL_MIN = 0;
const DEFAULT_TTL_MAX = 72;

export function useMailboxGeneration({ apiKey, onGenerated, showMailboxes }: MailboxGenerationOptions) {
  const queryClient = useQueryClient();
  const text = useText();
  const page = useAppStore((state) => state.page);
  const setEmail = useAppStore((state) => state.setEmail);
  const planes = useMailPlanes();
  const quotaUsage = useQuery({
    queryKey: queryKeys.quotaUsage,
    queryFn: () => api<QuotaUsageItem[]>('/api/quota/usage'),
    staleTime: 15_000
  });
  const [prefix, setPrefix] = useState('');
  const [domainName, setDomainName] = useState('');
  const [addressType, setAddressType] = useState<MailboxAddressType>('root');
  const [subdomain, setSubdomain] = useState('');
  const [count, setCount] = useState(DEFAULT_BUY_MIN);
  const [ttlHours, setTtlHours] = useState(DEFAULT_TTL_MIN);
  const [receipt, setReceipt] = useState<MailboxReceipt | null>(null);
  const pending = useRef<GenerationRequest | null>(null);
  const generateButtonRef = useRef<HTMLButtonElement | null>(null);

  const buyMin = Math.max(1, planes.data?.domain_buy_min ?? DEFAULT_BUY_MIN);
  const buyMax = Math.max(buyMin, planes.data?.domain_buy_max ?? DEFAULT_BUY_MAX);
  const ttlMin = Math.max(0, planes.data?.domain_ttl_min_hours ?? DEFAULT_TTL_MIN);
  const ttlMax = Math.max(ttlMin, planes.data?.domain_ttl_max_hours ?? DEFAULT_TTL_MAX);
  const holdingRemain = walletRemaining(quotaUsage.data, 'mailboxes_total');
  const dailyRemain = walletRemaining(quotaUsage.data, 'domain_mailbox_daily');
  const maxPurchasable = clampPurchasable(buyMax, holdingRemain, dailyRemain);

  const { mutate, reset, isPending } = useMutation({
    // 回执只保留在本页；请求结束后立即解除对 mutation 结果的引用。
    gcTime: 0,
    networkMode: 'always',
    mutationFn: (request: GenerationRequest) => requestMailboxes(request, apiKey),
    retry: (failureCount, error) => {
      const request = pending.current;
      if (!request || request.count !== 1 || request.ttlHours !== 0 ||
        failureCount >= MAX_GENERATE_EMAIL_CONFLICT_RETRIES || !isConflictError(error)) return false;
      const previous = request.payload.prefix;
      request.payload = { ...request.payload, prefix: '' };
      setPrefix((current) => current === previous ? '' : current);
      return true;
    },
    retryDelay: (failureCount) => Math.min(500 * 2 ** failureCount, 2000),
    onSuccess: (result, request) => {
      if (pending.current !== request) return;
      queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
      queryClient.invalidateQueries({ queryKey: ['mailbox-stats'] });
      queryClient.invalidateQueries({ queryKey: queryKeys.userOnboarding });
      queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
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
      if (pending.current === request && !(error instanceof ApiError && error.quota)) {
        toast.error(rejectionMessage(error, text));
      }
    }
  });

  const clearPreviousSelection = useEffectEvent(() => {
    // 关闭回执会保留选箱；直接换人时，即使回执已关也不能继续展示上一用户的邮件。
    if (useAppStore.getState().email) setEmail('');
    showMailboxes();
  });

  useLayoutEffect(() => {
    const cancel = () => {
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

  const countInvalid = !Number.isInteger(count) || count < buyMin || count > maxPurchasable;
  const ttlInvalid = !Number.isInteger(ttlHours) || ttlHours < ttlMin || ttlHours > ttlMax;
  const validationMessage = countInvalid ? text.inbox.generationCountInvalid : ttlInvalid ? text.inbox.generationTtlInvalid : '';

  const generate = () => {
    if (pending.current || validationMessage) return;
    const request: GenerationRequest = {
      payload: { prefix, domain: domainName, address_type: addressType, subdomain: addressType === 'subdomain' ? subdomain : '' },
      count,
      ttlHours,
      controller: new AbortController()
    };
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
    count,
    ttlHours,
    buyMin,
    buyMax: maxPurchasable,
    ttlMin,
    ttlMax,
    generate,
    isGenerating: isPending,
    validationMessage,
    receipt,
    dismissReceipt: () => setReceipt(null),
    generateButtonRef,
    setPrefix,
    setDomainName,
    setAddressType,
    setSubdomain,
    setCount,
    setTtlHours
  };
}
