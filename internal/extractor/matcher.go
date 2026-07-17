package extractor

import (
	"errors"
	"regexp"
	"strings"
)

const (
	maxPatternLength      = 512
	maxSearchableBodySize = 128 * 1024
)

var (
	ErrInvalidPattern = errors.New("extractor: invalid pattern")
	ErrInvalidRule    = errors.New("extractor: invalid rule")
)

type TargetField string

const (
	TargetSubject TargetField = "subject"
	TargetFrom    TargetField = "from"
	TargetText    TargetField = "text"
	TargetHTML    TargetField = "html"
)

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
	Values      []string
}

func Evaluate(rule RuleInput, content MessageContent) ([]Match, error) {
	if !rule.Enabled {
		return nil, nil
	}
	if strings.TrimSpace(rule.Pattern) == "" || len(rule.Pattern) > maxPatternLength {
		return nil, ErrInvalidPattern
	}
	if rule.SenderContains != "" && !strings.Contains(strings.ToLower(content.From), strings.ToLower(rule.SenderContains)) {
		return nil, nil
	}
	if rule.SubjectContains != "" && !strings.Contains(strings.ToLower(content.Subject), strings.ToLower(rule.SubjectContains)) {
		return nil, nil
	}
	expr, err := compilePattern(rule.Pattern, rule.Flags)
	if err != nil {
		return nil, ErrInvalidPattern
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
			needle = needle[:maxSearchableBodySize]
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
		all := expr.FindAllStringSubmatch(needle, 25)
		if len(all) == 0 {
			return nil
		}
		values := make([]string, 0, len(all))
		for _, m := range all {
			if len(m) > 0 {
				values = append(values, m[0])
			}
		}
		return []Match{{RuleName: rule.Name, Label: rule.Label, SourceField: field, Value: values[0], Values: values}}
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

func compilePattern(pattern, flags string) (*regexp.Regexp, error) {
	prefix := ""
	if strings.Contains(flags, "i") {
		prefix += "i"
	}
	if strings.Contains(flags, "m") {
		prefix += "m"
	}
	if strings.Contains(flags, "s") {
		prefix += "s"
	}
	if prefix != "" {
		pattern = "(?" + prefix + ")" + pattern
	}
	return regexp.Compile(pattern)
}
