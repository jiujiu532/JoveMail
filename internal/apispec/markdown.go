package apispec

import "strings"

// Markdown 生成 /api/docs.md。按 8 章骨架编排各章生成函数，路径/参数/示例从注册表派生。
func Markdown(cfg Config) string {
	chapters := []string{
		markdownIntro(cfg),
		quickstartChapter(cfg),
		conceptsChapter(cfg),
		scenarioVerificationCode(cfg),
		scenarioBulkMailboxes(cfg),
		scenarioConnectRemote(cfg),
		scenarioShareMailbox(cfg),
		referenceChapter(cfg),
		errorsChapter(),
	}
	return strings.Join(chapters, "\n\n")
}

func markdownIntro(cfg Config) string {
	baseURL := normalizedBaseURL(cfg.BaseURL)
	lines := []string{
		"# JoveMail API 助手指南",
		"",
		"本文档和 OpenAPI 文档来自同一份接口注册表。不要反向猜测服务、隐藏端点或未声明参数；只使用这里描述的公开 API 行为。",
		"",
		"API 基础 URL: `" + baseURL + "`",
		"Markdown 文档: `" + baseURL + "/api/docs.md`",
		"OpenAPI JSON: `" + baseURL + "/api/openapi.json`",
		"OpenAPI YAML: `" + baseURL + "/api/openapi.yaml`",
		"主自动化端点使用 `/api/` 前缀。",
		"JoveMail 是开源且可自部署的项目。复制示例到其他环境时，请把 Base URL 换成用户自己的 JoveMail 实例地址，不要假设存在固定官方 API 域名。",
		"",
		"## 目录",
		"",
		"1. [快速开始](#1-快速开始)",
		"2. [核心概念](#2-核心概念)",
		"3. [场景：接收注册验证码](#3-场景接收注册验证码)",
		"4. [场景：批量创建测试邮箱](#4-场景批量创建测试邮箱)",
		"5. [场景：接入已有 Gmail/Outlook](#5-场景接入已有-gmailoutlook)",
		"6. [场景：把邮箱分享给同事](#6-场景把邮箱分享给同事)",
		"7. [接口速查](#7-接口速查)",
		"8. [错误码与排查](#8-错误码与排查)",
	}
	return strings.Join(lines, "\n")
}

// operationByID 从注册表按 ID 查找操作。叙事正文中需要点名某端点时必须走这里，禁止手写第二份路径。
func operationByID(id string) Operation {
	for _, op := range Operations() {
		if op.ID == id {
			return op
		}
	}
	return Operation{}
}

// endpointRef 渲染「方法 + 展示路径」，用于正文交叉引用。
func endpointRef(op Operation) string {
	if op.ID == "" && op.Path == "" {
		return "`(unknown operation)`"
	}
	return "`" + op.Method + " " + op.DisplayPath() + "`"
}

func normalizedBaseURL(value string) string {
	baseURL := strings.TrimRight(strings.TrimSpace(value), "/")
	if baseURL == "" {
		return "http://localhost:3000"
	}
	return baseURL
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

// joinOperationsParams 合并多个操作的参数表，用于场景章「关键参数」。
func joinOperationsParams(ops ...Operation) string {
	var parts []string
	for _, op := range ops {
		if op.ID == "" {
			continue
		}
		parts = append(parts, operationParamsSection(op))
	}
	return strings.Join(parts, "\n\n")
}
