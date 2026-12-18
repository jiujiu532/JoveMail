package batchreview

import (
	"regexp"
	"strings"

	"jovemail/internal/models"
)

var (
	parcelField    = regexp.MustCompile(`(?i)^(本次包裹|current parcel|parcel)(?:\s*[:：]\s*|\s+)([^\s,，;；:：]+)$`)
	parcelLabel    = regexp.MustCompile(`(?i)本次包裹|\bcurrent\s+parcel\b|(?:^|[,，;；:：•-]\s*)parcel\s+|\bparcel\s*[:：]`)
	orderField     = regexp.MustCompile(`(?i)^(订单|order)\s*[:：]\s*[^\s,，;；:：]+$`)
	historySubject = regexp.MustCompile(`(?i)^(re|fw|fwd|回复|转发)\s*[:：]|历史|引用|上次|上批|相关包裹|\b(history|previous|quoted|related)\b`)
)

// 人工可以核实不明确的候选，但不能把明确属于其他目标的信改判为本次。
func eligibleForCorrection(m *models.Message, expected string) bool {
	match, possible := attribution(m, expected)
	return match || possible
}

// 精准模式只采信完整标识或独立的本次字段。普通提及、引用和矛盾信息留给人工；
// 有疑似来信不妨碍稍后出现的明确通知，也不能将明确的其他包裹算成本次。
func attribution(m *models.Message, expected string) (match, possible bool) {
	if expected == "" {
		return false, true
	}
	subject, body := strings.TrimSpace(m.Subject), strings.TrimSpace(m.TextContent)
	mentioned := hasValue(subject, expected) || hasValue(body, expected)
	if historySubject.MatchString(subject) {
		return false, true
	}
	var parcel string
	if fields := parcelField.FindStringSubmatch(subject); fields != nil {
		parcel = fields[2]
	} else if parcelLabel.MatchString(subject) {
		// 主题或正文中夹杂的包裹字段可能与另一处冲突，不能凭单侧标识自动确认。
		return false, true
	}
	// 正文中的本次字段只认独立模板，前面可有订单行。其他上下文可能是引文。
	plain := true
	for line := range strings.SplitSeq(body, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || orderField.MatchString(line) {
			continue
		}
		if fields := parcelField.FindStringSubmatch(line); fields != nil {
			if !plain || parcel != "" || strings.EqualFold(fields[1], "parcel") {
				return false, true
			}
			parcel = fields[2]
		} else if hasValue(line, expected) || parcelLabel.MatchString(line) {
			if body == expected && parcel == "" && !hasValue(subject, expected) {
				return true, false
			}
			return false, true
		}
		plain = false
	}
	if parcel != "" {
		if parcel != expected {
			return false, mentioned
		}
		if hasValue(subject, expected) && !parcelField.MatchString(subject) {
			return false, true
		}
		return true, false
	}
	if subject == expected {
		return true, false
	}
	return false, true
}
