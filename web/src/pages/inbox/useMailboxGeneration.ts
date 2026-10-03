import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON, type QuotaUsageItem } from '../../api';
import { useMailPlanes } from '../../hooks/useMailPlanes';
import { queryKeys } from '../../lib/queryKeys';
import { clampBuyCount, clampPurchasable, walletRemaining } from '../../lib/walletPurchase';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { notifySuccess } from '../../lib/feedback';
import { isConflictError, MAX_GENERATE_EMAIL_CONFLICT_RETRIES } from './utils';

type MailboxGenerationOptions = {
  apiKey: string;
  onGenerated: () => void;
};

export type MailboxAddressType = 'root' | 'subdomain';

type GenerateEmailRequest = {
  prefix: string;
  domain: string;
  address_type: MailboxAddressType;
  subdomain: string;
};

type GenerateEmailResponse = {
  email: string;
  domain_id: number;
  reuse?: boolean;
  address_type?: MailboxAddressType;
  host?: string;
  root_domain?: string;
  subdomain?: string;
};

type DomainPurchaseResponse = {
  items: Array<{ id: number; email: string; expires_at?: string | null }>;
};

const DEFAULT_BUY_MIN = 1;
const DEFAULT_BUY_MAX = 20;
const DEFAULT_TTL_MIN = 0;
const DEFAULT_TTL_MAX = 72;

function clamp(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function useMailboxGeneration({ apiKey, onGenerated }: MailboxGenerationOptions) {
  const queryClient = useQueryClient();
  const text = useText();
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
  const generateRequestRef = useRef<GenerateEmailRequest>({ prefix: '', domain: '', address_type: 'root', subdomain: '' });
  const generateButtonRef = useRef<HTMLButtonElement | null>(null);

  const buyMin = Math.max(1, planes.data?.domain_buy_min ?? DEFAULT_BUY_MIN);
  const buyMax = Math.max(buyMin, planes.data?.domain_buy_max ?? DEFAULT_BUY_MAX);
  const ttlMin = Math.max(0, planes.data?.domain_ttl_min_hours ?? DEFAULT_TTL_MIN);
  const ttlMax = Math.max(ttlMin, planes.data?.domain_ttl_max_hours ?? DEFAULT_TTL_MAX);
  const holdingRemain = walletRemaining(quotaUsage.data, 'mailboxes_total');
  const dailyRemain = walletRemaining(quotaUsage.data, 'domain_mailbox_daily');
  const maxPurchasable = clampPurchasable(buyMax, holdingRemain, dailyRemain);

  const applyGenerated = (email: string, reuse?: boolean) => {
    setEmail(email);
    onGenerated();
    queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
    queryClient.invalidateQueries({ queryKey: ['mailbox-stats'] });
    queryClient.invalidateQueries({ queryKey: ['user-onboarding'] });
    queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
    notifySuccess(reuse ? text.inbox.emailReuse : text.toast.emailGenerated, { origin: generateButtonRef.current });
  };

  const generate = useMutation({
    mutationFn: async () => {
      const payload: GenerateEmailRequest = generateRequestRef.current;
      const nextCount = clampBuyCount(count, buyMin, maxPurchasable);
      const nextTTL = clamp(ttlHours, ttlMin, ttlMax);
      if (nextCount === 1 && nextTTL === 0) {
        return postJSON<GenerateEmailResponse>('/api/generate-email', payload, { apiKey });
      }
      const result = await postJSON<DomainPurchaseResponse>('/api/domain-catalog/purchase', {
        ...payload,
        count: nextCount,
        ttl_hours: nextTTL
      }, { apiKey });
      const first = result.items[0];
      if (!first?.email) {
        throw new Error(text.toast.emailGenerated);
      }
      return {
        email: first.email,
        domain_id: 0,
        reuse: false
      } satisfies GenerateEmailResponse;
    },
    onMutate: () => {
      generateRequestRef.current = { prefix, domain: domainName, address_type: addressType, subdomain: addressType === 'subdomain' ? subdomain : '' };
    },
    retry: (failureCount, error) => {
      if (!isConflictError(error) || failureCount >= MAX_GENERATE_EMAIL_CONFLICT_RETRIES) return false;
      generateRequestRef.current = { ...generateRequestRef.current, prefix: '' };
      setPrefix('');
      return true;
    },
    retryDelay: (failureCount) => Math.min(500 * 2 ** failureCount, 2000),
    onSuccess: (data) => applyGenerated(data.email, data.reuse),
    onError: (error) => toast.error(error.message)
  });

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
    generateButtonRef,
    setPrefix,
    setDomainName,
    setAddressType,
    setSubdomain,
    setCount: (value: number) => setCount(clampBuyCount(value, buyMin, maxPurchasable)),
    setTtlHours: (value: number) => setTtlHours(clamp(value, ttlMin, ttlMax))
  };
}
