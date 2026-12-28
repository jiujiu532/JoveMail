package remotesync

import (
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestExpandProxyURL(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		raw     string
		mail    string
		want    string
		wantErr bool
	}{
		{name: "empty", raw: "", mail: "a@b.com", want: ""},
		{name: "mail placeholder", raw: "socks5://{mail}:pass@127.0.0.1:1080", mail: "user@example.com", want: "socks5://user%40example.com:pass@127.0.0.1:1080"},
		{name: "http no placeholder", raw: "http://proxy.example:8080", mail: "a@b.com", want: "http://proxy.example:8080"},
		{name: "missing scheme", raw: "proxy.example:8080", mail: "a@b.com", wantErr: true},
		{name: "unsupported scheme", raw: "ftp://proxy.example:21", mail: "a@b.com", wantErr: true},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := ExpandProxyURL(tc.raw, tc.mail)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got %q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("got %q want %q", got, tc.want)
			}
		})
	}
}

func TestMaskProxyURL(t *testing.T) {
	t.Parallel()
	if got := MaskProxyURL("http://user:secret@proxy.example:8080"); got != "http://***@proxy.example:8080" {
		t.Fatalf("masked = %q", got)
	}
	if got := MaskProxyURL("socks5://proxy.example:1080"); got != "socks5://proxy.example:1080" {
		t.Fatalf("no-auth = %q", got)
	}
	if got := MaskProxyURL(""); got != "" {
		t.Fatalf("empty = %q", got)
	}
}

func TestHTTPClientForProxyDirectAndHTTP(t *testing.T) {
	t.Parallel()
	direct, err := HTTPClientForProxy("", 5*time.Second)
	if err != nil || direct == nil {
		t.Fatalf("direct client err=%v", err)
	}
	httpClient, err := HTTPClientForProxy("http://proxy.example:8080", 5*time.Second)
	if err != nil || httpClient == nil {
		t.Fatalf("http proxy client err=%v", err)
	}
	transport, ok := httpClient.Transport.(*http.Transport)
	if !ok || transport.Proxy == nil {
		t.Fatalf("expected transport with Proxy")
	}
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://example.com", nil)
	proxyURL, err := transport.Proxy(req)
	if err != nil || proxyURL == nil || proxyURL.Host != "proxy.example:8080" {
		t.Fatalf("proxy url = %v err=%v", proxyURL, err)
	}
}

func TestHTTPClientForProxySOCKS5(t *testing.T) {
	t.Parallel()
	client, err := HTTPClientForProxy("socks5://127.0.0.1:1080", 5*time.Second)
	if err != nil || client == nil {
		t.Fatalf("socks client err=%v", err)
	}
	transport, ok := client.Transport.(*http.Transport)
	if !ok || transport.DialContext == nil {
		t.Fatalf("expected DialContext for socks")
	}
}

func TestHTTPClientForProxyRejectsBadScheme(t *testing.T) {
	t.Parallel()
	if _, err := HTTPClientForProxy("ftp://proxy.example:21", time.Second); err == nil {
		t.Fatal("expected error")
	}
}

func TestDialTLSForProxyEmpty(t *testing.T) {
	t.Parallel()
	dial, err := DialTLSForProxy("", time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if dial != nil {
		t.Fatal("expected nil dialer for direct")
	}
}

func TestDialTLSForProxySOCKS5ReturnsDialer(t *testing.T) {
	t.Parallel()
	dial, err := DialTLSForProxy("socks5://127.0.0.1:1080", time.Second)
	if err != nil {
		t.Fatal(err)
	}
	// 拨号器会因无代理而连接失败，这里验证返回的拨号函数签名可用且非空。
	assertDialer := func(fn func(network, addr string) (net.Conn, error)) {
		t.Helper()
		if fn == nil {
			t.Fatal("expected dialer")
		}
	}
	assertDialer(dial)
}

func TestExpandProxyURLPreservesUserinfoWithMail(t *testing.T) {
	t.Parallel()
	got, err := ExpandProxyURL("http://{mail}:p@host:1", "a@b.com")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(got, "a%40b.com") {
		t.Fatalf("expanded = %q", got)
	}
	masked := MaskProxyURL(got)
	if strings.Contains(masked, "p@") || strings.Contains(masked, ":p") {
		t.Fatalf("mask leaked password: %q", masked)
	}
	// Unexpanded template must still mask.
	if got := MaskProxyURL("http://{mail}:s3cret@proxy.example:8080"); got != "http://***@proxy.example:8080" {
		t.Fatalf("template mask = %q", got)
	}
}
