package extractor

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	maxPatternLength      = 512
	maxSearchableBodySize = 128 * 1024
)

var (
	ErrInvalidPattern = errors.New("extractor: invalid pattern")
	ErrInvalidRule    = errors.New("extractor: invalid rule")
	ErrInvalidFlags   = errors.New("extractor: invalid flags")
	ErrInvalidFields  = errors.New("extractor: invalid target fields")
	ErrInvalidMode    = errors.New("extractor: invalid result mode")
	ErrInvalidCapture = errors.New("extractor: invalid capture group")
)

type TargetField string

const (
	TargetSubject TargetField = "subject"
	TargetFrom    TargetField = "from"
	TargetText    TargetField = "text"
	TargetHTML    TargetField = "html"
)

// ParseTargetFields 解析数据库中存储的目标字段，同时兼容逗号分隔与历史 JSON 字符串数组格式。
func ParseTargetFields(raw string) []TargetField {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	var parts []string
	parsedJSON := false
	if strings.HasPrefix(trimmed, "[") {
		var arr []string
		if err := json.Unmarshal([]byte(trimmed), &arr); err == nil {
			parts = arr
			parsedJSON = true
		}
	}
	if !parsedJSON {
		parts = strings.Split(trimmed, ",")
	}
	out := make([]TargetField, 0, len(parts))
	seen := make(map[TargetField]bool, len(parts))
	for _, part := range parts {
		p := strings.TrimSpace(part)
		if p == "" {
			continue
		}
		field := TargetField(p)
		if seen[field] {
			continue
		}
		seen[field] = true
		out = append(out, field)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

type ResultMode string

const (
	ResultFirst   ResultMode = "first_match"
	ResultAll     ResultMode = "all_matches"
	ResultCapture ResultMode = "capture_group"
)

type RuleInput struct {
	Name              string
	Label             string
	Enabled           bool
	Pattern           string
	Flags             string
	ResultMode        ResultMode
	CaptureGroupIndex int
	TargetFields      []TargetField
	SenderContains    string
	SubjectContains   string
}

type MessageContent struct {
	Subject  string
	From     string
	Text     string
	HTML     string
	Mailbox  uint
	DomainID uint
}

type Match struct {
	RuleName    string
	Label       string
	SourceField TargetField
	Value       string
}

// Validate 与入站及试匹配共用编译与参数校验，保存停用规则时也执行。
func Validate(rule RuleInput) error {
	_, err := compileRule(rule)
	return err
}

func compileRule(rule RuleInput) (*regexp.Regexp, error) {
	if strings.TrimSpace(rule.Pattern) == "" || len(rule.Pattern) > maxPatternLength {
		return nil, ErrInvalidPattern
	}
	if utf8.RuneCountInString(rule.Name) > 120 || utf8.RuneCountInString(rule.Label) > 120 ||
		utf8.RuneCountInString(rule.SenderContains) > 255 || utf8.RuneCountInString(rule.SubjectContains) > 255 {
		return nil, ErrInvalidRule
	}
	for i, flag := range rule.Flags {
		if !strings.ContainsRune("ims", flag) || strings.ContainsRune(rule.Flags[:i], flag) {
			return nil, ErrInvalidFlags
		}
	}
	seen := make(map[TargetField]bool)
	for _, field := range rule.TargetFields {
		switch field {
		case TargetSubject, TargetText, TargetHTML, TargetFrom:
			if seen[field] {
				return nil, ErrInvalidFields
			}
			seen[field] = true
		default:
			return nil, ErrInvalidFields
		}
	}
	switch rule.ResultMode {
	case "", ResultFirst, ResultAll, ResultCapture:
	default:
		return nil, ErrInvalidMode
	}
	pattern := rule.Pattern
	if rule.Flags != "" {
		pattern = "(?" + rule.Flags + ")" + pattern
	}
	expr, err := regexp.Compile(pattern)
	if err != nil {
		return nil, ErrInvalidPattern
	}
	if rule.CaptureGroupIndex < 0 || (rule.ResultMode == ResultCapture && rule.CaptureGroupIndex > expr.NumSubexp()) {
		return nil, ErrInvalidCapture
	}
	return expr, nil
}

func Evaluate(rule RuleInput, content MessageContent) ([]Match, error) {
	if !rule.Enabled {
		return nil, nil
	}
	expr, err := compileRule(rule)
	if err != nil {
		return nil, err
	}
	if rule.SenderContains != "" && !strings.Contains(strings.ToLower(content.From), strings.ToLower(rule.SenderContains)) {
		return nil, nil
	}
	if rule.SubjectContains != "" && !strings.Contains(strings.ToLower(content.Subject), strings.ToLower(rule.SubjectContains)) {
		return nil, nil
	}
	mode := rule.ResultMode
	if mode == "" {
		mode = ResultFirst
	}
	fields := rule.TargetFields
	if len(fields) == 0 {
		fields = []TargetField{TargetSubject, TargetText, TargetHTML}
	}
	var out []Match
	for _, field := range fields {
		needle := fieldValue(field, content)
		if needle == "" {
			continue
		}
		if len(needle) > maxSearchableBodySize {
			end := maxSearchableBodySize
			for end > 0 && !utf8.RuneStart(needle[end]) {
				end--
			}
			needle = needle[:end]
		}
		items := run(expr, rule, field, needle, mode)
		out = append(out, items...)
		if mode == ResultFirst && len(items) > 0 {
			break
		}
	}
	return out, nil
}

func run(expr *regexp.Regexp, rule RuleInput, field TargetField, needle string, mode ResultMode) []Match {
	switch mode {
	case ResultAll:
		// 两条入站路径都按 Match.Value 逐行入库，不能把后续命中藏在子数组中。
		all := expr.FindAllString(needle, 25)
		rows := make([]Match, 0, len(all))
		for _, value := range all {
			rows = append(rows, Match{RuleName: rule.Name, Label: rule.Label, SourceField: field, Value: value})
		}
		return rows
	case ResultCapture:
		m := expr.FindStringSubmatch(needle)
		if len(m) == 0 {
			return nil
		}
		idx := rule.CaptureGroupIndex
		if idx < 0 || idx >= len(m) {
			return nil
		}
		return []Match{{RuleName: rule.Name, Label: rule.Label, SourceField: field, Value: m[idx]}}
	default:
		m := expr.FindStringSubmatch(needle)
		if len(m) == 0 {
			return nil
		}
		return []Match{{RuleName: rule.Name, Label: rule.Label, SourceField: field, Value: m[0]}}
	}
}

func fieldValue(field TargetField, content MessageContent) string {
	switch field {
	case TargetSubject:
		return content.Subject
	case TargetFrom:
		return content.From
	case TargetText:
		return content.Text
	case TargetHTML:
		return content.HTML
	default:
		return ""
	}
}
