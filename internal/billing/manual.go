package billing

import (
	"jovemail/internal/models"
)

// ManualProvider 人工核销通道：无网关、无回调，信任锚是 admin 审批动作。
type ManualProvider struct {
	ClaimNote string
}

func NewManualProvider(claimNote string) ManualProvider {
	return ManualProvider{ClaimNote: claimNote}
}

func (p ManualProvider) Name() string { return models.PaymentProviderManual }

func (p ManualProvider) CreatePayment(order models.Order, req PaymentRequest) (PaymentInitiation, error) {
	return PaymentInitiation{Instructions: p.ClaimNote}, nil
}

func (p ManualProvider) VerifyCallback(params map[string]string) (CallbackResult, error) {
	return CallbackResult{}, ErrCallbackUnsupported
}

func (p ManualProvider) QueryOrder(order models.Order) (OrderQuery, error) {
	return OrderQuery{}, ErrQueryUnsupported
}
