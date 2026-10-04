import type { useText } from '../locales';

type Text = ReturnType<typeof useText>;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message.trim() : '';
}

export function planSaveErrorMessage(error: unknown, text: Text) {
  const message = errorMessage(error);
  switch (message) {
    case 'code is required':
    case 'code is too long':
      return text.admin.plans.codeRequired;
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
    default:
      if (message.startsWith('quota_json has unknown dimension') || message.startsWith('quota_json limit for')) {
        return text.admin.plans.quotaJsonInvalid;
      }
      return message || text.admin.plans.saveFailed;
  }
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
