import { describe, expect, it } from 'vitest';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import {
  billingProviderLabel,
  billingReasonLabel,
  checkoutErrorMessage,
  claimErrorMessage,
  orderApproveErrorMessage,
  planSaveErrorMessage
} from './billingErrors';

describe('planSaveErrorMessage', () => {
  it('maps English contract sentences to the current locale', () => {
    expect(planSaveErrorMessage(new Error('code is required'), zhCN)).toBe(zhCN.admin.plans.codeRequired);
    expect(planSaveErrorMessage(new Error('plan code already exists'), zhCN)).toBe(zhCN.admin.plans.codeExists);
    expect(planSaveErrorMessage(new Error('quota_json must be a JSON object of string -> integer'), zhCN)).toBe(
      zhCN.admin.plans.quotaJsonInvalid
    );
    expect(planSaveErrorMessage(new Error('quota_json has unknown dimension "nope"'), zhCN)).toBe(
      zhCN.admin.plans.quotaJsonInvalid
    );
    expect(planSaveErrorMessage(new Error('plan code already exists'), enUS)).toBe(enUS.admin.plans.codeExists);
  });

  it('falls back without dumping empty toasts', () => {
    expect(planSaveErrorMessage('not an error', zhCN)).toBe(zhCN.admin.plans.saveFailed);
    expect(planSaveErrorMessage(new Error('sql: no such table'), zhCN)).toBe('sql: no such table');
  });
});

describe('orderApproveErrorMessage', () => {
  it('maps manual review conflicts', () => {
    expect(orderApproveErrorMessage(new Error('order is not awaiting manual review'), zhCN)).toBe(
      zhCN.admin.orders.notAwaitingReview
    );
    expect(orderApproveErrorMessage(new Error('order not found'), enUS)).toBe(enUS.admin.orders.notFound);
  });
});

describe('checkoutErrorMessage', () => {
  it('maps checkout contract sentences instead of dumping them', () => {
    expect(checkoutErrorMessage(new Error('plan is not purchasable'), zhCN)).toBe(zhCN.pricing.planNotPurchasable);
    expect(checkoutErrorMessage(new Error('duration must be monthly, quarterly or yearly'), zhCN)).toBe(
      zhCN.pricing.durationInvalid
    );
    expect(checkoutErrorMessage(new Error('payment provider is not available'), enUS)).toBe(
      enUS.pricing.providerUnavailable
    );
  });
});

describe('claimErrorMessage', () => {
  it('does not reuse checkoutFailed for claim failures', () => {
    expect(claimErrorMessage(new Error('order_no and note are required'), zhCN)).toBe(zhCN.billing.claimRequired);
    expect(claimErrorMessage(new Error('order is not awaiting payment'), zhCN)).toBe(zhCN.billing.notAwaitingPayment);
    expect(claimErrorMessage(new Error('note is too long'), enUS)).toBe(enUS.billing.noteTooLong);
    expect(claimErrorMessage('not an error', zhCN)).toBe(zhCN.billing.claimFailed);
    expect(claimErrorMessage('not an error', zhCN)).not.toBe(zhCN.pricing.checkoutFailed);
  });
});

describe('billing labels', () => {
  it('maps provider and ledger reason keys', () => {
    expect(billingProviderLabel('epay', zhCN)).toBe(zhCN.billing.providerLabels.epay);
    expect(billingProviderLabel('manual', zhCN)).toBe(zhCN.billing.providerLabels.manual);
    expect(billingReasonLabel('order_paid', zhCN)).toBe(zhCN.billing.reasonLabels.order_paid);
    expect(billingReasonLabel('cdk_redeem', enUS)).toBe(enUS.billing.reasonLabels.cdk_redeem);
    expect(billingProviderLabel('unknown', zhCN)).toBe('unknown');
  });
});
