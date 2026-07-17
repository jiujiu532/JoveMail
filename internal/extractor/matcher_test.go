package extractor

import "testing"

func TestEvaluateCodeFromSubject(t *testing.T) {
	matches, err := Evaluate(RuleInput{
		Name:         "code",
		Label:        "验证码",
		Enabled:      true,
		Pattern:      `\d{6}`,
		ResultMode:   ResultFirst,
		TargetFields: []TargetField{TargetSubject},
	}, MessageContent{Subject: "您的验证码是 123456"})
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 1 || matches[0].Value != "123456" {
		t.Fatalf("%+v", matches)
	}
}

func TestEvaluateScopeSender(t *testing.T) {
	matches, err := Evaluate(RuleInput{
		Name:           "code",
		Enabled:        true,
		Pattern:        `\d{6}`,
		SenderContains: "github.com",
		TargetFields:   []TargetField{TargetText},
	}, MessageContent{From: "noreply@example.com", Text: "code 111111"})
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 0 {
		t.Fatalf("expected no match, got %+v", matches)
	}
}
