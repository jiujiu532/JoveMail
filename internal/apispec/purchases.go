package apispec

import "net/http"

// 仅把稳定的计费自动化辅助端点发布到公开契约。会话购箱协议和后台核销
// 仍由 Gin 路由提供，按项目约定留在控制台内部，不进入公开文档。
func purchaseOperations() []Operation {
	return []Operation{
		{ID: "exchangeWalletCalls", Method: http.MethodPost, Path: "/api/billing/exchange", Tags: []string{TagWebSession}, Auth: AuthSession, Summary: "手动兑换 API 次数", Description: "按站点当前报价把余额兑换为账号共享次数。相同操作重试使用相同请求编号。", RequestBody: &RequestBody{Required: true, SchemaName: "ExchangeCalls"}, Responses: okResponses("EnvelopeExchangeCalls")},
		{ID: "quoteDomainPurchase", Method: http.MethodPost, Path: "/api/billing/domain-quote", Tags: []string{TagWebSession}, Auth: AuthSession, Summary: "查看整单域名邮箱报价", Description: "返回持有与每日余量、自然月抵扣及待支付金额，提交时服务端重新核算。", RequestBody: &RequestBody{Required: true, SchemaName: "DomainPurchaseRequest"}, Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "整单报价", SchemaName: "EnvelopeDomainQuote"},
			{Status: http.StatusConflict, Description: "供给、申请范围或套餐抵扣条件不满足，请重新核对", SchemaName: "ErrorEnvelope"},
		}},
	}
}

func addPurchaseSchemas(out map[string]Schema) {
	s, n, b := stringSchema(""), integerSchema("int64"), boolSchema()
	out["PurchaseConsentInput"] = objectSchema([]string{"version", "accepted"}, map[string]any{"version": s, "accepted": b})
	out["PurchaseConsent"] = objectSchema([]string{"category", "version", "accepted"}, map[string]any{"category": s, "version": s, "accepted": b, "accepted_at": stringSchema("date-time")})
	out["EnvelopePurchaseConsent"] = envelopeSchema(schemaRef("PurchaseConsent"))
	out["EnvelopePurchaseConsents"] = envelopeSchema(objectSchema([]string{"items"}, map[string]any{"items": arraySchema(schemaRef("PurchaseConsent"))}))
	out["ExchangeCalls"] = objectSchema([]string{"request_id", "expected_cents", "expected_calls"}, map[string]any{"request_id": s, "expected_cents": n, "expected_calls": n})
	out["EnvelopeExchangeCalls"] = envelopeSchema(objectSchema([]string{"operation_id", "request_id", "amount_cents", "calls"}, map[string]any{"operation_id": n, "request_id": s, "amount_cents": n, "calls": n}))
	out["RejectManualOrder"] = objectSchema([]string{"reason"}, map[string]any{"reason": Schema{"type": "string", "maxLength": 240}})
	out["EnvelopeDomainQuote"] = envelopeSchema(objectSchema([]string{"payment_mode", "public_domain", "count", "ttl_hours", "holding_remaining", "daily_remaining", "free_remaining", "covered", "paid_units", "unit_cents", "amount_cents", "reset_at"}, map[string]any{"payment_mode": s, "public_domain": b, "count": n, "ttl_hours": n, "holding_remaining": n, "daily_remaining": n, "free_remaining": n, "covered": n, "paid_units": n, "unit_cents": n, "amount_cents": n, "reset_at": stringSchema("date-time")}))
}
