package httpapi

import "testing"

func TestSubdomainLabelForHost(t *testing.T) {
	tests := []struct {
		host string
		root string
		want string
	}{
		{host: "qa.example.com", root: "example.com", want: "qa"},
		{host: "a.b.example.com", root: "example.com", want: "a.b"},
		{host: "example.com", root: "example.com", want: ""},
		{host: "other.com", root: "example.com", want: ""},
		{host: "QA.Example.COM.", root: "example.com", want: "qa"},
	}
	for _, tt := range tests {
		if got := subdomainLabelForHost(tt.host, tt.root); got != tt.want {
			t.Fatalf("subdomainLabelForHost(%q, %q)=%q, want %q", tt.host, tt.root, got, tt.want)
		}
	}
	// YYDS wrapper must stay a thin alias of the neutral helper.
	if got := yydsSubdomainForHost("shop.brand.test", "brand.test"); got != "shop" {
		t.Fatalf("yydsSubdomainForHost wrapper = %q, want shop", got)
	}
}
