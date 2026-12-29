package apispec

type Schema map[string]any

func schemaRef(name string) Schema {
	return Schema{"$ref": "#/components/schemas/" + name}
}

func objectSchema(required []string, properties map[string]any) Schema {
	schema := Schema{
		"type":                 "object",
		"additionalProperties": false,
		"properties":           properties,
	}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

func arraySchema(items any) Schema {
	return Schema{"type": "array", "items": items}
}

func stringSchema(format string) Schema {
	schema := Schema{"type": "string"}
	if format != "" {
		schema["format"] = format
	}
	return schema
}

func integerSchema(format string) Schema {
	schema := Schema{"type": "integer"}
	if format != "" {
		schema["format"] = format
	}
	return schema
}

func boolSchema() Schema {
	return Schema{"type": "boolean"}
}

func nullable(schema Schema) Schema {
	out := Schema{}
	for key, value := range schema {
		out[key] = value
	}
	out["nullable"] = true
	return out
}

func envelopeSchema(data any) Schema {
	return objectSchema([]string{"success", "data", "error"}, map[string]any{
		"success": boolSchema(),
		"data":    data,
		"error":   nullable(stringSchema("")),
		"usage":   schemaRef("Usage"),
		// 结构化 429 附加字段：仅配额超限响应出现。
		"code": Schema{
			"type":        "string",
			"description": "机器可读错误码；配额超限时为 QUOTA_EXHAUSTED。",
		},
		"quota": nullable(schemaRef("QuotaDimensionUsage")),
		"reset_at": Schema{
			"nullable": true,
			"type":     "string",
			"format":   "date-time",
		},
		"upgrade": nullable(schemaRef("QuotaUpgrade")),
	})
}

func attachmentMetadataSchema(remoteCopy bool) Schema {
	props := map[string]any{
		"id":                stringSchema(""),
		"message_id":        stringSchema(""),
		"sequence":          integerSchema("int32"),
		"filename":          stringSchema(""),
		"content_type":      stringSchema(""),
		"disposition":       stringSchema(""),
		"content_id":        stringSchema(""),
		"transfer_encoding": stringSchema(""),
		"size_bytes":        integerSchema("int64"),
		"sha256":            stringSchema(""),
		"inline":            boolSchema(),
		"downloadable":      boolSchema(),
		"created_at":        stringSchema("date-time"),
	}
	if !remoteCopy {
		props["download_url"] = stringSchema("")
	}
	return objectSchema([]string{"id", "sequence", "size_bytes", "inline", "downloadable", "created_at"}, props)
}

// 两种详情均禁止额外字段，分别构造完整对象，避免 allOf 与封闭的普通详情冲突。
func messageDetailSchema(remoteCopy bool) Schema {
	required := []string{"id", "recipient", "from_address", "subject", "seen", "attachment_count", "attachments", "created_at", "expires_at"}
	props := map[string]any{
		"id":                stringSchema(""),
		"recipient":         stringSchema("email"),
		"from_address":      stringSchema("email"),
		"from_name":         stringSchema(""),
		"subject":           stringSchema(""),
		"verification_code": stringSchema(""),
		"seen":              boolSchema(),
		"text_content":      stringSchema(""),
		"html_content":      stringSchema(""),
		"headers_json":      stringSchema(""),
		"attachment_count":  integerSchema("int64"),
		"attachments":       arraySchema(schemaRef("AttachmentMetadata")),
		"created_at":        stringSchema("date-time"),
		"expires_at":        stringSchema("date-time"),
	}
	if remoteCopy {
		required = append(required, "raw_available", "body_coverage")
		props["attachments"] = arraySchema(schemaRef("RemoteCopyAttachmentMetadata"))
		props["raw_available"] = Schema{"type": "boolean", "description": "本站是否有可供下载的原文引用。"}
		props["body_coverage"] = Schema{"type": "string", "enum": []string{"unknown", "preview", "provider_body"}, "description": "正文来源未知、仅预览或服务商提供的正文，不代表完整归档。"}
		props["source_folder"] = Schema{"type": "string", "enum": []string{"inbox", "junk"}}
		props["provider_has_attachments"] = Schema{"type": "boolean", "description": "服务商提示有附件，本地可下载性以 attachments 各项的 downloadable 为准。"}
	}
	return objectSchema(required, props)
}

const remoteBulkReadMaxItems = 50

func Schemas() map[string]Schema {
	return map[string]Schema{
		"Usage": objectSchema(nil, map[string]any{
			"used_today":      stringSchema(""),
			"daily_limit":     stringSchema(""),
			"remaining_today": stringSchema(""),
			"daily_unlimited": stringSchema(""),
			"total_usage":     stringSchema(""),
			"total_limit":     stringSchema(""),
			"remaining_total": stringSchema(""),
			"total_unlimited": stringSchema(""),
		}),
		"ErrorEnvelope":   envelopeSchema(Schema{"nullable": true}),
		"SuccessEnvelope": envelopeSchema(Schema{"type": "object", "additionalProperties": true}),
		"HealthData": objectSchema([]string{"status", "time", "smtp_ready"}, map[string]any{
			"smtp_ready": Schema{"type": "boolean", "description": "SMTP 监听是否就绪，独立于 HTTP 存活状态。"},
			"status":     stringSchema(""),
			"time":       stringSchema("date-time"),
		}),
		"VersionData": objectSchema([]string{"version", "commit", "buildTime"}, map[string]any{
			"version":          stringSchema(""),
			"commit":           stringSchema(""),
			"buildTime":        stringSchema(""),
			"console_contract": Schema{"type": "string", "description": "控制台前端与服务端配套契约版本标识。"},
		}),
		"AvailableDomain": objectSchema([]string{"id", "domain", "mode", "message_count"}, map[string]any{
			"id":                 integerSchema("uint64"),
			"domain":             stringSchema(""),
			"mode":               stringSchema(""),
			"message_count":      integerSchema("int64"),
			"root_ready":         boolSchema(),
			"wildcard_ready":     boolSchema(),
			"wildcard_requested": boolSchema(),
			"wildcard_pattern":   stringSchema(""),
			"capabilities":       arraySchema(stringSchema("")),
		}),
		"Domain": objectSchema([]string{"id", "domain", "mode", "active", "mx_verified"}, map[string]any{
			"id":                    integerSchema("uint64"),
			"domain":                stringSchema(""),
			"mode":                  stringSchema(""),
			"owner_id":              integerSchema("uint64"),
			"active":                boolSchema(),
			"mx_verified":           boolSchema(),
			"wildcard_enabled":      boolSchema(),
			"wildcard_requested":    boolSchema(),
			"domain_expires_at":     stringSchema("date-time"),
			"message_count":         integerSchema("int64"),
			"mailbox_created_count": integerSchema("int64"),
			"created_at":            stringSchema("date-time"),
			"updated_at":            stringSchema("date-time"),
		}),
		"AvailableDomainsData": objectSchema([]string{"domains", "public_domains", "private_domains"}, map[string]any{
			"domains":                   arraySchema(stringSchema("")),
			"public_domains":            arraySchema(schemaRef("AvailableDomain")),
			"private_domains":           arraySchema(schemaRef("AvailableDomain")),
			"public_unavailable_reason": stringSchema(""),
		}),
		"GenerateEmailRequest": objectSchema(nil, map[string]any{
			"terms_version":       stringSchema(""),
			"expected_unit_cents": integerSchema("int64"),
			"prefix":              stringSchema(""),
			"domain":              stringSchema(""),
			"address_type":        stringSchema(""),
			"subdomain":           stringSchema(""),
			"share":               Schema{"oneOf": []any{boolSchema(), schemaRef("GenerateEmailShareOptions")}},
		}),
		"GenerateEmailShareOptions": objectSchema(nil, map[string]any{
			"enabled":    boolSchema(),
			"expires_at": stringSchema("date-time"),
		}),
		"GenerateEmailData": objectSchema([]string{"email", "domain_id", "domain"}, map[string]any{
			"email":            stringSchema("email"),
			"domain_id":        integerSchema("uint64"),
			"domain":           schemaRef("Domain"),
			"local_part":       stringSchema(""),
			"host":             stringSchema(""),
			"root_domain":      stringSchema(""),
			"address_type":     stringSchema(""),
			"subdomain":        stringSchema(""),
			"wildcard_pattern": stringSchema(""),
			"reuse":            boolSchema(),
			"share":            schemaRef("GeneratedMailboxShare"),
		}),
		"GeneratedMailboxShare": objectSchema([]string{"id", "resource_type", "token_prefix", "url", "access_url"}, map[string]any{
			"id":            integerSchema("uint64"),
			"resource_type": stringSchema(""),
			"token":         stringSchema(""),
			"key":           stringSchema(""),
			"token_prefix":  stringSchema(""),
			"url":           stringSchema("uri"),
			"access_url":    stringSchema("uri"),
			"expires_at":    stringSchema("date-time"),
		}),
		"Mailbox": objectSchema([]string{"id", "owner_id", "email", "local_part", "host", "domain_id", "created_at", "updated_at"}, map[string]any{
			"id":              integerSchema("uint64"),
			"owner_id":        integerSchema("uint64"),
			"email":           stringSchema("email"),
			"local_part":      stringSchema(""),
			"host":            stringSchema(""),
			"domain_id":       integerSchema("uint64"),
			"message_count":   integerSchema("int64"),
			"last_message_at": stringSchema("date-time"),
			"created_at":      stringSchema("date-time"),
			"updated_at":      stringSchema("date-time"),
		}),
		"MailboxPage": pageSchema(schemaRef("Mailbox")),
		"DeleteMailboxData": objectSchema([]string{"deleted", "messages_deleted"}, map[string]any{
			"deleted":          boolSchema(),
			"messages_deleted": integerSchema("int64"),
		}),
		"AttachmentMetadata":           attachmentMetadataSchema(false),
		"RemoteCopyAttachmentMetadata": attachmentMetadataSchema(true),
		"MessageSummary": objectSchema([]string{"id", "recipient", "from_address", "subject", "seen", "preview", "attachment_count", "created_at", "expires_at"}, map[string]any{
			"id":               stringSchema(""),
			"recipient":        stringSchema("email"),
			"from_address":     stringSchema("email"),
			"from_name":        stringSchema(""),
			"subject":          stringSchema(""),
			"seen":             boolSchema(),
			"preview":          stringSchema(""),
			"attachment_count": integerSchema("int64"),
			"created_at":       stringSchema("date-time"),
			"expires_at":       stringSchema("date-time"),
		}),
		"MessageDetail":    messageDetailSchema(false),
		"RemoteCopyDetail": messageDetailSchema(true),
		"MessagePage":      pageSchema(schemaRef("MessageSummary")),
		"NextEmailData": objectSchema([]string{"has_email", "message"}, map[string]any{
			"has_email": boolSchema(),
			"message":   nullable(schemaRef("MessageDetail")),
		}),
		"MarkReadData": objectSchema([]string{"id", "seen"}, map[string]any{
			"id":   stringSchema(""),
			"seen": boolSchema(),
		}),
		"DeleteMessageData": objectSchema([]string{"deleted"}, map[string]any{
			"deleted": boolSchema(),
		}),
		"ClearEmailsData": objectSchema([]string{"cleared"}, map[string]any{
			"cleared": boolSchema(),
		}),
		"StatsData": objectSchema([]string{"messages", "domains", "api_keys", "mailboxes", "public_domains", "api_calls_today"}, map[string]any{
			"messages":        integerSchema("int64"),
			"domains":         integerSchema("int64"),
			"api_keys":        integerSchema("int64"),
			"mailboxes":       integerSchema("int64"),
			"public_domains":  integerSchema("int64"),
			"api_calls_today": integerSchema("int64"),
			"held_domain_mailboxes": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "仅网页会话返回：当前用户持有的未过期域名邮箱数，含空邮箱，不含已扣除的名额。",
			},
		}),
		"PublicStatsSeries7d": objectSchema([]string{"days", "mailboxes", "api_calls", "users"}, map[string]any{
			"days":      arraySchema(stringSchema("")),
			"mailboxes": arraySchema(integerSchema("int64")),
			"api_calls": arraySchema(integerSchema("int64")),
			"users":     arraySchema(integerSchema("int64")),
		}),
		"PublicStatsDomainRank": objectSchema([]string{"label", "total", "today"}, map[string]any{
			"label": stringSchema(""),
			"total": integerSchema("int64"),
			"today": integerSchema("int64"),
		}),
		"PublicStatsData": objectSchema([]string{"users", "domains", "verified_domains", "public_domains", "mailboxes", "messages", "api_calls_today", "hourly_mailboxes", "series_7d", "top_public_domains"}, map[string]any{
			"business_timezone": Schema{
				"type":        "string",
				"description": "站点业务时区（规范 IANA 标识，如 Asia/Shanghai），用于说明自然日统计口径。",
			},
			"users":              integerSchema("int64"),
			"domains":            integerSchema("int64"),
			"verified_domains":   integerSchema("int64"),
			"public_domains":     integerSchema("int64"),
			"mailboxes":          integerSchema("int64"),
			"messages":           integerSchema("int64"),
			"api_calls_today":    integerSchema("int64"),
			"hourly_mailboxes":   arraySchema(integerSchema("int64")),
			"series_7d":          schemaRef("PublicStatsSeries7d"),
			"top_public_domains": arraySchema(schemaRef("PublicStatsDomainRank")),
		}),
		"ShareLinkRemoteConnection": objectSchema([]string{"id", "address", "provider_kind"}, map[string]any{
			"id":            integerSchema("uint64"),
			"address":       stringSchema("email"),
			"provider_kind": schemaRef("RemoteProviderKind"),
			"display_name":  stringSchema(""),
		}),
		"ShareLink": objectSchema([]string{"id", "resource_type", "token_prefix", "key_set", "can_copy", "access_count", "created_at", "updated_at"}, map[string]any{
			"id":                        integerSchema("uint64"),
			"resource_type":             stringSchema(""),
			"mailbox_id":                integerSchema("uint64"),
			"mailbox_email":             stringSchema("email"),
			"remote_connection_id":      integerSchema("uint64"),
			"remote_connection_address": stringSchema("email"),
			"remote_connection":         schemaRef("ShareLinkRemoteConnection"),
			"token":                     stringSchema(""),
			"access_key":                stringSchema(""),
			"token_prefix":              stringSchema(""),
			"share_url":                 stringSchema("uri"),
			"access_url":                stringSchema("uri"),
			"key_set":                   boolSchema(),
			"note":                      stringSchema(""),
			"can_copy":                  boolSchema(),
			"expires_at":                stringSchema("date-time"),
			"revoked_at":                stringSchema("date-time"),
			"access_count":              integerSchema("int64"),
			"last_accessed_at":          stringSchema("date-time"),
			"created_at":                stringSchema("date-time"),
			"updated_at":                stringSchema("date-time"),
		}),
		"ShareLinkSummary": objectSchema([]string{"total", "active", "inactive", "total_accesses", "key_set"}, map[string]any{
			"total":          integerSchema("int64"),
			"active":         integerSchema("int64"),
			"inactive":       integerSchema("int64"),
			"total_accesses": integerSchema("int64"),
			"key_set":        integerSchema("int64"),
		}),
		"ShareLinkPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("ShareLink")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("ShareLinkSummary"),
		}),
		"BulkCreateShareLinksRequest": objectSchema(nil, map[string]any{
			"resource_type": Schema{
				"type":        "string",
				"enum":        []any{"mailbox", "remote_connection"},
				"description": "分享资源类型：mailbox（默认，需要 mailbox_ids）或 remote_connection（需要 remote_connection_ids）。",
			},
			"mailbox_ids": Schema{
				"type":        "array",
				"maxItems":    100,
				"items":       integerSchema("uint64"),
				"description": "当 resource_type 为 mailbox 时必填，去重后最多 100 条。",
			},
			"remote_connection_ids": Schema{
				"type":        "array",
				"maxItems":    100,
				"items":       integerSchema("uint64"),
				"description": "当 resource_type 为 remote_connection 时必填，去重后最多 100 条。",
			},
			"expires_at": stringSchema("date-time"),
			"access_key_mode": Schema{
				"type":        "string",
				"enum":        []any{"auto", "custom", "none"},
				"description": "提取码模式：auto（默认每条独立生成 8 位短码）、custom（整批共用自定义提取码）或 none（免提取码）。",
			},
			"access_key": Schema{
				"type":        "string",
				"minLength":   4,
				"maxLength":   32,
				"description": "当 access_key_mode 为 custom 时必填，4~32 个非空白字符且 UTF-8 编码不超过 72 字节。",
			},
			"note": Schema{
				"type":        "string",
				"maxLength":   100,
				"description": "分享备注，最多 100 个字符。",
			},
		}),
		"BulkCreateShareLinkFailure": objectSchema([]string{"id", "reason"}, map[string]any{
			"id":     integerSchema("uint64"),
			"reason": stringSchema(""),
		}),
		"BulkCreateShareLinksData": objectSchema([]string{"items", "failed", "created_count", "failed_count"}, map[string]any{
			"items":         arraySchema(schemaRef("ShareLink")),
			"failed":        arraySchema(schemaRef("BulkCreateShareLinkFailure")),
			"created_count": integerSchema("int32"),
			"failed_count":  integerSchema("int32"),
		}),
		"BulkDeleteShareLinksRequest": objectSchema(nil, map[string]any{
			"ids": Schema{
				"type":        "array",
				"maxItems":    100,
				"items":       integerSchema("uint64"),
				"description": "待删除的分享链接 ID 列表；当 inactive_only 为 false 时必填，去重后最多 100 条。",
			},
			"inactive_only": Schema{
				"type":        "boolean",
				"description": "为 true 时批量清理当前用户全部已过期或已撤销的分享链接。",
			},
		}),
		"BulkDeleteShareLinksData": objectSchema([]string{"deleted"}, map[string]any{
			"deleted": integerSchema("int64"),
		}),
		"RevealShareLinksRequest": objectSchema([]string{"ids"}, map[string]any{
			"ids": Schema{
				"type":        "array",
				"minItems":    1,
				"maxItems":    100,
				"items":       integerSchema("uint64"),
				"description": "待取出副本的分享链接 ID 列表，去重后最多 100 条。",
			},
		}),
		"RevealedShareLink": objectSchema([]string{"id", "resource_type", "token_prefix", "key_set", "recoverable"}, map[string]any{
			"id":                        integerSchema("uint64"),
			"resource_type":             stringSchema(""),
			"mailbox_id":                integerSchema("uint64"),
			"mailbox_email":             stringSchema("email"),
			"remote_connection_id":      integerSchema("uint64"),
			"remote_connection_address": stringSchema("email"),
			"note":                      stringSchema(""),
			"token_prefix":              stringSchema(""),
			"key_set":                   boolSchema(),
			"expires_at":                stringSchema("date-time"),
			"share_url":                 stringSchema("uri"),
			"access_url":                stringSchema("uri"),
			"access_key":                stringSchema(""),
			"recoverable":               boolSchema(),
		}),
		"RevealShareLinksData": objectSchema([]string{"items", "unrecoverable_count"}, map[string]any{
			"items":               arraySchema(schemaRef("RevealedShareLink")),
			"unrecoverable_count": integerSchema("int32"),
		}),
		"CreateShareLinkRequest": objectSchema(nil, map[string]any{
			"resource_type": Schema{
				"type":        "string",
				"enum":        []any{"mailbox", "remote_connection"},
				"description": "分享资源类型：mailbox（默认，需要 mailbox_id）或 remote_connection（需要 remote_connection_id）。",
			},
			"mailbox_id": Schema{
				"type":        "integer",
				"format":      "uint64",
				"description": "当 resource_type 为 mailbox 时必填。",
			},
			"remote_connection_id": Schema{
				"type":        "integer",
				"format":      "uint64",
				"description": "当 resource_type 为 remote_connection 时必填。",
			},
			"expires_at": stringSchema("date-time"),
			"access_key_mode": Schema{
				"type":        "string",
				"enum":        []any{"auto", "custom", "none"},
				"description": "提取码模式：auto（默认自动 8 位短码）、custom（自定义提取码）或 none（免提取码）。",
			},
			"access_key": Schema{
				"type":        "string",
				"minLength":   4,
				"maxLength":   32,
				"description": "当 access_key_mode 为 custom 时必填，4~32 个非空白字符且 UTF-8 编码不超过 72 字节。",
			},
			"note": Schema{
				"type":        "string",
				"maxLength":   100,
				"description": "分享备注，最多 100 个字符。",
			},
		}),
		"PatchShareLinkRequest": objectSchema(nil, map[string]any{
			"expires_at": stringSchema("date-time"),
			"note": Schema{
				"type":        "string",
				"maxLength":   100,
				"description": "分享备注，最多 100 个字符，传空字符串可清空。",
			},
			"access_key_mode": Schema{
				"type":        "string",
				"enum":        []any{"auto", "custom", "none"},
				"description": "修改提取码模式：auto（新生成 8 位短码）、custom（自定义）或 none（改为免提取码）。",
			},
			"access_key": Schema{
				"type":        "string",
				"minLength":   4,
				"maxLength":   32,
				"description": "当 access_key_mode 为 custom 时必填，4~32 个非空白字符且 UTF-8 编码不超过 72 字节。",
			},
		}),
		"PublicSharedMailboxMetadata": objectSchema([]string{"id", "email", "message_count", "created_at"}, map[string]any{
			"id":              integerSchema("uint64"),
			"email":           stringSchema("email"),
			"local_part":      stringSchema(""),
			"host":            stringSchema(""),
			"domain_id":       integerSchema("uint64"),
			"message_count":   integerSchema("int64"),
			"last_message_at": stringSchema("date-time"),
			"created_at":      stringSchema("date-time"),
		}),
		"PublicSharedLocked": objectSchema([]string{"resource_type", "token_prefix", "key_required"}, map[string]any{
			"resource_type": stringSchema(""),
			"token_prefix":  stringSchema(""),
			"key_required":  boolSchema(),
			"locked":        boolSchema(),
			"expires_at":    stringSchema("date-time"),
			"mailbox":       schemaRef("PublicSharedMailboxMetadata"),
		}),
		"PublicSharedMailboxMessage": objectSchema([]string{"id", "recipient", "from_address", "subject", "attachments", "created_at", "expires_at"}, map[string]any{
			"resource_type": stringSchema(""),
			"id":            stringSchema(""),
			"recipient":     stringSchema("email"),
			"from_address":  stringSchema("email"),
			"from_name":     stringSchema(""),
			"subject":       stringSchema(""),
			"text_content":  stringSchema(""),
			"html_content":  stringSchema(""),
			"attachments":   arraySchema(schemaRef("AttachmentMetadata")),
			"created_at":    stringSchema("date-time"),
			"expires_at":    stringSchema("date-time"),
		}),
		"PublicSharedMailbox": objectSchema([]string{"resource_type", "token_prefix", "mailbox"}, map[string]any{
			"resource_type": stringSchema(""),
			"token_prefix":  stringSchema(""),
			"expires_at":    stringSchema("date-time"),
			"mailbox":       schemaRef("PublicSharedMailboxMetadata"),
		}),
		"PublicSharedRemoteConnectionMetadata": objectSchema([]string{"id", "address", "provider_kind", "message_count"}, map[string]any{
			"id":            integerSchema("uint64"),
			"address":       stringSchema("email"),
			"provider_kind": schemaRef("RemoteProviderKind"),
			"display_name":  stringSchema(""),
			"message_count": integerSchema("int64"),
			"status":        stringSchema(""),
			"last_sync_at":  stringSchema("date-time"),
		}),
		"PublicSharedRemoteConnection": objectSchema([]string{"resource_type", "token_prefix", "connection"}, map[string]any{
			"resource_type": stringSchema(""),
			"token_prefix":  stringSchema(""),
			"locked":        boolSchema(),
			"expires_at":    stringSchema("date-time"),
			"connection":    schemaRef("PublicSharedRemoteConnectionMetadata"),
		}),
		"ShareLinkAccessLog": objectSchema([]string{"id", "share_link_id", "resource_type", "success", "ip", "user_agent", "created_at"}, map[string]any{
			"id":             integerSchema("uint64"),
			"share_link_id":  integerSchema("uint64"),
			"resource_type":  stringSchema(""),
			"mailbox_id":     integerSchema("uint64"),
			"success":        boolSchema(),
			"failure_reason": stringSchema(""),
			"ip":             stringSchema(""),
			"user_agent":     stringSchema(""),
			"created_at":     stringSchema("date-time"),
		}),
		"ShareLinkAccessLogPage": pageSchema(schemaRef("ShareLinkAccessLog")),
		"WebhookEndpoint": objectSchema([]string{"id", "name", "url", "enabled", "events", "scope", "failure_count", "created_at", "updated_at"}, map[string]any{
			"id":              integerSchema("uint64"),
			"name":            stringSchema(""),
			"url":             stringSchema("uri"),
			"secret":          stringSchema(""),
			"secret_preview":  stringSchema(""),
			"enabled":         boolSchema(),
			"events":          arraySchema(stringSchema("")),
			"scope":           stringSchema(""),
			"domain_id":       integerSchema("uint64"),
			"mailbox_id":      integerSchema("uint64"),
			"last_success_at": stringSchema("date-time"),
			"last_failure_at": stringSchema("date-time"),
			"failure_count":   integerSchema("int32"),
			"disabled_at":     stringSchema("date-time"),
			"created_at":      stringSchema("date-time"),
			"updated_at":      stringSchema("date-time"),
		}),
		"WebhookEndpointPage": pageSchema(schemaRef("WebhookEndpoint")),
		"WebhookRequest": objectSchema([]string{"name", "url"}, map[string]any{
			"name":       stringSchema(""),
			"url":        stringSchema("uri"),
			"events":     arraySchema(stringSchema("")),
			"scope":      stringSchema(""),
			"domain_id":  integerSchema("uint64"),
			"mailbox_id": integerSchema("uint64"),
			"enabled":    boolSchema(),
		}),
		"PatchWebhookRequest": objectSchema(nil, map[string]any{
			"name":       stringSchema(""),
			"url":        stringSchema("uri"),
			"events":     arraySchema(stringSchema("")),
			"scope":      stringSchema(""),
			"domain_id":  integerSchema("uint64"),
			"mailbox_id": integerSchema("uint64"),
			"enabled":    boolSchema(),
		}),
		"WebhookDelivery": objectSchema([]string{"id", "endpoint_id", "event_type", "status", "attempt_count", "max_attempts", "created_at", "updated_at"}, map[string]any{
			"id":              stringSchema(""),
			"endpoint_id":     integerSchema("uint64"),
			"event_type":      stringSchema(""),
			"message_id":      stringSchema(""),
			"status":          stringSchema(""),
			"attempt_count":   integerSchema("int32"),
			"max_attempts":    integerSchema("int32"),
			"next_attempt_at": stringSchema("date-time"),
			"last_attempt_at": stringSchema("date-time"),
			"succeeded_at":    stringSchema("date-time"),
			"response_status": integerSchema("int32"),
			"error":           stringSchema(""),
			"created_at":      stringSchema("date-time"),
			"updated_at":      stringSchema("date-time"),
		}),
		"WebhookDeliveryPage": pageSchema(schemaRef("WebhookDelivery")),
		"DeletedData": objectSchema([]string{"deleted"}, map[string]any{
			"deleted": boolSchema(),
		}),
		"OkData": objectSchema([]string{"ok"}, map[string]any{
			"ok": boolSchema(),
		}),
		"RemoteFamily": Schema{
			"type":        "string",
			"enum":        []any{"gmail", "outlook"},
			"description": "产品族：gmail 或 outlook。",
		},
		"RemoteRefreshJobCreateRequest": objectSchema([]string{"family"}, map[string]any{
			"family":         schemaRef("RemoteFamily"),
			"connection_ids": Schema{"type": "array", "minItems": 1, "items": Schema{"type": "integer", "format": "uint64", "minimum": 1}},
			"only_failed":    boolSchema(),
			"concurrency":    integerSchema("int"),
			"request_id": Schema{
				"type":        "string",
				"maxLength":   128,
				"pattern":     "^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$",
				"description": "可选客户端幂等意图号（按 owner+family 作用域去重）；相同参数重放返回 202，异参返回 409 IDEMPOTENCY_CONFLICT。",
			},
		}),
		"RemoteImportItemRequest": objectSchema([]string{"provider_kind", "address", "secret"}, map[string]any{
			"line":          integerSchema("int32"),
			"provider_kind": schemaRef("RemoteProviderKind"),
			"address":       stringSchema("email"),
			"secret": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "写入凭据（Gmail 应用密码 / Outlook refresh_token / IMAP 密码）。仅加密入库，绝不落盘明文、永不回显。",
			},
			"secret_kind": stringSchema(""),
			"client_id":   stringSchema(""),
			"scopes":      stringSchema(""),
			"resource":    stringSchema(""),
			"proxy_url": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "可选出站代理 URL 模板（http/https/socks5，可含 {mail}）。仅加密存储，永不回显。",
			},
			"display_name": stringSchema(""),
		}),
		"RemoteImportJobCreateRequest": objectSchema([]string{"family", "connections"}, map[string]any{
			"family":      schemaRef("RemoteFamily"),
			"verify_live": boolSchema(),
			"group_id":    nullable(integerSchema("uint64")),
			"tag_ids":     arraySchema(integerSchema("uint64")),
			"note":        stringSchema(""),
			"concurrency": integerSchema("int32"),
			"connections": Schema{
				"type":        "array",
				"minItems":    1,
				"maxItems":    10000,
				"items":       schemaRef("RemoteImportItemRequest"),
				"description": "最多 10000 条外部邮箱连接；请求体最大 10 MiB。",
			},
		}),
		"RemoteImportJob": objectSchema([]string{"id", "owner_id", "family", "status", "verify_live", "total", "processed", "created", "skipped", "rejected", "degraded", "failed", "storage_stopped", "concurrency", "stop_requested", "created_at", "updated_at"}, map[string]any{
			"id":          integerSchema("uint64"),
			"owner_id":    integerSchema("uint64"),
			"family":      schemaRef("RemoteFamily"),
			"status":      Schema{"type": "string", "enum": []string{"running", "completed", "stopped", "failed"}},
			"verify_live": boolSchema(),
			"total":       integerSchema("int32"),
			"processed":   integerSchema("int32"),
			"created": Schema{
				"type":        "integer",
				"format":      "int32",
				"description": "已入库连接总数（已包含 degraded 与 storage_stopped 子集，与二者非互斥，请勿直接相加）。",
			},
			"skipped":  integerSchema("int32"),
			"rejected": integerSchema("int32"),
			"degraded": Schema{
				"type":        "integer",
				"format":      "int32",
				"description": "已入库但验活遇临时异常而标记为 degraded 的连接数（为 created 的子集，勿与 created 重复相加）。",
			},
			"failed": integerSchema("int32"),
			"storage_stopped": Schema{
				"type":        "integer",
				"format":      "int32",
				"description": "已入库但因本地存储上限提前停止首次拉信的连接数（为 created 的子集，勿与 created 重复相加）。",
			},
			"concurrency":    integerSchema("int32"),
			"stop_requested": boolSchema(),
			"started_at":     stringSchema("date-time"),
			"finished_at":    stringSchema("date-time"),
			"created_at":     stringSchema("date-time"),
			"updated_at":     stringSchema("date-time"),
		}),
		"RemoteImportJobStopData": objectSchema([]string{"ok", "stop_requested"}, map[string]any{
			"ok":             boolSchema(),
			"stop_requested": boolSchema(),
		}),
		"RemoteImportLog": objectSchema([]string{"id", "job_id", "owner_id", "line", "address", "status", "imported_messages", "created_at"}, map[string]any{
			"id":                integerSchema("uint64"),
			"job_id":            integerSchema("uint64"),
			"owner_id":          integerSchema("uint64"),
			"line":              integerSchema("int32"),
			"address":           stringSchema(""),
			"status":            Schema{"type": "string", "enum": []string{"created", "skipped", "rejected_invalid", "degraded", "storage_exhausted", "quota_exceeded", "error"}},
			"connection_id":     integerSchema("uint64"),
			"imported_messages": integerSchema("int32"),
			"error":             stringSchema(""),
			"created_at":        stringSchema("date-time"),
		}),
		"RemoteBulkMetaRequest": objectSchema([]string{"connection_ids"}, map[string]any{
			"connection_ids": Schema{
				"type":        "array",
				"minItems":    1,
				"maxItems":    50,
				"items":       integerSchema("uint64"),
				"description": "显式连接 ID 列表，单批最多 50 条；服务端按 owner+family 重载并排除号池。",
			},
			"group_id":    nullable(integerSchema("uint64")),
			"clear_group": boolSchema(),
			"tag_mode": Schema{
				"type":        "string",
				"enum":        []string{"", "keep", "add", "replace", "remove"},
				"description": "标签变更模式：keep（保持不变）/ add（追加）/ replace（替换）/ remove（移除）。",
			},
			"tag_ids": arraySchema(integerSchema("uint64")),
		}),
		"RemoteProviderKind": Schema{
			"type":        "string",
			"enum":        []any{"gmail_imap", "generic_imap", "microsoft_graph", "microsoft_imap"},
			"description": "Gmail 族：gmail_imap/generic_imap；Outlook 族：microsoft_graph/microsoft_imap。",
		},
		"RemoteConnectionTag": objectSchema([]string{"id", "owner_id", "name"}, map[string]any{
			"id":         integerSchema("uint64"),
			"owner_id":   integerSchema("uint64"),
			"name":       stringSchema(""),
			"color":      stringSchema(""),
			"created_at": stringSchema("date-time"),
			"updated_at": stringSchema("date-time"),
		}),
		"RemoteConnectionGroup": objectSchema([]string{"id", "owner_id", "family", "name", "sort_order"}, map[string]any{
			"id":         integerSchema("uint64"),
			"owner_id":   integerSchema("uint64"),
			"family":     schemaRef("RemoteFamily"),
			"name":       stringSchema(""),
			"sort_order": integerSchema("int32"),
			"created_at": stringSchema("date-time"),
			"updated_at": stringSchema("date-time"),
		}),
		"RemoteConnection": objectSchema([]string{"id", "access_mode", "provider_kind", "address", "status"}, map[string]any{
			"id":                integerSchema("uint64"),
			"owner_id":          integerSchema("uint64"),
			"access_mode":       stringSchema(""),
			"provider_kind":     schemaRef("RemoteProviderKind"),
			"address":           stringSchema("email"),
			"display_name":      stringSchema(""),
			"note":              stringSchema(""),
			"group_id":          nullable(integerSchema("uint64")),
			"status":            stringSchema(""),
			"secret_kind":       stringSchema(""),
			"scopes_json":       stringSchema(""),
			"client_id":         stringSchema(""),
			"resource":          stringSchema(""),
			"last_sync_at":      stringSchema("date-time"),
			"last_error":        stringSchema(""),
			"tags":              arraySchema(schemaRef("RemoteConnectionTag")),
			"created_at":        stringSchema("date-time"),
			"updated_at":        stringSchema("date-time"),
			"has_secret":        boolSchema(),
			"proxy_url_set":     boolSchema(),
			"proxy_url_display": stringSchema(""),
			"expires_at":        nullable(stringSchema("date-time")),
		}),
		"RemoteExportVerifyRequest": objectSchema([]string{"login_password"}, map[string]any{
			"login_password": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "当前用户登录口令（二次验证）。示例仅占位，禁止真实 secret。",
			},
		}),
		"RemoteExportVerifyData": objectSchema([]string{"verify_token", "expires_in"}, map[string]any{
			"verify_token": Schema{
				"type":        "string",
				"description": "一次性导出 token（短时有效）。示例使用占位符。",
			},
			"expires_in": integerSchema("int32"),
			"expires_at": stringSchema("date-time"),
		}),
		"RemoteExportSelectedRequest": objectSchema([]string{"ids", "verify_token"}, map[string]any{
			"ids": Schema{
				"type":        "array",
				"maxItems":    50,
				"items":       integerSchema("uint64"),
				"description": "待导出的远程连接 ID（owner+family 过滤）。",
			},
			"verify_token": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "export/verify 签发的一次性 token。示例使用占位符 ONE_TIME_EXPORT_TOKEN。",
			},
		}),
		"RemoteConnectionCreateRequest": objectSchema([]string{"provider_kind", "address", "secret"}, map[string]any{
			"provider_kind": schemaRef("RemoteProviderKind"),
			"address":       stringSchema("email"),
			"display_name":  stringSchema(""),
			"note":          stringSchema(""),
			"group_id":      integerSchema("uint64"),
			"tag_ids":       arraySchema(integerSchema("uint64")),
			"secret": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "写入凭据（Gmail 应用密码 / Outlook refresh_token / IMAP 密码）。响应永不回显。",
			},
			"secret_kind": stringSchema(""),
			"scopes":      stringSchema(""),
			"client_id":   stringSchema(""),
			"resource":    stringSchema(""),
			"proxy_url": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "可选出站代理 URL 模板（http/https/socks5，可含 {mail}）。含密码时仅写入不回读；响应仅 proxy_url_set 与脱敏 proxy_url_display。",
			},
		}),
		"RemoteConnectionMetaRequest": objectSchema(nil, map[string]any{
			"display_name": stringSchema(""),
			"note":         stringSchema(""),
			"group_id":     integerSchema("uint64"),
			"clear_group":  boolSchema(),
			"tag_ids":      arraySchema(integerSchema("uint64")),
			"proxy_url": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "更新出站代理 URL 模板；空字符串等同清除。",
			},
			"clear_proxy": boolSchema(),
		}),
		"RemoteBatchImportRequest": objectSchema([]string{"connections"}, map[string]any{
			"connections": Schema{
				"type":        "array",
				"maxItems":    50,
				"items":       schemaRef("RemoteConnectionCreateRequest"),
				"description": "最多 50 条连接；部分成功，单条失败不影响其他项。",
			},
		}),
		"RemoteBatchImportItem": objectSchema([]string{"index", "address", "status"}, map[string]any{
			"index":      integerSchema("int32"),
			"address":    stringSchema("email"),
			"status":     stringSchema(""),
			"error":      stringSchema(""),
			"connection": schemaRef("RemoteConnection"),
		}),
		"RemoteBatchImportData": objectSchema([]string{"results"}, map[string]any{
			"results": arraySchema(schemaRef("RemoteBatchImportItem")),
		}),
		"RemoteBulkIDsRequest": objectSchema([]string{"connection_ids"}, map[string]any{
			"connection_ids": Schema{
				"type":        "array",
				"maxItems":    50,
				"items":       integerSchema("uint64"),
				"description": "显式连接 ID 列表；服务端会按 owner+family 重载，禁止按筛选条件批量。",
			},
		}),
		"RemoteBulkReadRequest": objectSchema([]string{"message_ids"}, map[string]any{
			"message_ids": Schema{
				"type":        "array",
				"minItems":    1,
				"maxItems":    remoteBulkReadMaxItems,
				"items":       stringSchema(""),
				"description": "先检查列表长度，再去除首尾空白、空项和重复 ID。至少需要一个非空 ID。",
			},
		}),
		"RemoteBulkItemResult": objectSchema([]string{"connection_id", "status"}, map[string]any{
			"connection_id": integerSchema("uint64"),
			"status":        stringSchema(""),
			"error":         stringSchema(""),
			"imported":      integerSchema("int32"),
		}),
		"RemoteBulkResultsData": objectSchema([]string{"results"}, map[string]any{
			"results": arraySchema(schemaRef("RemoteBulkItemResult")),
		}),
		"RemoteRefreshLog": objectSchema([]string{"id", "job_id", "owner_id", "connection_id", "address", "status", "imported", "created_at"}, map[string]any{
			"id": integerSchema("uint64"), "job_id": integerSchema("uint64"), "owner_id": integerSchema("uint64"), "connection_id": integerSchema("uint64"),
			"address": stringSchema(""), "status": stringSchema(""), "imported": integerSchema("int32"), "error": stringSchema(""), "source": stringSchema(""), "created_at": stringSchema("date-time"),
		}),
		"RemoteSyncResult": objectSchema([]string{"connection_id", "status", "imported", "message", "complete"}, map[string]any{
			"complete": boolSchema(), "stopped_reason": stringSchema(""),
			"connection_id": integerSchema("uint64"),
			"status":        stringSchema(""),
			"imported":      integerSchema("int32"),
			"message":       stringSchema(""),
		}),
		"RemoteLiveMessage": objectSchema([]string{"provider_message_id", "subject", "from_address", "preview", "is_read", "folder", "has_attachments"}, map[string]any{
			"provider_message_id": stringSchema(""),
			"subject":             stringSchema(""),
			"from_address":        stringSchema(""),
			"from_name":           stringSchema(""),
			"preview":             stringSchema(""),
			"received_at":         stringSchema("date-time"),
			"is_read":             boolSchema(),
			"folder":              stringSchema(""),
			"has_attachments":     boolSchema(),
		}),
		"RemoteLiveResult": objectSchema([]string{"connection_id", "folder", "messages", "source"}, map[string]any{
			"connection_id": integerSchema("uint64"),
			"folder":        stringSchema(""),
			"source":        stringSchema(""),
			"messages":      arraySchema(schemaRef("RemoteLiveMessage")),
		}),
		"RemoteBulkReadResult": objectSchema([]string{"updated", "updated_ids", "failed_ids"}, map[string]any{
			"updated":     Schema{"type": "integer", "format": "int64", "minimum": 0, "maximum": remoteBulkReadMaxItems},
			"updated_ids": Schema{"type": "array", "items": stringSchema(""), "maxItems": remoteBulkReadMaxItems},
			"failed_ids":  Schema{"type": "array", "items": stringSchema(""), "maxItems": remoteBulkReadMaxItems},
		}),
		"RemoteMailListData": objectSchema([]string{"connection_id", "address", "provider_kind", "folder", "source", "messages"}, map[string]any{
			"connection_id": integerSchema("uint64"),
			"address":       stringSchema("email"),
			"provider_kind": schemaRef("RemoteProviderKind"),
			"folder":        stringSchema(""),
			"source":        stringSchema(""),
			"messages":      arraySchema(schemaRef("RemoteLiveMessage")),
		}),
		"RemoteMailNextData": objectSchema([]string{"has_email"}, map[string]any{
			"has_email": boolSchema(),
			"source":    stringSchema(""),
			"message":   Schema{"nullable": true, "description": "imported MessageDetail or live RemoteLiveMessage"},
		}),
		"RemoteAlias": objectSchema([]string{"id", "remote_connection_id", "owner_id", "normalized_address"}, map[string]any{
			"id":                   integerSchema("uint64"),
			"remote_connection_id": integerSchema("uint64"),
			"owner_id":             integerSchema("uint64"),
			"normalized_address":   stringSchema("email"),
			"created_at":           stringSchema("date-time"),
			"updated_at":           stringSchema("date-time"),
		}),
		"RemoteAliasReplaceRequest": objectSchema([]string{"aliases"}, map[string]any{
			"aliases": Schema{
				"type":        "array",
				"items":       stringSchema("email"),
				"description": "JoveMail 本地查询别名整体替换；不是 Gmail sendAs / Microsoft proxyAddresses。",
			},
		}),
		"RemoteCredentialUpdateRequest": objectSchema([]string{"client_id", "refresh_token"}, map[string]any{
			"client_id": stringSchema(""),
			"refresh_token": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "仅 Outlook 连接可用。写入 refresh_token，响应永不回显。",
			},
			"scopes":   stringSchema(""),
			"resource": stringSchema(""),
			"proxy_url": Schema{
				"type":        "string",
				"writeOnly":   true,
				"description": "可选出站代理 URL 模板；空字符串等同清除。",
			},
			"clear_proxy": boolSchema(),
		}),
		"RemoteGroupCreateRequest": objectSchema([]string{"name", "family"}, map[string]any{
			"name":       stringSchema(""),
			"family":     schemaRef("RemoteFamily"),
			"sort_order": integerSchema("int32"),
		}),
		"RemoteGroupPatchRequest": objectSchema(nil, map[string]any{
			"name":       stringSchema(""),
			"sort_order": integerSchema("int32"),
		}),
		"RemoteTagCreateRequest": objectSchema([]string{"name"}, map[string]any{
			"name":  stringSchema(""),
			"color": stringSchema(""),
		}),
		"GenericData": Schema{
			"type":                 "object",
			"additionalProperties": true,
			"description":          "扩展端点的通用 JSON 载荷。",
		},
		"QuotaUsageItem": objectSchema([]string{"name", "used", "limit", "remaining"}, map[string]any{
			"name": Schema{
				"type":        "string",
				"description": "配额维度名，如 api_call_daily。",
			},
			"used": integerSchema("int64"),
			"limit": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "有效上限；0 表示无上限。",
			},
			"remaining": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "剩余量；-1 表示无上限。",
			},
			"reset_at": Schema{
				"nullable": true,
				"type":     "string",
				"format":   "date-time",
			},
			"accounting_ready": Schema{
				"type":        "boolean",
				"description": "仅 storage_bytes：false 表示旧信占用字节还在补，用量条显示空间统计中。",
			},
		}),
		"QuotaDimensionUsage": objectSchema([]string{"name", "used", "limit"}, map[string]any{
			"name": stringSchema(""),
			"used": integerSchema("int64"),
			"limit": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "触发超限的有效上限；0 表示无上限。",
			},
		}),
		"QuotaUpgrade": objectSchema([]string{"url"}, map[string]any{
			"url": Schema{
				"type":        "string",
				"description": "达限后的升级出路（前端定价页）。",
			},
		}),
		"Plan": objectSchema([]string{"id", "code", "name", "sort_order", "is_active", "featured", "listed", "price_monthly_cents", "price_quarterly_cents", "price_yearly_cents", "quota_json", "duration_days"}, map[string]any{
			"tier": integerSchema("int32"), "domain_free_monthly": integerSchema("int64"), "rental_discount_bps": integerSchema("int64"),
			"id":   integerSchema("uint64"),
			"code": stringSchema(""),
			"name": stringSchema(""),
			"tagline": Schema{
				"type":        "string",
				"description": "公开定价卡短句；空串则不展示副标题。",
			},
			"sort_order": integerSchema("int32"),
			"is_active":  boolSchema(),
			"featured": Schema{
				"type":        "boolean",
				"description": "公开定价卡推荐档高亮；与结账无关。",
			},
			"listed": Schema{
				"type":        "boolean",
				"description": "是否出现在公开定价页；关闭后仍可结账，适合内部测试档。",
			},
			"price_monthly_cents": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "月价（单位为分）；0 表示不可购买。",
			},
			"price_quarterly_cents": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "季价展示值（单位为分）。",
			},
			"price_yearly_cents": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "年价展示值（单位为分）。",
			},
			"quota_json": Schema{
				"type":        "string",
				"description": "配额维度快照 JSON（dimension -> 上限；0 表示无限）。",
			},
			"duration_days": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "周期套餐有效期天数；0 表示永久。",
			},
			"current_benefit_id": Schema{
				"type":        "integer",
				"format":      "uint64",
				"nullable":    true,
				"description": "当前生效的不可变套餐权益版本 ID，供下单或发码时显式确认权益快照。",
			},
			"current_benefit_version_no": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "当前不可变权益版本号。",
			},
			"created_at": stringSchema("date-time"),
			"updated_at": stringSchema("date-time"),
		}),
		"PlanListData": objectSchema([]string{"plans"}, map[string]any{
			"plans": arraySchema(schemaRef("Plan")),
		}),
		"BillingOrder": objectSchema([]string{"id", "order_no", "user_id", "plan_id", "duration", "amount_cents", "status", "provider", "provider_trade_no", "expire_at", "created_at"}, map[string]any{
			"id":                      integerSchema("uint64"),
			"order_no":                stringSchema(""),
			"user_id":                 integerSchema("uint64"),
			"plan_id":                 integerSchema("uint64"),
			"benefit_id":              nullable(integerSchema("uint64")),
			"confirmed_duration_days": integerSchema("int64"),
			"duration_policy":         stringSchema(""),
			"sale_config_rev":         integerSchema("int64"),
			"duration":                stringSchema(""),
			"amount_cents":            integerSchema("int64"),
			"status": Schema{
				"type":        "string",
				"description": "pending / paid / expired / cancelled / manual_review。",
			},
			"provider":          stringSchema(""),
			"provider_trade_no": stringSchema(""),
			"paid_at":           nullable(stringSchema("date-time")),
			"expire_at":         stringSchema("date-time"),
			"created_at":        stringSchema("date-time"),
			"claim_note": Schema{
				"type":        "string",
				"description": "人工核销申请时用户提交的付款凭证备注；未申请核销时为空串。",
			},
			"plan_name": Schema{
				"type":        "string",
				"description": "下单时套餐显示名；套餐下架后仍按当前名称回填，空则回退 code。",
			},
			"user_email": Schema{
				"type":        "string",
				"description": "管理员订单列表附带的下单用户邮箱；用户本人列表不返回。",
			},
		}),
		"BillingOrderPage": pageSchema(schemaRef("BillingOrder")),
		"CheckoutRequest": objectSchema([]string{"expected_cents"}, map[string]any{
			"kind": Schema{"type": "string", "enum": []string{"plan", "topup"}}, "request_id": stringSchema(""), "expected_cents": integerSchema("int64"),
			"plan_id":             integerSchema("uint64"),
			"expected_benefit_id": integerSchema("uint64"),
			"duration": Schema{
				"type":        "string",
				"description": "monthly / quarterly / yearly。",
			},
			"provider": Schema{
				"type":        "string",
				"description": "套餐可使用 epay、manual 或 wallet，充值仅可使用外部通道。金额由服务端核算。",
			},
		}),
		"CheckoutData": objectSchema([]string{"order", "provider"}, map[string]any{
			"order":    schemaRef("BillingOrder"),
			"provider": stringSchema(""),
			"pay_url": Schema{
				"type":        "string",
				"description": "易支付收银跳转地址；仅 epay 通道返回。",
			},
			"instructions": Schema{
				"type":        "string",
				"description": "人工核销指引；仅 manual 通道返回。",
			},
		}),
		"ManualClaimRequest": objectSchema([]string{"order_no", "note"}, map[string]any{
			"order_no": stringSchema(""),
			"note": Schema{
				"type":        "string",
				"maxLength":   500,
				"description": "付款凭证备注。",
			},
		}),
		"LedgerEntry": objectSchema([]string{"id", "delta_cents", "reason", "ref_id", "created_at"}, map[string]any{
			"id":          integerSchema("uint64"),
			"delta_cents": integerSchema("int64"),
			"delta_calls": integerSchema("int64"), "note": stringSchema(""), "api_key_id": nullable(integerSchema("int64")), "operation_id": nullable(integerSchema("int64")),
			"reason":     stringSchema(""),
			"ref_id":     stringSchema(""),
			"created_at": stringSchema("date-time"),
		}),
		"LedgerEntryPage": pageSchema(schemaRef("LedgerEntry")),
		"BalanceData": objectSchema([]string{"balance_cents", "entries", "api_calls", "api_pack_calls", "api_pack_cents", "topup_cents", "domain_unit_cents"}, map[string]any{
			"api_calls": integerSchema("int64"), "api_pack_calls": integerSchema("int64"), "api_pack_cents": integerSchema("int64"),
			"topup_cents": integerSchema("int64"), "domain_unit_cents": integerSchema("int64"),
			"effective_plan": nullable(schemaRef("Plan")), "plan_expires_at": nullable(stringSchema("date-time")),
			"balance_cents": Schema{
				"type":        "integer",
				"format":      "int64",
				"description": "余额（单位为分）。",
			},
			"entries": schemaRef("LedgerEntryPage"),
		}),
		"BillingTimelineItem": objectSchema([]string{"id", "record_type", "category", "reason", "status", "amount_cents", "delta_cents", "delta_calls", "call_count", "created_at"}, map[string]any{
			"id": stringSchema(""),
			"record_type": Schema{
				"type":        "string",
				"enum":        []string{"order", "ledger", "api_call_summary"},
				"description": "记录来源类型：order（订单）、ledger（独立流水或逐条调用明细）、api_call_summary（按本地日与 API Key 汇总的调用扣减）。",
			},
			"category": Schema{
				"type":        "string",
				"enum":        []string{"orders", "wallet", "api_calls"},
				"description": "归属分类：orders / wallet / api_calls。",
			},
			"reason": stringSchema(""),
			"status": Schema{
				"type":        "string",
				"enum":        []string{"pending", "manual_review", "paid", "cancelled", "expired", "completed"},
				"description": "记录状态：pending / manual_review / paid / cancelled / expired / completed。",
			},
			"amount_cents":     integerSchema("int64"),
			"delta_cents":      integerSchema("int64"),
			"delta_calls":      integerSchema("int64"),
			"call_count":       integerSchema("int64"),
			"order_id":         integerSchema("uint64"),
			"order_no":         stringSchema(""),
			"order_kind":       stringSchema(""),
			"plan_id":          integerSchema("uint64"),
			"plan_name":        stringSchema(""),
			"duration":         stringSchema(""),
			"provider":         stringSchema(""),
			"expire_at":        stringSchema("date-time"),
			"rejection_reason": stringSchema(""),
			"api_key_id":       integerSchema("uint64"),
			"api_key_name":     stringSchema(""),
			"operation_id":     integerSchema("uint64"),
			"ref_id":           stringSchema(""),
			"note":             stringSchema(""),
			"created_at":       stringSchema("date-time"),
		}),
		"BillingTimelineSummary": objectSchema([]string{"total", "pending_action", "credit_count", "debit_count", "api_calls_total"}, map[string]any{
			"total":           integerSchema("int64"),
			"pending_action":  integerSchema("int64"),
			"credit_count":    integerSchema("int64"),
			"debit_count":     integerSchema("int64"),
			"api_calls_total": integerSchema("int64"),
		}),
		"BillingTimelinePage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("BillingTimelineItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("BillingTimelineSummary"),
		}),
		"MailPlaneFamily": objectSchema([]string{"family", "sell_enabled", "reclaim_hours"}, map[string]any{
			"family":        stringSchema(""),
			"sell_enabled":  boolSchema(),
			"bind_enabled":  boolSchema(),
			"reclaim_hours": integerSchema("int32"),
		}),
		"MailPlanesData": objectSchema([]string{"domain_enabled", "domain_unit_cents", "advanced_enabled", "advanced_buy_min", "advanced_buy_max", "domain_buy_min", "domain_buy_max", "domain_ttl_min_hours", "domain_ttl_max_hours", "families"}, map[string]any{
			"domain_enabled":       boolSchema(),
			"advanced_enabled":     boolSchema(),
			"advanced_buy_min":     integerSchema("int32"),
			"advanced_buy_max":     integerSchema("int32"),
			"domain_buy_min":       integerSchema("int32"),
			"domain_buy_max":       integerSchema("int32"),
			"domain_ttl_min_hours": integerSchema("int32"),
			"domain_ttl_max_hours": integerSchema("int32"),
			"domain_unit_cents":    integerSchema("int64"),
			"families":             arraySchema(schemaRef("MailPlaneFamily")),
		}),
		"AdvancedCatalogItem": objectSchema([]string{"family", "sell_enabled", "available", "unit_cents", "discount_bps", "amount_cents", "lease_hours"}, map[string]any{
			"unit_cents": integerSchema("int64"), "discount_bps": integerSchema("int64"), "amount_cents": integerSchema("int64"), "lease_hours": integerSchema("int32"),
			"family":       stringSchema(""),
			"sell_enabled": boolSchema(),
			"available":    integerSchema("int64"),
		}),
		"AdvancedCatalogData": objectSchema([]string{"items"}, map[string]any{
			"items": arraySchema(schemaRef("AdvancedCatalogItem")),
		}),
		"AdvancedPurchaseRequest": objectSchema([]string{"family", "count", "terms_version", "request_id", "expected_cents", "expected_hours"}, map[string]any{
			"request_id": stringSchema(""), "expected_cents": integerSchema("int64"), "expected_hours": integerSchema("int32"),
			"terms_version": stringSchema(""),
			"family":        stringSchema(""),
			"count":         integerSchema("int32"),
		}),
		"AdvancedPurchaseItem": objectSchema([]string{"id", "address", "family", "provider_kind", "expires_at"}, map[string]any{
			"id":            integerSchema("uint64"),
			"address":       stringSchema(""),
			"family":        stringSchema(""),
			"provider_kind": stringSchema(""),
			"expires_at":    stringSchema("date-time"),
		}),
		"AdvancedPurchaseData": objectSchema([]string{"items"}, map[string]any{
			"items": arraySchema(schemaRef("AdvancedPurchaseItem")),
		}),
		"RemotePullAllResult": objectSchema([]string{"imported", "complete", "folders"}, map[string]any{
			"imported":       integerSchema("int32"),
			"complete":       boolSchema(),
			"folders":        arraySchema(stringSchema("")),
			"stopped_reason": Schema{"type": "string", "enum": []string{"storage_exhausted"}},
		}),
		"CDKRedeemRequest": objectSchema([]string{"code"}, map[string]any{
			"code": stringSchema(""),
		}),
		"CDKRedemption": objectSchema([]string{"id", "code_prefix", "code_type", "created_at"}, map[string]any{
			"id":          integerSchema("uint64"),
			"code_prefix": stringSchema(""),
			"code_type":   stringSchema(""),
			"created_at":  stringSchema("date-time"),
		}),
		"CDKRedemptionSummary": objectSchema([]string{"total", "balance_count", "plan_count"}, map[string]any{
			"total":         integerSchema("int64"),
			"balance_count": integerSchema("int64"),
			"plan_count":    integerSchema("int64"),
		}),
		"CDKRedemptionPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("CDKRedemption")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("CDKRedemptionSummary"),
		}),
		"FeedbackTicketRequest": objectSchema([]string{"subject", "body"}, map[string]any{
			"subject": stringSchema(""),
			"body":    stringSchema(""),
		}),
		"FeedbackReplyRequest": objectSchema([]string{"body"}, map[string]any{
			"body": stringSchema(""),
		}),
		"FeedbackMessage": objectSchema([]string{"id", "author_id", "author_role", "body", "created_at"}, map[string]any{
			"id":          integerSchema("uint64"),
			"author_id":   integerSchema("uint64"),
			"author_role": stringSchema(""),
			"body":        stringSchema(""),
			"created_at":  stringSchema("date-time"),
		}),
		"FeedbackTicket": objectSchema([]string{"id", "subject", "status", "last_author_role", "created_at"}, map[string]any{
			"id":               integerSchema("uint64"),
			"subject":          stringSchema(""),
			"status":           stringSchema(""),
			"last_message_at":  stringSchema("date-time"),
			"last_author_role": stringSchema(""),
			"closed_at":        stringSchema("date-time"),
			"created_at":       stringSchema("date-time"),
			"messages":         arraySchema(schemaRef("FeedbackMessage")),
		}),
		"FeedbackTicketPage": pageSchema(schemaRef("FeedbackTicket")),
		"LeavePoolRequest":   objectSchema([]string{"ledger_id"}, map[string]any{"ledger_id": Schema{"type": "integer", "format": "int64", "minimum": 1}}),
		"DonationAccount": objectSchema([]string{"stage", "factor_bps", "growth_days", "bonus_days", "draws_available", "growing"}, map[string]any{
			"stage": stringSchema(""), "factor_bps": integerSchema("int64"), "growth_days": integerSchema("int64"),
			"bonus_days": integerSchema("int64"), "draws_available": integerSchema("int64"), "growing": boolSchema(),
		}),
		"DonateRewardsMeData": objectSchema([]string{"donate_blocked", "donate_exit_count", "exit_limit", "min_stay_days"}, map[string]any{
			"account":         schemaRef("DonationAccount"),
			"commitment_days": integerSchema("int32"), "repair_days": integerSchema("int32"), "violation_days": integerSchema("int32"),
			"revision": stringSchema(""), "violations": arraySchema(objectSchema([]string{"id", "ledger_id", "reason", "expires_at", "created_at"}, map[string]any{"id": integerSchema("int64"), "ledger_id": integerSchema("int64"), "reason": stringSchema(""), "created_at": stringSchema("date-time"), "expires_at": stringSchema("date-time")})),
			"dns": Schema{"type": "object", "additionalProperties": true}, "last_draw": Schema{"type": "object", "additionalProperties": true},
			"donate_blocked":    boolSchema(),
			"donate_exit_count": integerSchema("int32"),
			"exit_limit":        integerSchema("int32"),
			"min_stay_days":     integerSchema("int32"),
			"ledgers":           arraySchema(Schema{"type": "object", "required": []string{"id", "domain_id"}, "properties": map[string]any{"id": integerSchema("uint64"), "domain_id": integerSchema("uint64")}, "additionalProperties": true}),
			"history":           arraySchema(Schema{"type": "object", "additionalProperties": true}),
			"machine_json":      Schema{"type": "string", "description": "奖池配置，缺省的 base_cents、base_api_calls 和 base_draws 按 0 计算。"},
		}),
		"DonateDrawRequest": objectSchema(nil, map[string]any{
			"request_id": Schema{
				"type":        "string",
				"description": "可选的幂等请求号；相同 request_id 重放返回同一次抽奖结果而不重复扣次或发奖。",
			},
		}),
		"DonateDrawData": objectSchema([]string{"prize_id", "prize_kind", "granted", "draws_available", "stage", "growth_days", "draw_id"}, map[string]any{
			"prize_id":        stringSchema(""),
			"prize_kind":      stringSchema(""),
			"prize":           Schema{"type": "object", "additionalProperties": true},
			"granted":         boolSchema(),
			"draws_available": integerSchema("int32"),
			"stage":           stringSchema(""),
			"growth_days":     integerSchema("int32"),
			"draw_id":         integerSchema("uint64"),
		}),
		"DomainPurchaseRequest": objectSchema([]string{"count", "ttl_hours"}, map[string]any{
			"payment_mode":  Schema{"type": "string", "enum": []string{"plan", "balance", "combined"}},
			"terms_version": stringSchema(""), "request_id": stringSchema(""), "expected_cents": integerSchema("int64"),
			"expected_covered": integerSchema("int64"), "expected_unit_cents": integerSchema("int64"),
			"prefix":       stringSchema(""),
			"domain":       stringSchema(""),
			"address_type": stringSchema(""),
			"subdomain":    stringSchema(""),
			"count":        integerSchema("int32"),
			"ttl_hours":    integerSchema("int32"),
		}),
		"DomainPurchaseItem": objectSchema([]string{"id", "email"}, map[string]any{
			"id":         integerSchema("uint64"),
			"email":      stringSchema("email"),
			"expires_at": nullable(stringSchema("date-time")),
		}),
		"DomainPurchaseData": objectSchema([]string{"items"}, map[string]any{
			"items": arraySchema(schemaRef("DomainPurchaseItem")),
		}),
	}
}

func EnvelopeSchemas() map[string]Schema {
	dataSchemas := map[string]string{
		"EnvelopeHealth":               "HealthData",
		"EnvelopeVersion":              "VersionData",
		"EnvelopeAvailableDomains":     "AvailableDomainsData",
		"EnvelopeGenerateEmail":        "GenerateEmailData",
		"EnvelopeMailboxPage":          "MailboxPage",
		"EnvelopeMailboxDelete":        "DeleteMailboxData",
		"EnvelopeMessagePage":          "MessagePage",
		"EnvelopeNextEmail":            "NextEmailData",
		"EnvelopeMessageDetail":        "MessageDetail",
		"EnvelopeMarkRead":             "MarkReadData",
		"EnvelopeDeleteMessage":        "DeleteMessageData",
		"EnvelopeClearEmails":          "ClearEmailsData",
		"EnvelopeStats":                "StatsData",
		"EnvelopePublicStats":          "PublicStatsData",
		"EnvelopeShareLink":            "ShareLink",
		"EnvelopeShareLinkPage":        "ShareLinkPage",
		"EnvelopeBulkCreateShareLinks": "BulkCreateShareLinksData",
		"EnvelopeBulkDeleteShareLinks": "BulkDeleteShareLinksData",
		"EnvelopeRevealShareLinks":     "RevealShareLinksData",
		"EnvelopeShareLinkAccessLogs":  "ShareLinkAccessLogPage",
		"EnvelopeWebhook":              "WebhookEndpoint",
		"EnvelopeWebhookPage":          "WebhookEndpointPage",
		"EnvelopeWebhookDelivery":      "WebhookDelivery",
		"EnvelopeWebhookDeliveries":    "WebhookDeliveryPage",
		"EnvelopeDeleted":              "DeletedData",
		"EnvelopeOk":                   "OkData",
		"EnvelopeRemoteExportVerify":   "RemoteExportVerifyData",
		"EnvelopeRemoteConnection":     "RemoteConnection",
		"EnvelopeRemoteSyncResult":     "RemoteSyncResult",
		"EnvelopeRemoteBatchImport":    "RemoteBatchImportData",
		"EnvelopeRemoteBulkResults":    "RemoteBulkResultsData",
		"EnvelopeRemoteImportJob":      "RemoteImportJob",
		"EnvelopeRemoteImportJobStop":  "RemoteImportJobStopData",
		"EnvelopeRemoteLiveResult":     "RemoteLiveResult",
		"EnvelopeRemoteBulkRead":       "RemoteBulkReadResult",
		"EnvelopeRemoteCopyDetail":     "RemoteCopyDetail",
		"EnvelopeRemoteMailList":       "RemoteMailListData",
		"EnvelopeRemoteMailNext":       "RemoteMailNextData",
		"EnvelopeRemoteGroup":          "RemoteConnectionGroup",
		"EnvelopeRemoteTag":            "RemoteConnectionTag",
		"EnvelopeGeneric":              "GenericData",
		"EnvelopeCDKRedemption":        "CDKRedemption",
		"EnvelopeCDKRedemptionPage":    "CDKRedemptionPage",
		"EnvelopeFeedbackTicketPage":   "FeedbackTicketPage",
		"EnvelopeFeedbackTicket":       "FeedbackTicket",
		"EnvelopeFeedbackMessage":      "FeedbackMessage",
		"EnvelopeDonateRewardsMe":      "DonateRewardsMeData",
		"EnvelopeDonateDraw":           "DonateDrawData",
		"EnvelopeDomainPurchase":       "DomainPurchaseData",
	}
	out := map[string]Schema{}
	for envelopeName, dataName := range dataSchemas {
		out[envelopeName] = envelopeSchema(schemaRef(dataName))
	}
	out["EnvelopeDomain"] = envelopeSchema(schemaRef("Domain"))
	out["EnvelopeRemoteImportJobs"] = envelopeSchema(arraySchema(schemaRef("RemoteImportJob")))
	out["EnvelopeRemoteImportLogs"] = envelopeSchema(arraySchema(schemaRef("RemoteImportLog")))
	out["EnvelopeRemoteRefreshLogs"] = envelopeSchema(arraySchema(schemaRef("RemoteRefreshLog")))
	out["EnvelopeRemoteConnections"] = envelopeSchema(arraySchema(schemaRef("RemoteConnection")))
	out["EnvelopeRemoteMessages"] = envelopeSchema(arraySchema(schemaRef("MessageSummary")))
	out["EnvelopeRemoteAliases"] = envelopeSchema(arraySchema(schemaRef("RemoteAlias")))
	out["EnvelopeRemoteGroups"] = envelopeSchema(arraySchema(schemaRef("RemoteConnectionGroup")))
	out["EnvelopeRemoteTags"] = envelopeSchema(arraySchema(schemaRef("RemoteConnectionTag")))
	out["EnvelopeQuotaUsage"] = envelopeSchema(arraySchema(schemaRef("QuotaUsageItem")))
	out["EnvelopeMailPlanes"] = envelopeSchema(schemaRef("MailPlanesData"))
	out["EnvelopeAdvancedCatalog"] = envelopeSchema(schemaRef("AdvancedCatalogData"))
	out["EnvelopeAdvancedPurchase"] = envelopeSchema(schemaRef("AdvancedPurchaseData"))
	out["EnvelopeRemotePullAll"] = envelopeSchema(schemaRef("RemotePullAllResult"))
	out["RemoteImportError"] = envelopeSchema(nullable(objectSchema([]string{"imported", "complete", "stopped_reason"}, map[string]any{
		"imported":       Schema{"type": "integer", "minimum": 1},
		"complete":       Schema{"type": "boolean", "enum": []bool{false}},
		"stopped_reason": Schema{"type": "string", "enum": []string{"incomplete"}},
	})))
	out["EnvelopePlanList"] = envelopeSchema(schemaRef("PlanListData"))
	out["EnvelopeCheckout"] = envelopeSchema(schemaRef("CheckoutData"))
	out["EnvelopeBillingOrder"] = envelopeSchema(schemaRef("BillingOrder"))
	out["EnvelopeBillingOrderPage"] = envelopeSchema(schemaRef("BillingOrderPage"))
	out["EnvelopeBillingBalance"] = envelopeSchema(schemaRef("BalanceData"))
	out["EnvelopeBillingTimelinePage"] = envelopeSchema(schemaRef("BillingTimelinePage"))
	out["EnvelopePublicShared"] = envelopeSchema(Schema{"oneOf": []any{
		schemaRef("PublicSharedLocked"),
		schemaRef("PublicSharedMailbox"),
		schemaRef("PublicSharedRemoteConnection"),
	}})
	out["EnvelopePublicSharedMailboxMessages"] = envelopeSchema(schemaRef("MessagePage"))
	out["EnvelopePublicSharedMailboxMessage"] = envelopeSchema(schemaRef("PublicSharedMailboxMessage"))
	return out
}

func AllSchemas() map[string]Schema {
	out := Schemas()
	out["ExtractorPreviewRequest"] = objectSchema([]string{"pattern", "sample"}, map[string]any{
		"name": stringSchema(""), "label": stringSchema(""), "enabled": boolSchema(),
		"pattern": stringSchema(""), "flags": stringSchema(""), "result_mode": stringSchema(""),
		"capture_group_index": integerSchema("int32"), "target_fields": arraySchema(stringSchema("")),
		"sender_contains": stringSchema(""), "subject_contains": stringSchema(""), "sort_order": integerSchema("int32"),
		"sample": objectSchema(nil, map[string]any{"from": stringSchema(""), "subject": stringSchema(""), "text": stringSchema(""), "html": stringSchema("")}),
	})
	out["EnvelopeExtractorPreview"] = envelopeSchema(objectSchema([]string{"matches"}, map[string]any{
		"matches": arraySchema(objectSchema([]string{"source_field", "value"}, map[string]any{"source_field": stringSchema(""), "value": stringSchema("")})),
	}))
	addBatchSchemas(out)
	addPurchaseSchemas(out)
	for name, schema := range EnvelopeSchemas() {
		out[name] = schema
	}
	return out
}

func pageSchema(item any) Schema {
	return objectSchema([]string{"items", "page", "per_page", "total", "total_pages"}, map[string]any{
		"items":       arraySchema(item),
		"page":        integerSchema("int32"),
		"per_page":    integerSchema("int32"),
		"total":       integerSchema("int64"),
		"total_pages": integerSchema("int32"),
	})
}

func writeOnlyStringSchema(format string) Schema {
	schema := stringSchema(format)
	schema["writeOnly"] = true
	return schema
}
