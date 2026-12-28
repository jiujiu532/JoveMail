package billing

import (
	"context"
	"crypto/md5" //nolint:gosec // G501: 易支付协议规定使用 MD5 签名
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"
)

// EpayProvider 对接彩虹易支付协议：submit.php 收银跳转 + notify_url GET 回调（MD5 签名）
// + api.php?act=order 拉单对账。协议参数字典序拼串 + 商户密钥后 MD5 小写。
type EpayProvider struct {
	GatewayURL string
	PID        string
	Key        string
	Channel    string
}

func NewEpayProvider(gatewayURL, pid, key, channel string) EpayProvider {
	return EpayProvider{
		GatewayURL: strings.TrimSpace(gatewayURL),
		PID:        strings.TrimSpace(pid),
		Key:        strings.TrimSpace(key),
		Channel:    strings.TrimSpace(channel),
	}
}

func (p EpayProvider) Name() string { return models.PaymentProviderEpay }

func (p EpayProvider) channelOrDefault() string {
	if p.Channel == "" {
		return models.EpayChannelAlipay
	}
	return p.Channel
}

func (p EpayProvider) CreatePayment(order models.Order, req PaymentRequest) (PaymentInitiation, error) {
	if p.GatewayURL == "" || p.PID == "" || p.Key == "" {
		return PaymentInitiation{}, ErrProviderNotConfigured
	}
	params := map[string]string{
		"pid":          p.PID,
		"type":         p.channelOrDefault(),
		"out_trade_no": order.OrderNo,
		"notify_url":   req.NotifyURL,
		"return_url":   req.ReturnURL,
		"name":         req.Subject,
		"money":        FormatCents(order.AmountCents),
	}
	params["sign"] = SignParams(params, p.Key)
	params["sign_type"] = "MD5"

	query := url.Values{}
	for key, value := range params {
		query.Set(key, value)
	}
	gateway := strings.TrimRight(p.GatewayURL, "/")
	return PaymentInitiation{PayURL: gateway + "/submit.php?" + query.Encode()}, nil
}

func (p EpayProvider) VerifyCallback(params map[string]string) (CallbackResult, error) {
	if p.Key == "" {
		return CallbackResult{}, ErrProviderNotConfigured
	}
	sign := strings.TrimSpace(params["sign"])
	if sign == "" || p.PID == "" || params["pid"] != p.PID || !strings.EqualFold(sign, SignParams(params, p.Key)) {
		return CallbackResult{}, ErrInvalidSignature
	}
	if !strings.EqualFold(strings.TrimSpace(params["trade_status"]), "TRADE_SUCCESS") {
		return CallbackResult{Paid: false}, nil
	}
	cents, err := ParseMoneyToCents(params["money"])
	if err != nil {
		return CallbackResult{}, err
	}
	return CallbackResult{
		OrderNo:         strings.TrimSpace(params["out_trade_no"]),
		ProviderTradeNo: strings.TrimSpace(params["trade_no"]),
		AmountCents:     cents,
		Paid:            true,
	}, nil
}

func (p EpayProvider) QueryOrder(order models.Order) (OrderQuery, error) {
	if p.GatewayURL == "" || p.PID == "" || p.Key == "" {
		return OrderQuery{}, ErrProviderNotConfigured
	}
	query := url.Values{}
	query.Set("act", "order")
	query.Set("pid", p.PID)
	query.Set("key", p.Key)
	query.Set("out_trade_no", order.OrderNo)
	endpoint := strings.TrimRight(p.GatewayURL, "/") + "/api.php?" + query.Encode()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		// 请求 URL 携带明文 key，*url.Error 的 Error() 会原样带出；
		// 只向上暴露错误类别，绝不落含 URL 的错误（review F2/H-sec1）。
		return OrderQuery{}, fmt.Errorf("billing: epay query order failed: %s", DescribeQueryError(err))
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		// 请求 URL 携带明文 key，*url.Error 的 Error() 会原样带出；
		// 只向上暴露错误类别，绝不落含 URL 的错误（review F2/H-sec1）。
		return OrderQuery{}, fmt.Errorf("billing: epay query order failed: %s", DescribeQueryError(err))
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return OrderQuery{}, fmt.Errorf("billing: epay query order http %d", resp.StatusCode)
	}
	var payload struct {
		Code        int    `json:"code"`
		Status      string `json:"status"`
		TradeStatus string `json:"trade_status"`
		TradeNo     string `json:"trade_no"`
		OrderNo     string `json:"out_trade_no"`
		PID         string `json:"pid"`
		Money       string `json:"money"`
	}
	if err := decodeJSONBody(resp, &payload); err != nil {
		return OrderQuery{}, err
	}
	if (payload.OrderNo != "" && payload.OrderNo != order.OrderNo) || (payload.PID != "" && payload.PID != p.PID) {
		return OrderQuery{}, errors.New("billing: inconsistent payment reference")
	}
	paid := strings.EqualFold(payload.Status, "TRADE_SUCCESS") ||
		strings.EqualFold(payload.TradeStatus, "TRADE_SUCCESS")
	cents := int64(0)
	if strings.TrimSpace(payload.Money) != "" {
		if parsed, err := ParseMoneyToCents(payload.Money); err == nil {
			cents = parsed
		}
	}
	return OrderQuery{ProviderTradeNo: strings.TrimSpace(payload.TradeNo), AmountCents: cents, Paid: paid}, nil
}

// SignParams 按易支付协议：排除 sign/sign_type/空值后 key 字典序 k=v&... 拼商户密钥取 MD5 小写。
func SignParams(params map[string]string, key string) string {
	filtered := make(map[string]string, len(params))
	for name, value := range params {
		switch name {
		case "sign", "sign_type":
			continue
		}
		if strings.TrimSpace(value) == "" {
			continue
		}
		filtered[name] = value
	}
	names := make([]string, 0, len(filtered))
	for name := range filtered {
		names = append(names, name)
	}
	sortStrings(names)
	pairs := make([]string, 0, len(names))
	for _, name := range names {
		pairs = append(pairs, name+"="+filtered[name])
	}
	sum := md5.Sum([]byte(strings.Join(pairs, "&") + key)) //nolint:gosec // G401: 易支付协议规定使用 MD5 签名
	return hex.EncodeToString(sum[:])
}

// ParseMoneyToCents 解析网关侧十进制金额字符串（如 "9.90"）为分，拒绝负数与超两位小数。
func ParseMoneyToCents(value string) (int64, error) {
	raw := strings.TrimSpace(value)
	if raw == "" {
		return 0, errors.New("billing: empty money value")
	}
	if raw[0] == '-' || raw[0] == '+' {
		return 0, errors.New("billing: signed money value")
	}
	intPart, fracPart := raw, ""
	if dot := strings.Index(raw, "."); dot >= 0 {
		intPart, fracPart = raw[:dot], raw[dot+1:]
	}
	if intPart == "" {
		intPart = "0"
	}
	if len(fracPart) > 2 {
		return 0, errors.New("billing: money value has more than two decimal places")
	}
	whole, err := strconv.ParseUint(intPart, 10, 62)
	if err != nil {
		return 0, errors.New("billing: invalid money value")
	}
	frac := int64(0)
	if fracPart != "" {
		padded := fracPart + "00"[:2-len(fracPart)]
		parsed, err := strconv.ParseUint(padded, 10, 32)
		if err != nil {
			return 0, errors.New("billing: invalid money value")
		}
		frac = int64(parsed)
	}
	if whole > uint64((math.MaxInt64-frac)/100) {
		return 0, errors.New("billing: money value out of range")
	}
	return int64(whole)*100 + frac, nil
}

// FormatCents 把分格式化为网关要求的两位小数金额字符串。
func FormatCents(cents int64) string {
	if cents < 0 {
		cents = 0
	}
	return fmt.Sprintf("%d.%02d", cents/100, cents%100)
}

func sortStrings(values []string) {
	for i := 1; i < len(values); i++ {
		for j := i; j > 0 && values[j] < values[j-1]; j-- {
			values[j], values[j-1] = values[j-1], values[j]
		}
	}
}

// generateOrderNo 生成 JM + UTC 时间戳 + 8 位随机 hex 的订单号。
func generateOrderNo() (string, error) {
	buf := make([]byte, 4)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return "JM" + time.Now().UTC().Format("20060102150405") + strings.ToUpper(hex.EncodeToString(buf)), nil
}

func decodeJSONBody(resp *http.Response, target any) error {
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	if err := json.Unmarshal(body, target); err != nil {
		return fmt.Errorf("billing: epay query response is not json: %w", err)
	}
	return nil
}
