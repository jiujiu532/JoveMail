import { ApiError } from '../api';
import { isVersionConflictError, VERSION_CONFLICT_CODE } from './openapiClient';
import type { useText } from '../locales';

type Text = ReturnType<typeof useText>;

export const EPAY_IN_FLIGHT_ORDERS_CODE = 'EPAY_IN_FLIGHT_ORDERS';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.trim() : '';
}

function errorCode(error: unknown): string {
  if (error instanceof ApiError && typeof error.code === 'string') {
    return error.code.trim().toUpperCase();
  }
  if (error && typeof error === 'object' && 'code' in error) {
    const raw = (error as { code?: unknown }).code;
    if (typeof raw === 'string') return raw.trim().toUpperCase();
  }
  return '';
}

function isChineseText(text: Text): boolean {
  return /[\u4e00-\u9fff]/.test(text.admin.plans.saveFailed);
}

/** 判断异常是否为配置/套餐保存时的 409 VERSION_CONFLICT 冲突。 */
export function isBillingVersionConflictError(error: unknown): boolean {
  if (isVersionConflictError(error)) return true;
  if (errorCode(error) === VERSION_CONFLICT_CODE) return true;
  const lower = errorMessage(error).toLowerCase();
  return (
    lower.includes('version conflict') ||
    lower.includes('changed, reload before saving')
  );
}

/** 判断异常是否为存在在途/回调补偿期易支付订单导致的 409 EPAY_IN_FLIGHT_ORDERS 拦截。 */
export function isEpayInFlightOrdersError(error: unknown): boolean {
  if (errorCode(error) === EPAY_IN_FLIGHT_ORDERS_CODE) return true;
  const message = errorMessage(error);
  const lower = message.toLowerCase();
  return (
    message.includes(EPAY_IN_FLIGHT_ORDERS_CODE) ||
    lower.includes('epay_in_flight_orders') ||
    /in[-_ ]?flight.*epay|epay.*in[-_ ]?flight|pending.*epay.*order/i.test(message)
  );
}

/** 判断异常是否为调价或权益变更导致的报价失效 / expected_cents 不一致错误。 */
export function isPriceChangedError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === 'PRICE_CHANGED' || code === 'QUOTE_CHANGED' || code === 'EXPECTED_CENTS_MISMATCH') {
    return true;
  }
  const lower = errorMessage(error).toLowerCase();
  return (
    lower.includes('price or entitlement changed') ||
    lower.includes('price changed') ||
    lower.includes('quote changed') ||
    lower.includes('expected_cents')
  );
}

function versionConflictCopy(isZh: boolean, target: 'plan' | 'settings'): string {
  if (target === 'plan') {
    return isZh
      ? '套餐已被其他会话更新，草稿已保留。请核对最新基线后再重新保存。'
      : 'Plan was updated by another session. Your draft is preserved—review the latest baseline and save again.';
  }
  return isZh
    ? '配置已被其他会话更新，草稿已保留。请核对最新基线后再重新保存。'
    : 'Settings were updated by another session. Your draft is preserved—review the latest baseline and save again.';
}

function readInFlightOrderCount(error: unknown): number | null {
  const data =
    error instanceof ApiError
      ? error.data
      : error && typeof error === 'object' && 'data' in error
        ? (error as { data?: unknown }).data
        : null;
  if (!data || typeof data !== 'object' || !('in_flight_orders' in data)) return null;
  const raw = (data as { in_flight_orders?: unknown }).in_flight_orders;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null;
}

function epayInFlightCopy(isZh: boolean, error?: unknown): string {
  const count = readInFlightOrderCount(error);
  if (count !== null) {
    return isZh
      ? `当前存在 ${count} 笔待支付或回调补偿期内的易支付订单，暂不能切换易支付商户、密钥或渠道，请待在途订单结清后再修改。`
      : `Cannot change EPay merchant, key, or channel while ${count} pending or late-callback EPay order(s) are in flight. Wait for them to settle first.`;
  }
  return isZh
    ? '当前存在待支付或回调补偿期内的易支付订单，暂不能切换易支付商户、密钥或渠道，请待在途订单结清后再修改。'
    : 'Cannot change EPay merchant, key, or channel while pending or late-callback EPay orders are in flight. Wait for them to settle first.';
}

function priceChangedCopy(isZh: boolean): string {
  return isZh
    ? '价格或套餐权益已更新，当前报价已失效，请刷新最新报价并重新确认。'
    : 'Price or entitlement changed and the previous quote is no longer valid. Refresh the latest quote and confirm again.';
}

export function planSaveErrorMessage(error: unknown, text: Text) {
  const isZh = isChineseText(text);
  if (isBillingVersionConflictError(error)) {
    return versionConflictCopy(isZh, 'plan');
  }
  const message = errorMessage(error);
  switch (message) {
    case 'code is required':
    case 'code is too long':
    case 'code must be 1-40 characters':
      return text.admin.plans.codeRequired;
    case 'built-in plan code cannot be changed':
      return isZh
        ? '内置套餐标识（free / plus）不可修改'
        : 'Built-in plan codes (free / plus) cannot be changed';
    case 'plan code already exists':
      return text.admin.plans.codeExists;
    case 'quota_json must be a JSON object of string -> integer':
      return text.admin.plans.quotaJsonInvalid;
    case 'tagline is too long':
      return text.admin.plans.taglineTooLong;
    case 'invalid json':
      return text.admin.plans.invalidJSON;
    case 'plan not found':
      return text.admin.plans.notFound;
    case 'invalid id':
      return text.admin.plans.invalidID;
    case 'duration_days must be zero or greater':
    case 'plan prices must be zero or greater':
      return text.admin.plans.priceInvalid;
    case 'restored_from_version must reference an existing version':
      return isZh
        ? '历史恢复来源版本号无效，请重新选择版本后再试'
        : 'Invalid restored history version. Re-select a valid version and try again.';
    default:
      if (message.startsWith('quota_json has unknown dimension') || message.startsWith('quota_json limit for')) {
        return text.admin.plans.quotaJsonInvalid;
      }
      return message || text.admin.plans.saveFailed;
  }
}

export function billingSettingsErrorMessage(error: unknown, isZh: boolean): string {
  if (isBillingVersionConflictError(error)) {
    return versionConflictCopy(isZh, 'settings');
  }
  if (isEpayInFlightOrdersError(error)) {
    return epayInFlightCopy(isZh, error);
  }
  if (isPriceChangedError(error)) {
    return priceChangedCopy(isZh);
  }
  const message = errorMessage(error);
  switch (message) {
    case 'invalid price or exchange pack':
      return isZh
        ? '价格须为非负金额，次数包价格与次数须同时为正数或同时为零。'
        : 'Prices must be non-negative, and pack price and calls must both be positive or both zero.';
    case 'expected_version must be a positive integer':
      return isZh
        ? '配置版本信息缺失，请刷新页面后重试。'
        : 'Missing configuration version. Refresh the page and try again.';
    case 'epay_gateway_url must be an http(s) URL':
      return isZh
        ? '易支付网关地址须为有效的 HTTP 或 HTTPS URL。'
        : 'EPay gateway URL must be a valid HTTP or HTTPS URL.';
    case 'unsupported payment channel':
      return isZh
        ? '不支持的易支付渠道，请选择支付宝或微信支付。'
        : 'Unsupported payment channel. Choose Alipay or WeChat Pay.';
    case 'epay_key cannot be set and cleared simultaneously':
      return isZh
        ? '不能同时替换和清空易支付密钥，请只选择其中一项。'
        : 'Cannot replace and clear the EPay key at the same time.';
    case 'secret encryption is unavailable':
      return isZh
        ? '服务端密钥加密服务不可用，暂不能保存新密钥。'
        : 'Server secret encryption is unavailable; cannot save a new key right now.';
    default:
      return message || (isZh ? '保存配置失败，草稿已保留，请稍后重试。' : 'Failed to save settings; your draft has been preserved.');
  }
}

export function paymentSettingsErrorMessage(error: unknown, isZh: boolean): string {
  return billingSettingsErrorMessage(error, isZh);
}

export function orderApproveErrorMessage(error: unknown, text: Text) {
  const message = errorMessage(error);
  switch (message) {
    case 'invalid id':
      return text.admin.orders.invalidID;
    case 'order not found':
      return text.admin.orders.notFound;
    case 'order is not awaiting manual review':
      return text.admin.orders.notAwaitingReview;
    default:
      return message || text.admin.orders.approveFailed;
  }
}

export function checkoutErrorMessage(error: unknown, text: Text) {
  const isZh = isChineseText(text);
  if (isPriceChangedError(error)) {
    return priceChangedCopy(isZh);
  }
  if (isEpayInFlightOrdersError(error)) {
    return epayInFlightCopy(isZh, error);
  }
  const message = errorMessage(error);
  switch (message) {
    case 'duration must be monthly, quarterly or yearly':
      return text.pricing.durationInvalid;
    case 'plan not found':
      return text.pricing.planNotFound;
    case 'plan is not available':
      return text.pricing.planNotAvailable;
    case 'plan is not purchasable':
      return text.pricing.planNotPurchasable;
    case 'payment provider is not available':
      return text.pricing.providerUnavailable;
    case 'unsupported payment provider':
      return text.pricing.unsupportedProvider;
    case 'invalid json':
      return text.pricing.invalidJSON;
    default:
      return message || text.pricing.checkoutFailed;
  }
}

export function claimErrorMessage(error: unknown, text: Text) {
  const message = errorMessage(error);
  switch (message) {
    case 'order_no and note are required':
      return text.billing.claimRequired;
    case 'note is too long':
      return text.billing.noteTooLong;
    case 'order not found':
      return text.billing.orderNotFound;
    case 'order is not awaiting payment':
      return text.billing.notAwaitingPayment;
    case 'invalid json':
      return text.billing.invalidJSON;
    default:
      return message || text.billing.claimFailed;
  }
}

export function billingProviderLabel(provider: string, text: Text) {
  return text.billing.providerLabels[provider] || provider;
}

export function billingReasonLabel(reason: string, text: Text) {
  return text.billing.reasonLabels[reason] || reason;
}
