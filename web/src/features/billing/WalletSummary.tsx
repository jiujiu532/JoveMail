import { useState } from 'react';
import { useIsMutating } from '@tanstack/react-query';
import { ArrowLeftRight, Gift, Sparkles, Wallet as WalletIcon } from 'lucide-react';
import { InfoTip } from '../../components/shared';
import { Button } from '../../components/ui';
import { useAppStore } from '../../store';
import { money, type Payment, type Wallet } from './contracts';
import { PaymentDialog } from './PaymentDialog';

export function WalletSummary({ wallet, refreshing, onOrders }: {
  wallet?: Wallet;
  refreshing: boolean;
  onOrders: (orderNo?: string) => void;
}) {
  const language = useAppStore(s => s.language);
  const setPage = useAppStore(s => s.setPage);
  const en = language === 'en-US';
  const [payment, setPayment] = useState<Payment | null>(null);
  const busy = useIsMutating({ mutationKey: ['billing-payment'] }) > 0 || payment != null || refreshing;
  const pack = wallet && wallet.api_pack_cents > 0 && wallet.api_pack_calls > 0;
  const plan = wallet?.effective_plan;
  const date = (time: string) => new Date(time).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' });
  const walletDisclaimer = en
    ? 'Plan payments do not add wallet credit. Contact support about disputed payments or external refunds.'
    : '购买套餐的实付金额不计入余额。支付争议或外部充值退款请联系站长。';

  return (
    <section className="billing-kpi-grid" aria-label={en ? 'Financial overview' : '财务概览'}>
      <article className="billing-kpi-card billing-kpi-card-primary">
        <div className="billing-kpi-top">
          <div className="billing-kpi-title-wrap">
            <span className="billing-kpi-icon billing-kpi-icon-primary"><WalletIcon size={16} /></span>
            <span className="billing-kpi-label">{en ? 'Wallet balance' : '货币余额'}</span>
            <InfoTip wide label={en ? 'Wallet balance notes' : '货币余额说明'} text={walletDisclaimer} />
          </div>
          <div className="billing-kpi-actions">
            {wallet && wallet.topup_cents > 0 && (
              <Button size="sm" disabled={busy} onClick={() => setPayment({ kind: 'topup', cents: wallet.topup_cents })}>
                {en ? 'Top up ' : '充值 '}{money(wallet.topup_cents)}
              </Button>
            )}
            <Button size="sm" variant="secondary" leadingIcon={<Gift size={14} />} onClick={() => setPage('redeem')}>
              {en ? 'Redeem code' : '兑换码'}
            </Button>
          </div>
        </div>
        <strong className="billing-kpi-value">{wallet ? money(wallet.balance_cents) : '—'}</strong>
        <div className="billing-kpi-footer">
          <p className="billing-kpi-meta">
            {wallet && wallet.topup_cents > 0
              ? (en ? 'Supports fixed top-ups and CDK codes' : '支持固定面额充值与兑换码入账')
              : (en ? 'Usable for wallet purchases and call exchanges' : '可用于余额消费与按需兑换')}
          </p>
        </div>
      </article>

      <article className="billing-kpi-card">
        <div className="billing-kpi-top">
          <div className="billing-kpi-title-wrap">
            <span className="billing-kpi-icon"><ArrowLeftRight size={16} /></span>
            <span className="billing-kpi-label">{en ? 'API calls balance' : 'API 次数余额'}</span>
          </div>
          {pack && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !wallet.exchange_available || wallet.balance_cents < wallet.api_pack_cents}
              onClick={() => setPayment({ kind: 'exchange', cents: wallet.api_pack_cents, calls: wallet.api_pack_calls })}
            >
              {en ? 'Exchange' : '手动兑换'}
            </Button>
          )}
        </div>
        <strong className="billing-kpi-value">{wallet ? wallet.api_calls.toLocaleString(language) : '—'}</strong>
        <div className="billing-kpi-footer">
          {wallet && (
            <p className="billing-kpi-meta" role="status">
              {pack ? (
                <>
                  {money(wallet.api_pack_cents)} → {wallet.api_pack_calls.toLocaleString(language)} {en ? 'calls per pack' : '次 / 包'}
                  {!wallet.exchange_available && <span className="text-[var(--bad)]">{en ? ' · Insufficient balance' : ' · 余额不足'}</span>}
                </>
              ) : (en ? 'Exchange is currently off' : '本站暂未开放兑换')}
            </p>
          )}
          <button type="button" className="billing-kpi-link" onClick={() => setPage('api-keys')}>
            {en ? 'Manage key permissions and budgets' : '管理密钥授权与兑换预算'}
          </button>
        </div>
      </article>

      <article className="billing-kpi-card">
        <div className="billing-kpi-top">
          <div className="billing-kpi-title-wrap">
            <span className="billing-kpi-icon"><Sparkles size={16} /></span>
            <span className="billing-kpi-label">{en ? 'Active plan' : '当前生效套餐'}</span>
          </div>
          <Button size="sm" variant="secondary" onClick={() => setPage('pricing')}>
            {en ? 'View plans' : '查看套餐'}
          </Button>
        </div>
        <strong className="billing-kpi-value billing-kpi-plan-name">{plan?.name || plan?.code || '—'}</strong>
        <div className="billing-kpi-footer">
          {wallet?.plan_expires_at && (
            <p className="billing-kpi-meta">{en ? 'Expires ' : '有效至 '}{date(wallet.plan_expires_at)}</p>
          )}
          {wallet?.domain_free_remaining != null && (
            <p className="billing-kpi-meta">
              {en ? 'Free public addresses left this month ' : '公共域名本月免费建箱剩余 '}
              <strong>{wallet.domain_free_remaining}</strong>
              {wallet.domain_free_reset_at && <span> · {en ? 'Resets ' : '重置 '}{date(wallet.domain_free_reset_at)}</span>}
            </p>
          )}
        </div>
      </article>

      {payment && (
        <PaymentDialog
          item={payment}
          onClose={() => setPayment(null)}
          onOrders={no => {
            setPayment(null);
            onOrders(no);
          }}
        />
      )}
    </section>
  );
}
