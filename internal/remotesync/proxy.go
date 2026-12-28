package remotesync

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"jovemail/internal/secret"

	"golang.org/x/net/proxy"
)

// ExpandProxyURL substitutes {mail} with the connection address and validates
// the resulting proxy URL. Empty raw returns empty (direct egress).
// The mail address is escaped so addresses containing '@' remain valid in userinfo.
func ExpandProxyURL(raw, mail string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	mail = strings.TrimSpace(mail)
	// Go 1.25+ PathEscape leaves '@' unescaped; userinfo still needs %40.
	escapedMail := escapeMailForProxy(mail)
	expanded := strings.ReplaceAll(raw, "{mail}", escapedMail)
	u, err := url.Parse(expanded)
	if err != nil {
		return "", fmt.Errorf("invalid proxy url")
	}
	if u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("invalid proxy url")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "socks5", "socks5h":
	default:
		return "", fmt.Errorf("unsupported proxy scheme")
	}
	return expanded, nil
}

func escapeMailForProxy(mail string) string {
	// Encode characters that break proxy userinfo@host parsing.
	replacer := strings.NewReplacer(
		"@", "%40",
		":", "%3A",
		"/", "%2F",
		"?", "%3F",
		"#", "%23",
		" ", "%20",
	)
	return replacer.Replace(mail)
}

// MaskProxyURL returns a display-safe proxy URL: scheme/host/port with userinfo
// redacted. Templates may still contain {mail}; those are normalized before parse.
func MaskProxyURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	// Normalize unresolved templates so url.Parse accepts them.
	normalized := strings.ReplaceAll(raw, "{mail}", "mail")
	u, err := url.Parse(normalized)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	if u.User != nil {
		return u.Scheme + "://***@" + u.Host
	}
	return u.Scheme + "://" + u.Host
}

// OpenProxyURL decrypts a sealed proxy URL template (v1:/enc: or legacy plain).
func OpenProxyURL(c *secret.Cipher, sealed string) (string, error) {
	return openSecret(c, sealed)
}

// HTTPClientForProxy builds an HTTP client that routes all requests through the
// expanded proxy URL. Empty proxyURL yields a direct client.
func HTTPClientForProxy(proxyURL string, timeout time.Duration) (*http.Client, error) {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	proxyURL = strings.TrimSpace(proxyURL)
	if proxyURL == "" {
		return &http.Client{Timeout: timeout}, nil
	}
	u, err := url.Parse(proxyURL)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy url")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		return &http.Client{
			Timeout: timeout,
			Transport: &http.Transport{
				Proxy:                 http.ProxyURL(u),
				TLSHandshakeTimeout:   15 * time.Second,
				ResponseHeaderTimeout: timeout,
				IdleConnTimeout:       90 * time.Second,
			},
		}, nil
	case "socks5", "socks5h":
		dialer, err := proxy.FromURL(u, proxy.Direct)
		if err != nil {
			return nil, fmt.Errorf("invalid proxy url")
		}
		contextDialer, ok := dialer.(proxy.ContextDialer)
		transport := &http.Transport{
			TLSHandshakeTimeout:   15 * time.Second,
			ResponseHeaderTimeout: timeout,
			IdleConnTimeout:       90 * time.Second,
		}
		if ok {
			transport.DialContext = contextDialer.DialContext
		} else {
			transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
				return dialer.Dial(network, addr)
			}
		}
		return &http.Client{Timeout: timeout, Transport: transport}, nil
	default:
		return nil, fmt.Errorf("unsupported proxy scheme")
	}
}

// DialTLSForProxy returns a TLS dialer that connects via the expanded proxy.
// Empty proxyURL returns (nil, nil) so callers can fall back to direct dial.
// HTTP(S) proxies use CONNECT; SOCKS5 uses golang.org/x/net/proxy.
func DialTLSForProxy(proxyURL string, timeout time.Duration) (func(network, addr string) (net.Conn, error), error) {
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	proxyURL = strings.TrimSpace(proxyURL)
	if proxyURL == "" {
		return nil, nil
	}
	u, err := url.Parse(proxyURL)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy url")
	}
	switch strings.ToLower(u.Scheme) {
	case "socks5", "socks5h":
		dialer, err := proxy.FromURL(u, &net.Dialer{Timeout: timeout})
		if err != nil {
			return nil, fmt.Errorf("invalid proxy url")
		}
		return func(network, addr string) (net.Conn, error) {
			raw, err := dialer.Dial(network, addr)
			if err != nil {
				return nil, err
			}
			host, _, splitErr := net.SplitHostPort(addr)
			if splitErr != nil {
				host = addr
			}
			tlsConn := tls.Client(raw, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
			ctx, cancel := context.WithTimeout(context.Background(), timeout)
			defer cancel()
			if err := tlsConn.HandshakeContext(ctx); err != nil {
				_ = raw.Close()
				return nil, err
			}
			return tlsConn, nil
		}, nil
	case "http", "https":
		return func(network, addr string) (net.Conn, error) {
			return dialTLSViaHTTPProxy(u, addr, timeout)
		}, nil
	default:
		return nil, fmt.Errorf("unsupported proxy scheme")
	}
}

func dialTLSViaHTTPProxy(proxyURL *url.URL, targetAddr string, timeout time.Duration) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	proxyAddr := proxyURL.Host
	if !strings.Contains(proxyAddr, ":") {
		if strings.EqualFold(proxyURL.Scheme, "https") {
			proxyAddr = net.JoinHostPort(proxyAddr, "443")
		} else {
			proxyAddr = net.JoinHostPort(proxyAddr, "80")
		}
	}
	dialer := &net.Dialer{Timeout: timeout}
	var raw net.Conn
	var err error
	if strings.EqualFold(proxyURL.Scheme, "https") {
		tlsDialer := &tls.Dialer{
			NetDialer: dialer,
			Config: &tls.Config{
				ServerName: proxyURL.Hostname(),
				MinVersion: tls.VersionTLS12,
			},
		}
		raw, err = tlsDialer.DialContext(ctx, "tcp", proxyAddr)
	} else {
		raw, err = dialer.DialContext(ctx, "tcp", proxyAddr)
	}
	if err != nil {
		return nil, err
	}
	_ = raw.SetDeadline(time.Now().Add(timeout))

	req := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n", targetAddr, targetAddr)
	if proxyURL.User != nil {
		user := proxyURL.User.Username()
		pass, _ := proxyURL.User.Password()
		token := base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
		req += "Proxy-Authorization: Basic " + token + "\r\n"
	}
	req += "\r\n"
	if _, err := raw.Write([]byte(req)); err != nil {
		_ = raw.Close()
		return nil, err
	}
	br := bufio.NewReader(raw)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_ = raw.Close()
		return nil, fmt.Errorf("proxy connect status %d", resp.StatusCode)
	}
	// Any buffered bytes after CONNECT must remain available to TLS.
	if br.Buffered() > 0 {
		raw = &bufferedConn{Conn: raw, r: br}
	}

	host, _, splitErr := net.SplitHostPort(targetAddr)
	if splitErr != nil {
		host = targetAddr
	}
	tlsConn := tls.Client(raw, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		_ = raw.Close()
		return nil, err
	}
	_ = tlsConn.SetDeadline(time.Time{})
	return tlsConn, nil
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	return c.r.Read(p)
}
