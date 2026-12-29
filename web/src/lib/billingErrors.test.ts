import { describe, expect, it } from 'vitest';
import { ApiError } from '../api';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { VERSION_CONFLICT_CODE } from './openapiClient';
import {
  billingProviderLabel,
  billingReasonLabel,
  billingSettingsErrorMessage,
  checkoutErrorMessage,
  claimErrorMessage,
  EPAY_IN_FLIGHT_ORDERS_CODE,
  isBillingVersionConflictError,
  isEpayInFlightOrdersError,
  isPriceChangedError,
  orderApproveErrorMessage,
  paymentSettingsErrorMessage,
  planSaveErrorMessage
} from './billingErrors';

describe('planSaveErrorMessage', () => {
  it('maps English contract sentences to the current locale', () => {
    expect(planSaveErrorMessage(new Error('code is required'), zhCN)).toBe(zhCN.admin.plans.codeRequired);
    expect(planSaveErrorMessage(new Error('code must be 1-40 characters'), zhCN)).toBe(zhCN.admin.plans.codeRequired);
    expect(planSaveErrorMessage(new Error('plan code already exists'), zhCN)).toBe(zhCN.admin.plans.codeExists);
    expect(planSaveErrorMessage(new Error('quota_json must be a JSON object of string -> integer'), zhCN)).toBe(
      zhCN.admin.plans.quotaJsonInvalid
    );
    expect(planSaveErrorMessage(new Error('quota_json has unknown dimension "nope"'), zhCN)).toBe(
      zhCN.admin.plans.quotaJsonInvalid
    );
    expect(planSaveErrorMessage(new Error('plan code already exists'), enUS)).toBe(enUS.admin.plans.codeExists);
  });

  it('maps 409 VERSION_CONFLICT errors in both Chinese and English', () => {
    const conflictErr = new ApiError('plan changed, reload before saving', 409, {
      httpStatus: 409,
      code: VERSION_CONFLICT_CODE,
      data: { current_version: 5, latest: { id: 1, version: 5 } }
    });
    expect(isBillingVersionConflictError(conflictErr)).toBe(true);
    expect(planSaveErrorMessage(conflictErr, zhCN)).toContain('其他会话更新');
    expect(planSaveErrorMessage(conflictErr, zhCN)).toContain('核对最新基线');
    expect(planSaveErrorMessage(conflictErr, enUS)).toContain('updated by another session');
    expect(planSaveErrorMessage(conflictErr, enUS)).toContain('latest baseline');
  });

  it('falls back without dumping empty toasts', () => {
    expect(planSaveErrorMessage('not an error', zhCN)).toBe(zhCN.admin.plans.saveFailed);
    expect(planSaveErrorMessage(new Error('sql: no such table'), zhCN)).toBe('sql: no such table');
  });
});

describe('billingSettingsErrorMessage & paymentSettingsErrorMessage', () => {
  it('maps VERSION_CONFLICT and EPAY_IN_FLIGHT_ORDERS cleanly in zh and en', () => {
    const conflictErr = new ApiError('billing rules changed, reload before saving', 409, {
      httpStatus: 409,
      code: VERSION_CONFLICT_CODE,
      data: { current_version: 9, latest: { version: 9 } }
    });
    expect(billingSettingsErrorMessage(conflictErr, true)).toContain('核对最新基线');
    expect(billingSettingsErrorMessage(conflictErr, false)).toContain('latest baseline');

    const inFlightErr = new ApiError('cannot modify epay settings with in-flight orders', 409, {
      httpStatus: 409,
      code: EPAY_IN_FLIGHT_ORDERS_CODE,
      data: { in_flight_orders: 3 }
    });
    expect(isEpayInFlightOrdersError(inFlightErr)).toBe(true);
    expect(paymentSettingsErrorMessage(inFlightErr, true)).toContain('3 笔');
    expect(paymentSettingsErrorMessage(inFlightErr, true)).toContain('易支付订单');
    expect(paymentSettingsErrorMessage(inFlightErr, true)).toContain('回调补偿期');
    expect(paymentSettingsErrorMessage(inFlightErr, false)).toContain('3 pending');
    expect(paymentSettingsErrorMessage(inFlightErr, false)).toContain('in flight');
    expect(paymentSettingsErrorMessage(inFlightErr, false)).toContain('late-callback');
  });

  it('maps backend validation messages for rules and payment settings', () => {
    expect(billingSettingsErrorMessage(new Error('invalid price or exchange pack'), true)).toContain('同时为正数或同时为零');
    expect(billingSettingsErrorMessage(new Error('invalid price or exchange pack'), false)).toContain('both be positive or both zero');
    expect(paymentSettingsErrorMessage(new Error('epay_gateway_url must be an http(s) URL'), true)).toContain('HTTP 或 HTTPS');
    expect(paymentSettingsErrorMessage(new Error('unsupported payment channel'), false)).toContain('Alipay or WeChat Pay');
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

  it('maps price/quote changed and expected_cents mismatch errors in zh and en', () => {
    const cases = [
      new Error('price or entitlement changed, request a new quote'),
      new Error('price changed'),
      new Error('quote changed'),
      new Error('expected_cents mismatch: server quote updated')
    ];
    for (const err of cases) {
      expect(isPriceChangedError(err)).toBe(true);
      expect(checkoutErrorMessage(err, zhCN)).toContain('报价已失效');
      expect(checkoutErrorMessage(err, enUS)).toContain('quote is no longer valid');
    }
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
