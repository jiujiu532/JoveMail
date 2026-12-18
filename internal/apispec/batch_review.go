package apispec

import (
	"net/http"
	"strings"
)

func batchOperations() []Operation {
	const base = "/api/batch-tasks"
	ops := []Operation{
		{ID: "listBatchTasks", Method: http.MethodGet, Path: base, Summary: "列出本人的核对任务", Responses: okResponses("EnvelopeBatchList")},
		{ID: "createBatchTask", Method: http.MethodPost, Path: base, Summary: "保存核对清单并预览就绪状态", RequestBody: &RequestBody{Required: true, SchemaName: "BatchCreate"}, Responses: createdResponses("EnvelopeBatchDetail")},
		{ID: "getBatchTask", Method: http.MethodGet, Path: base + "/{id}", Summary: "读取本人任务和逐项结果", Responses: okResponses("EnvelopeBatchDetail")},
		{ID: "startBatchTask", Method: http.MethodPost, Path: base + "/{id}/start", Summary: "严格开轮或明确拆批，仅修改未启动项", RequestBody: &RequestBody{Required: true, SchemaName: "BatchStart"}, Responses: okResponses("EnvelopeBatchDetail")},
		{ID: "stopBatchTask", Method: http.MethodPost, Path: base + "/{id}/stop", Summary: "停止指定的活动轮次，保留已确认项", RequestBody: &RequestBody{Required: true, SchemaName: "BatchStop"}, Responses: okResponses("EnvelopeBatchDetail")},
		{ID: "correctBatchTarget", Method: http.MethodPost, Path: base + "/{id}/correct", Summary: "更正已结束的精准核对项，省略消息标识表示撤回", RequestBody: &RequestBody{Required: true, SchemaName: "BatchCorrection"}, Responses: okResponses("EnvelopeBatchDetail")},
		{ID: "listBatchCandidates", Method: http.MethodGet, Path: base + "/{id}/candidates", Summary: "本人查询已结束目标的原范围候选信", Parameters: []Parameter{queryParam("target_id", "核对目标 ID", integerSchema("int64"), true, 1)}, Responses: okResponses("EnvelopeBatchCandidates")},
		{ID: "createBatchKey", Method: http.MethodPost, Path: base + "/{id}/key", Summary: "创建指定任务的只读委托，凭据仅显示一次", RequestBody: &RequestBody{Required: true, SchemaName: "BatchGrant"}, Responses: createdResponses("EnvelopeBatchGrant")},
		{ID: "deleteBatchKey", Method: http.MethodDelete, Path: base + "/{id}/key/{keyID}", Summary: "撤销指定委托", Parameters: []Parameter{pathParam("keyID", "委托 ID", integerSchema("int64"), 1)}, Responses: okResponses("EnvelopeBatchOK")},
		{ID: "deleteBatchTask", Method: http.MethodDelete, Path: base + "/{id}", Summary: "删除核对任务和委托，保留原信", Responses: okResponses("EnvelopeBatchOK")},
		{ID: "getBatchResults", Method: http.MethodGet, Path: base + "/{id}/results", Summary: "查询单个核对任务的进度和有效结论", Description: "仅限该任务的专属只读 API Key。普通 Key 不适用。每次查询成功计一次，无原信、条件、预期值或更正理由。", Auth: AuthAPIKey, Tags: []string{TagAutomation}, Responses: okResponses("EnvelopeBatchResults"), Frontend: &FrontendHints{Title: "核对任务结果", Description: "仅使用该任务单独签发的只读 API Key。", RequestPath: base + "/{id}/results"}},
	}
	for i := range ops {
		op := &ops[i]
		if op.Auth == "" {
			op.Auth = AuthSession
			op.Tags = []string{TagWebSession}
			op.Description = op.Summary
		}
		if op.ID == "stopBatchTask" || op.ID == "correctBatchTarget" {
			op.Responses = append(op.Responses, OperationResponse{Status: http.StatusConflict, Description: "轮次已结束或目标版本已变化，请刷新后重新核对", SchemaName: "ErrorEnvelope"})
		}
		if strings.Contains(op.Path, "{id}") {
			op.Parameters = append([]Parameter{pathParam("id", "任务 ID", integerSchema("int64"), 1)}, op.Parameters...)
		}
	}
	return ops
}

func addBatchSchemas(out map[string]Schema) {
	n := integerSchema("int64")
	s := stringSchema("")
	date := stringSchema("date-time")
	b := boolSchema()
	mode := Schema{"type": "string", "enum": []string{"precise", "quick"}}
	out["BatchTargetInput"] = objectSchema([]string{"email"}, map[string]any{"email": stringSchema("email"), "expected": s})
	inputs := arraySchema(schemaRef("BatchTargetInput"))
	out["BatchCreate"] = objectSchema([]string{"name", "mode", "duration_minutes", "targets"}, map[string]any{"name": s, "mode": mode, "duration_minutes": Schema{"type": "integer", "minimum": 1, "maximum": 525600}, "sender": s, "subject": s, "contains": s, "targets": inputs})
	out["BatchStart"] = objectSchema(nil, map[string]any{"split": b, "targets": inputs})
	positiveID := Schema{"type": "integer", "format": "int64", "minimum": 1}
	out["BatchStop"] = objectSchema([]string{"round_id"}, map[string]any{"round_id": positiveID})
	out["BatchCorrection"] = objectSchema([]string{"target_id", "revision", "reason"}, map[string]any{"target_id": positiveID, "revision": positiveID, "message_id": s, "reason": s})
	out["BatchGrant"] = objectSchema([]string{"name"}, map[string]any{"name": s})
	out["EnvelopeBatchGrant"] = envelopeSchema(objectSchema([]string{"key_id", "plain_key"}, map[string]any{"key_id": n, "plain_key": s}))
	out["EnvelopeBatchOK"] = envelopeSchema(objectSchema([]string{"ok"}, map[string]any{"ok": b}))
	out["EnvelopeBatchCandidates"] = envelopeSchema(arraySchema(objectSchema([]string{"id", "subject", "from_address", "accepted_at"}, map[string]any{"id": s, "subject": s, "from_address": s, "accepted_at": date})))
	out["BatchRound"] = objectSchema([]string{"id", "started_at", "deadline", "status", "total", "confirmed"}, map[string]any{"id": n, "started_at": date, "deadline": date, "status": s, "total": n, "confirmed": n})
	required := []string{"id", "name", "mode", "duration_minutes", "status", "created_at", "total", "confirmed", "pending"}
	for _, kind := range []string{"BatchSummary", "BatchResults", "BatchDetail"} {
		fields := map[string]any{"id": n, "name": s, "mode": mode, "duration_minutes": n, "status": Schema{"type": "string", "enum": []string{"draft", "running", "checking", "partial", "completed", "stopped"}}, "created_at": date, "first_started_at": date, "total": n, "confirmed": n, "pending": n}
		if kind == "BatchSummary" {
			out[kind] = objectSchema(required, fields)
			continue
		}
		target := map[string]any{"id": n, "email": s, "status": Schema{"type": "string", "enum": []string{"pending", "waiting", "review", "confirmed", "missed", "incomplete", "stopped"}}, "problem": s, "round_id": n, "original_status": s, "message_available": b, "corrected": b}
		targetRequired := []string{"id", "email", "status", "problem", "message_available", "corrected"}
		if kind == "BatchDetail" {
			target["revision"] = positiveID
			targetRequired = append(targetRequired, "revision")
			fields["sender"] = s
			fields["subject"] = s
			fields["contains"] = s
			target["expected"] = s
			fields["keys"] = arraySchema(objectSchema([]string{"id", "name"}, map[string]any{"id": n, "name": s}))
			fields["corrections"] = arraySchema(objectSchema([]string{"target_id", "reason", "created_at", "action"}, map[string]any{"target_id": n, "reason": s, "created_at": date, "action": s}))
		}
		fields["rounds"] = arraySchema(schemaRef("BatchRound"))
		fields["targets"] = arraySchema(objectSchema(targetRequired, target))
		out[kind] = objectSchema(append(required, "targets"), fields)
		out["Envelope"+kind] = envelopeSchema(schemaRef(kind))
	}
	out["EnvelopeBatchList"] = envelopeSchema(arraySchema(schemaRef("BatchSummary")))
}
