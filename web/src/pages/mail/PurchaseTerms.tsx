import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { ConfirmModal } from '../../components/shared';
import { termsVersions } from '../../features/billing/contracts';
import { useAppStore } from '../../store';

type Category = keyof typeof termsVersions;

function termsText(category: Category, zh: boolean) {
  if (category === 'inventory') {
    return zh
      ? '邮箱归站点所有，站长和获授权的库存管理员可读取、修改和删除邮件。仅可查看本次租期内的来信。到期收回并保留邮件，不续租。停供后上游收信可能中断，请勿用于长期找回账号。'
      : 'The site owns this mailbox. Its owner and authorized inventory admins can read, change and delete mail. Only mail received during this lease is visible to you. The site keeps mail after expiry. There is no renewal. Delivery may stop if supply ends. Avoid long-term account recovery use.';
  }
  return zh
    ? '公共域名和私有域名下的邮箱都归你个人使用，站长和管理员无权代读或代改。停供可能影响新信，已存邮件按原权限和保留期处理。邮箱到期将释放地址并删除邮件和附件。复用原地址不延长有效期。'
    : 'Only you manage mail on public and private domains. Administrators have no mailbox access. If supply ends, delivery may stop and existing retention rules still apply. Expiry releases the address and deletes mail and attachments. Reuse does not extend the term.';
}

export function PurchaseTermsDialog({ category, count, hours, disabled, pendingQuote, children, onCancel, onAccept }: {
  children?: React.ReactNode;
  pendingQuote?: boolean;
  category: Category;
  count: number;
  hours?: number;
  disabled: boolean;
  onCancel: () => void;
  onAccept: () => void;
}) {
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const accepted = useRef(false);
  const title = category === 'domain'
    ? (zh ? '域名邮箱使用协议' : 'Domain mailbox terms')
    : (zh ? '站内高级邮箱租用协议' : 'Inventory mailbox lease terms');
  const term = hours != null && hours > 0 ? (zh ? `${hours} 小时` : `${hours} h`)
    : category === 'domain' ? (zh ? '无指定到期时间' : 'No specified expiry') : (zh ? '租期待核实' : 'Lease duration unavailable');
  return (
    <ConfirmModal open title={title} description={termsText(category, zh)} onCancel={onCancel}
      confirmText={zh ? '同意并申请' : 'Accept and request'} confirmDisabled={disabled || pendingQuote}
      onConfirm={() => {
        if (accepted.current || disabled || pendingQuote) return;
        accepted.current = true;
        onAccept();
      }}>
      <p className="mb-4 text-sm font-medium">{zh ? `本次 ${count} 个邮箱` : `Mailboxes requested · ${count}`} · {term}</p>
      {children}
      {disabled && <p role="alert" className="field-error mb-4">{zh ? '申请条件已变，请取消后重新核对。' : 'Request conditions changed. Cancel and review again.'}</p>}
    </ConfirmModal>
  );
}

type Consent = { category: Category; version: string; accepted: boolean; accepted_at?: string };
const path = '/api/user/purchase-consents';

export function AutomationPurchaseConsent({ userId }: { userId: number }) {
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const [expanded, setExpanded] = useState(false);
  const queryClient = useQueryClient();
  const queryKey = ['purchase-consents', userId] as const;
  const consents = useQuery({
    queryKey,
    queryFn: () => api<{ items: Consent[] }>(path),
    enabled: expanded,
    retry: false
  });
  const update = useMutation({
    mutationFn: (accepted: boolean) => api<Consent>(`${path}/domain`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: termsVersions.domain, accepted })
    }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    retry: false
  });
  const current = consents.data?.items.find((item) => item.category === 'domain');
  const valid = current?.version === termsVersions.domain && typeof current.accepted === 'boolean';
  return (
    <details className="py-2 text-sm" onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{zh ? 'API 新建域名邮箱协议' : 'API domain mailbox terms'}</summary>
      <div className="grid max-w-2xl gap-2 py-3">
        <p>{termsText('domain', zh)}</p>
        <p className="text-[var(--muted)]">{zh ? '对本人账号下获准建箱的密钥生效。付款另行授权。撤销不影响已有邮箱。协议变更后需重新确认。' : 'Applies to your keys with mailbox creation access. Payment needs separate permission. Revoking preserves existing mailboxes. Changed terms require confirmation.'}</p>
        {consents.isLoading ? <span role="status">{zh ? '正在核对…' : 'Checking…'}</span>
          : consents.isError || !valid ? (
            <div role="alert">{zh ? '无法核对当前版本，请刷新页面。' : 'Could not verify the current terms. Reload the page.'}</div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <span role="status">{current.accepted ? (zh ? '已预确认' : 'Accepted') : (zh ? '尚未确认' : 'Not accepted')} · {current.version}</span>
              <button className="btn-secondary" type="button" disabled={update.isPending || consents.isFetching}
                onClick={() => update.mutate(!current.accepted)}>
                {current.accepted ? (zh ? '撤销预确认' : 'Revoke consent') : (zh ? '本人已阅读并同意' : 'I have read and agree')}
              </button>
            </div>
          )}
        {update.isError && <p role="alert" className="field-error">{zh ? '保存结果未确认，请刷新后核对。' : 'Could not confirm the change. Refresh to check.'}</p>}
      </div>
    </details>
  );
}
