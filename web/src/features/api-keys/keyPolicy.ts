import { parseCents, yuan, type KeyPolicy } from '../billing/contracts';
import type { APIKey } from './types';

export function keyDraft(key?: APIKey) {
  return {
    wallet: key?.allow_api_wallet === true,
    auto: key?.auto_exchange === true,
    daily: key?.exchange_daily_cents ? yuan(key.exchange_daily_cents) : '',
    monthly: key?.exchange_monthly_cents ? yuan(key.exchange_monthly_cents) : '',
    mailbox: key?.batch_task_id == null && key?.allow_mailbox_spend === true
  };
}

export type Draft = ReturnType<typeof keyDraft>;

export function keyPolicy(draft: Draft): KeyPolicy | null {
  const daily = draft.auto ? parseCents(draft.daily) : 0;
  const monthly = draft.auto ? parseCents(draft.monthly) : 0;
  if (daily == null || monthly == null || (draft.auto && (!draft.wallet || !daily || !monthly))) return null;
  return {
    allow_api_wallet: draft.wallet,
    auto_exchange: draft.auto,
    exchange_daily_cents: daily,
    exchange_monthly_cents: monthly,
    allow_mailbox_spend: draft.mailbox
  };
}
