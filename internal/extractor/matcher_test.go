package extractor

import (
	"slices"
	"testing"
)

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

func TestParseTargetFields(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want []TargetField
	}{
		{name: "empty", raw: "", want: nil},
		{name: "whitespace only", raw: " \t\r\n ", want: nil},
		{name: "empty json array", raw: "[]", want: nil},
		{name: "blank parts", raw: " , , ", want: nil},
		{name: "comma separated", raw: "subject,text,html", want: []TargetField{TargetSubject, TargetText, TargetHTML}},
		{name: "json array", raw: `["subject","text","html"]`, want: []TargetField{TargetSubject, TargetText, TargetHTML}},
		{name: "comma with whitespace", raw: " subject , , text , html ", want: []TargetField{TargetSubject, TargetText, TargetHTML}},
		{name: "json array with whitespace", raw: ` [ " subject " , "" , "text" , " html " ] `, want: []TargetField{TargetSubject, TargetText, TargetHTML}},
		{name: "comma duplicates keep first order", raw: "html,subject,html,text,subject", want: []TargetField{TargetHTML, TargetSubject, TargetText}},
		{name: "json duplicates keep first order", raw: `["html","subject","html","text","subject"]`, want: []TargetField{TargetHTML, TargetSubject, TargetText}},
		{name: "single comma item", raw: "from", want: []TargetField{TargetFrom}},
		{name: "single json item", raw: `["subject"]`, want: []TargetField{TargetSubject}},
		{name: "malformed bracketed fallback", raw: "[subject,text", want: []TargetField{TargetField("[subject"), TargetText}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseTargetFields(tc.raw)
			if tc.want == nil {
				if got != nil {
					t.Fatalf("ParseTargetFields(%q) = %#v, want nil", tc.raw, got)
				}
				return
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("ParseTargetFields(%q) = %#v, want %#v", tc.raw, got, tc.want)
			}
		})
	}
}
