package billing

import (
	"errors"

	"jovemail/internal/models"
)

// SecretOpener 解封通道密钥（internal/secret.Cipher 满足该接口）。
type SecretOpener interface {
	Open(payload string) (string, error)
}

var (
	ErrInvalidSignature      = errors.New("billing: callback signature verification failed")
	ErrCallbackUnsupported   = errors.New("billing: provider does not accept callbacks")
	ErrQueryUnsupported      = errors.New("billing: provider does not support order queries")
	ErrUnknownDuration       = errors.New("billing: unknown order duration")
	ErrProviderNotConfigured = errors.New("billing: provider is not configured")
)

// PaymentRequest 携带建单所需的网关侧回调/回跳地址与商品标题。
type PaymentRequest struct {
	NotifyURL string
	ReturnURL string
	Subject   string
}

// PaymentInitiation 是建单结果：epay 返回收银跳转 URL，manual 返回指引文案。
type PaymentInitiation struct {
	PayURL       string
	Instructions string
}

// CallbackResult 是验签后的回调事实。Paid=false 表示网关明确报非成功态。
type CallbackResult struct {
	OrderNo         string
	ProviderTradeNo string
	AmountCents     int64
	Paid            bool
}

// OrderQuery 是对账拉单结果。AmountCents<=0 表示网关未回传金额（跳过金额比对）。
type OrderQuery struct {
	ProviderTradeNo string
	AmountCents     int64
	Paid            bool
}

// PaymentProvider 是通道无关的支付策略。金额只出自服务端订单，回调金额仅做比对。
type PaymentProvider interface {
	Name() string
	CreatePayment(order models.Order, req PaymentRequest) (PaymentInitiation, error)
	VerifyCallback(params map[string]string) (CallbackResult, error)
	QueryOrder(order models.Order) (OrderQuery, error)
}

// Registry 按名字索引可用通道。
type Registry struct {
	providers map[string]PaymentProvider
}

func NewRegistry() *Registry {
	return &Registry{providers: map[string]PaymentProvider{}}
}

func (r *Registry) Register(provider PaymentProvider) {
	if r == nil || provider == nil {
		return
	}
	r.providers[provider.Name()] = provider
}

func (r *Registry) Get(name string) (PaymentProvider, bool) {
	if r == nil {
		return nil, false
	}
	provider, ok := r.providers[name]
	return provider, ok
}

func (r *Registry) Names() []string {
	if r == nil {
		return nil
	}
	names := make([]string, 0, len(r.providers))
	for name := range r.providers {
		names = append(names, name)
	}
	return names
}
