package extractor

import (
	"errors"
	"strings"
	"testing"
)

func TestEvaluatePreviewCases(t *testing.T) {
	sample := MessageContent{Text: "RED BLUE"}
	for _, pattern := range []string{`[A-Z]+`, `RED|BLUE`} {
		rows, err := Evaluate(RuleInput{Enabled: true, Pattern: pattern, ResultMode: ResultFirst}, sample)
		if err != nil || len(rows) != 1 || rows[0].SourceField != TargetText || rows[0].Value != "RED" {
			t.Fatalf("first match for %q = %+v, %v", pattern, rows, err)
		}
	}
	_, err := Evaluate(RuleInput{Enabled: true, Pattern: `RED(?= )`}, sample)
	if !errors.Is(err, ErrInvalidPattern) {
		t.Fatalf("lookahead error = %v", err)
	}
}

func TestEvaluateInvalidRulesBeforeScope(t *testing.T) {
	for _, rule := range []RuleInput{
		{Pattern: `RED(?= )`}, {Pattern: strings.Repeat("中", 171)},
		{Pattern: `RED`, Flags: "g"}, {Pattern: `RED`, ResultMode: "unknown"},
		{Pattern: `(RED)`, ResultMode: ResultCapture, CaptureGroupIndex: 2},
		{Pattern: `(RED)`, ResultMode: ResultCapture, CaptureGroupIndex: -1},
		{Pattern: `RED`, TargetFields: []TargetField{"body"}},
		{Pattern: `RED`, TargetFields: []TargetField{TargetText, TargetText}},
	} {
		rule.SenderContains = "no-match"
		rule.Enabled = true
		if _, err := Evaluate(rule, MessageContent{Text: "RED BLUE"}); err == nil {
			t.Errorf("invalid rule accepted: %+v", rule)
		}
	}
}

func TestEvaluateReturnsOnePersistableRowPerMatch(t *testing.T) {
	rule := RuleInput{Name: "colors", Enabled: true, Pattern: `[A-Z]+`, ResultMode: ResultAll,
		TargetFields: []TargetField{TargetText, TargetSubject}, SenderContains: "Example.test", SubjectContains: "green"}
	sample := MessageContent{Subject: "GREEN", From: "shop@example.test", Text: "RED BLUE"}
	rows, err := Evaluate(rule, sample)
	if err != nil || len(rows) != 3 || rows[0].Value != "RED" || rows[1].Value != "BLUE" || rows[2].Value != "GREEN" || rows[2].SourceField != TargetSubject {
		t.Fatalf("all matches = %+v, %v", rows, err)
	}
	sample.Text = strings.Repeat("RED ", 30)
	rows, err = Evaluate(rule, sample)
	if err != nil || len(rows) != 26 || rows[25].Value != "GREEN" {
		t.Fatalf("per-field limit = %d, %v", len(rows), err)
	}
	rule.Enabled = false
	if rows, err = Evaluate(rule, sample); err != nil || len(rows) != 0 {
		t.Fatalf("disabled rule matched: %+v, %v", rows, err)
	}
}

func TestEvaluateCaptureFlagsAndBounds(t *testing.T) {
	rule := RuleInput{Enabled: true, Pattern: `^order: (.+)$`, Flags: "im", ResultMode: ResultCapture, CaptureGroupIndex: 1}
	sample := MessageContent{Text: "运单\nOrder: RED\nOrder: BLUE"}
	rows, err := Evaluate(rule, sample)
	if err != nil || len(rows) != 1 || rows[0].Value != "RED" {
		t.Fatalf("capture = %+v, %v", rows, err)
	}
	sample.Text = strings.Repeat(" \n", maxSearchableBodySize/2) + "Order: RED"
	if rows, err = Evaluate(rule, sample); err != nil || len(rows) != 0 {
		t.Fatalf("matched outside body limit: %+v, %v", rows, err)
	}
}
