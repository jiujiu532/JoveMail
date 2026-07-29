package httpapi

import "testing"

func TestBuildDNSDiffOptionsDefaultsNoDelete(t *testing.T) {
	opts, need := buildDNSDiffOptions("jovemail_mx", false, false)
	if opts.AllowDeletes || need {
		t.Fatalf("default mx must not allow deletes: %+v need=%v", opts, need)
	}
	if len(opts.RestrictCurrentTypes) != 1 || opts.RestrictCurrentTypes[0] != "MX" {
		t.Fatalf("restrict = %#v", opts.RestrictCurrentTypes)
	}

	opts, need = buildDNSDiffOptions("", false, false)
	if opts.AllowDeletes || need || len(opts.RestrictCurrentTypes) != 0 {
		t.Fatalf("custom default: %+v need=%v", opts, need)
	}
}

func TestBuildDNSDiffOptionsReplaceMX(t *testing.T) {
	opts, need := buildDNSDiffOptions("jovemail_mx", true, false)
	if !opts.AllowDeletes || !need {
		t.Fatalf("replace_mx: %+v need=%v", opts, need)
	}
	if len(opts.RestrictCurrentTypes) != 1 || opts.RestrictCurrentTypes[0] != "MX" {
		t.Fatalf("restrict = %#v", opts.RestrictCurrentTypes)
	}
}

func TestBuildDNSDiffOptionsCustomAllowDeletes(t *testing.T) {
	opts, need := buildDNSDiffOptions("custom", false, true)
	if !opts.AllowDeletes || !need {
		t.Fatalf("allow_deletes: %+v need=%v", opts, need)
	}
	// Custom allow_deletes does not force MX-only restriction.
	if len(opts.RestrictCurrentTypes) != 0 {
		t.Fatalf("restrict should be empty for custom: %#v", opts.RestrictCurrentTypes)
	}
}

func TestSanitizeDNSProviderError(t *testing.T) {
	if got := sanitizeDNSProviderError(nil); got != "" {
		t.Fatalf("nil => %q", got)
	}
	long := make([]byte, 300)
	for i := range long {
		long[i] = 'a'
	}
	got := sanitizeDNSProviderError(errString(string(long)))
	if len(got) > 220 {
		t.Fatalf("not truncated: %d", len(got))
	}
	got = sanitizeDNSProviderError(errString("Authorization Bearer super-secret-token"))
	if got != "provider request failed" {
		t.Fatalf("token leak? %q", got)
	}
}

func TestSanitizeDNSProviderErrorExtraKeywords(t *testing.T) {
	cases := []string{
		"upstream body api-key=sk-abc123",
		"Bearer xyz leaked",
		"client secret=super",
	}
	for _, raw := range cases {
		got := sanitizeDNSProviderError(errString(raw))
		if got != "provider request failed" {
			t.Fatalf("sanitize(%q)=%q", raw, got)
		}
		if got == raw {
			t.Fatalf("upstream raw leaked: %q", got)
		}
	}
	// 非敏感短文案可保留
	got := sanitizeDNSProviderError(errString("zone not found"))
	if got != "zone not found" {
		t.Fatalf("benign error mutated: %q", got)
	}
}

type errString string

func (e errString) Error() string { return string(e) }
