package remotesync

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/mail"
	"slices"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"
)

func encodeBase64Std(s string) string {
	return base64.StdEncoding.EncodeToString([]byte(s))
}

// IMAPFetch does a minimal IMAP auth + SELECT folder + FETCH last N messages.
// Supports LOGIN (app password) and AUTHENTICATE XOAUTH2 (Bearer access token).
type IMAPFetch struct {
	Host        string
	Port        int
	User        string
	Pass        string
	AccessToken string // when set, uses XOAUTH2 instead of LOGIN
	Folder      string // default INBOX
	Subject     string // SEARCH SUBJECT
	From        string // SEARCH FROM
	Keyword     string // SEARCH TEXT
	since       time.Time
	Timeout     time.Duration
	DialTLS     func(network, addr string) (net.Conn, error)
}

type IMAPMessage struct {
	UID          uint32
	UIDValidity  uint32
	InternalDate time.Time
	From         string
	Subject      string
	Date         string
	Body         string
}

func (f *IMAPFetch) FetchRecent(ctx context.Context, limit int) ([]IMAPMessage, error) {
	if limit <= 0 {
		limit = 20
	}
	var messages []IMAPMessage
	err := f.walk(ctx, limit, func(page []IMAPMessage) (bool, error) { messages = append(messages, page...); return false, nil })
	return messages, err
}

// 库存先按日期粗筛，再逐封核验承租区间。无凭据的记录不能挤占分页名额。
func (f IMAPFetch) liveWindow(ctx context.Context, query LiveQuery) ([]IMAPMessage, error) {
	want := query.Skip + query.Top
	if query.lease == nil {
		return f.FetchRecent(ctx, want)
	}
	// SINCE 按服务端日历日比较，向前多取一天覆盖负时区。
	f.since = query.lease.AssignedAt.UTC().AddDate(0, 0, -1)
	out := make([]IMAPMessage, 0, want)
	scanned := 0
	err := f.walk(ctx, 0, func(page []IMAPMessage) (bool, error) {
		for _, m := range page {
			scanned++
			if scanned > maxLiveSkip+50 {
				return false, ErrLivePageLimit
			}
			if query.lease.ContainsReceipt(m.InternalDate) {
				out = append(out, m)
				if len(out) == want {
					return true, nil
				}
			}
		}
		return false, nil
	})
	return out, err
}

// limit 为 0 时，使用一次 SELECT 的序号范围，从新到旧分批处理全部邮件。
func (f *IMAPFetch) walk(ctx context.Context, limit int, visit func([]IMAPMessage) (bool, error)) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	host := f.Host
	if host == "" {
		host = "imap.gmail.com"
	}
	port := f.Port
	if port == 0 {
		port = 993
	}
	timeout := f.Timeout
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	// deadline 取 ctx 与固定 timeout 的较小者
	deadline := time.Now().Add(timeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	var conn net.Conn
	var err error
	if f.DialTLS != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
		conn, err = f.DialTLS("tcp", addr)
	} else {
		dialer := &net.Dialer{Timeout: time.Until(deadline)}
		if dialer.Timeout <= 0 {
			return context.DeadlineExceeded
		}
		tlsDialer := &tls.Dialer{
			NetDialer: dialer,
			Config:    &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12},
		}
		conn, err = tlsDialer.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(deadline)
	r := bufio.NewReader(conn)
	if _, err := readLine(r); err != nil { // greeting
		return err
	}
	if strings.TrimSpace(f.AccessToken) != "" {
		// AUTHENTICATE XOAUTH2
		if err := writeCmd(conn, "a001 AUTHENTICATE XOAUTH2"); err != nil {
			return err
		}
		// server sends +
		if line, err := readLine(r); err != nil {
			return err
		} else if !strings.HasPrefix(line, "+") {
			return fmt.Errorf("xoauth2 challenge: %s", line)
		}
		payload := buildXOAUTH2(f.User, f.AccessToken)
		if _, err := fmt.Fprintf(conn, "%s\r\n", payload); err != nil {
			return err
		}
		if err := expectOK(r, "a001"); err != nil {
			return fmt.Errorf("xoauth2: %w", err)
		}
	} else {
		if err := writeCmd(conn, "a001 LOGIN %s %s", quoteIMAP(f.User), quoteIMAP(f.Pass)); err != nil {
			return err
		}
		if err := expectOK(r, "a001"); err != nil {
			return fmt.Errorf("login: %w", err)
		}
	}
	folder := strings.TrimSpace(f.Folder)
	if folder == "" {
		folder = "INBOX"
	}
	if err := writeCmd(conn, "a002 SELECT %s", quoteIMAP(folder)); err != nil {
		return err
	}
	exists := -1
	var uidValidity uint32
	if err := scanUntilOK(r, "a002", func(line string) {
		if _, value, ok := strings.Cut(strings.ToUpper(line), "[UIDVALIDITY "); ok {
			raw, _, _ := strings.Cut(value, "]")
			v, _ := strconv.ParseUint(raw, 10, 32)
			uidValidity = uint32(v)
		}
		if strings.HasPrefix(line, "* ") && strings.Contains(line, " EXISTS") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				if n, err := strconv.Atoi(fields[1]); err == nil {
					exists = n
				}
			}
		}
	}); err != nil {
		return err
	}
	if exists < 0 {
		return ErrIncompletePage
	}
	if exists == 0 {
		_ = writeCmd(conn, "a003 LOGOUT")
		return nil
	}

	if uidValidity == 0 {
		return ErrIncompletePage
	}
	var ids []int
	if subject := strings.TrimSpace(f.Subject); subject != "" || strings.TrimSpace(f.From) != "" || strings.TrimSpace(f.Keyword) != "" || !f.since.IsZero() {
		parts := []string{"a003", "SEARCH", "ALL"}
		if !f.since.IsZero() {
			parts = append(parts, "SINCE", f.since.Format("02-Jan-2006"))
		}
		if subject := strings.TrimSpace(f.Subject); subject != "" {
			parts = append(parts, "SUBJECT", quoteIMAP(subject))
		}
		if from := strings.TrimSpace(f.From); from != "" {
			parts = append(parts, "FROM", quoteIMAP(from))
		}
		if keyword := strings.TrimSpace(f.Keyword); keyword != "" {
			parts = append(parts, "TEXT", quoteIMAP(keyword))
		}
		if err := writeCmd(conn, "%s", strings.Join(parts, " ")); err != nil {
			return err
		}
		if err := scanUntilOK(r, "a003", func(line string) {
			if strings.HasPrefix(line, "* SEARCH") {
				fields := strings.Fields(line)
				for _, field := range fields[2:] {
					if n, err := strconv.Atoi(field); err == nil {
						ids = append(ids, n)
					}
				}
			}
		}); err != nil {
			return err
		}
		if len(ids) == 0 {
			_ = writeCmd(conn, "a005 LOGOUT")
			return nil
		}
		slices.Sort(ids)
		exists = len(ids)
	}
	bottom := 1
	if limit > 0 {
		bottom = max(1, exists-limit+1)
	}
	var previous uint32
	for last := exists; last >= bottom; {
		if err := ctx.Err(); err != nil {
			return err
		}
		first := max(bottom, last-pullAllPageSize+1)
		seqSet := fmt.Sprintf("%d:%d", first, last)
		if len(ids) > 0 {
			numbers := make([]string, 0, last-first+1)
			for _, id := range ids[first-1 : last] {
				numbers = append(numbers, strconv.Itoa(id))
			}
			seqSet = strings.Join(numbers, ",")
		}
		if err := writeCmd(conn, "a004 FETCH %s (UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] BODY.PEEK[TEXT]<0.4000>)", seqSet); err != nil {
			return err
		}
		page, err := readIMAPPage(r, uidValidity, last-first+1)
		if err != nil {
			return err
		}
		slices.SortFunc(page, func(a, b IMAPMessage) int {
			if a.UID > b.UID {
				return -1
			}
			if a.UID < b.UID {
				return 1
			}
			return 0
		})
		for _, m := range page {
			if previous > 0 && m.UID >= previous {
				return ErrIncompletePage
			}
			previous = m.UID
		}
		stop, err := visit(page)
		if stop || err != nil {
			return err
		}
		last = first - 1
	}
	_ = writeCmd(conn, "a005 LOGOUT")
	return nil
}

// FETCH 仅从协议元数据中解析 UID、INTERNALDATE。正文按 literal 字节数读取，
// 即使包含换行、伪响应、Date 或多字节字符也不能改变邮件边界和归属。
func readIMAPPage(r *bufio.Reader, validity uint32, count int) ([]IMAPMessage, error) {
	page := make([]IMAPMessage, 0, count)
	for {
		line, err := readLine(r)
		if err != nil {
			return nil, err
		}
		upper := strings.ToUpper(line)
		if strings.HasPrefix(upper, "A004 OK") {
			if len(page) != count {
				return nil, ErrIncompletePage
			}
			return page, nil
		}
		if strings.HasPrefix(upper, "A004 ") || strings.Contains(upper, " EXPUNGE") {
			return nil, ErrIncompletePage
		}
		if !strings.HasPrefix(upper, "* ") || !strings.Contains(upper, " FETCH (") {
			continue
		}
		if len(page) >= count {
			return nil, ErrIncompletePage
		}
		msg := IMAPMessage{UIDValidity: validity}
		headerSeen, bodySeen := false, false
		for {
			upper = strings.ToUpper(line)
			if _, value, ok := strings.Cut(upper, "UID "); ok {
				value, _, _ = strings.Cut(value, " ")
				uid, err := strconv.ParseUint(strings.TrimSuffix(value, ")"), 10, 32)
				if err != nil || uid == 0 {
					return nil, ErrIncompletePage
				}
				msg.UID = uint32(uid)
			}
			if i := strings.Index(upper, `INTERNALDATE "`); i >= 0 {
				value, _, _ := strings.Cut(line[i+len(`INTERNALDATE "`):], `"`)
				msg.InternalDate, _ = time.Parse("_2-Jan-2006 15:04:05 -0700", value)
			}
			if strings.HasSuffix(line, ")") {
				break
			}
			i := strings.LastIndex(line, "{")
			if i < 0 || !strings.HasSuffix(line, "}") {
				return nil, ErrIncompletePage
			}
			n, err := strconv.Atoi(line[i+1 : len(line)-1])
			if err != nil || n < 0 || n > 1<<20 {
				return nil, ErrIncompletePage
			}
			data := make([]byte, n)
			if _, err := io.ReadFull(r, data); err != nil {
				return nil, err
			}
			switch {
			case strings.Contains(upper, "BODY[HEADER.FIELDS") && !headerSeen:
				headerSeen = true
				header, err := mail.ReadMessage(strings.NewReader(string(data) + "\r\n"))
				if err != nil {
					return nil, ErrIncompletePage
				}
				msg.From = header.Header.Get("From")
				msg.Subject = header.Header.Get("Subject")
				msg.Date = header.Header.Get("Date")
			case strings.Contains(upper, "BODY[TEXT]") && !bodySeen:
				bodySeen = true
				msg.Body = strings.ToValidUTF8(string(data), "�")
			default:
				return nil, ErrIncompletePage
			}
			line, err = readLine(r)
			if err != nil {
				return nil, err
			}
		}
		if msg.UID == 0 || !headerSeen || !bodySeen {
			return nil, ErrIncompletePage
		}
		page = append(page, msg)
	}
}

func writeCmd(w io.Writer, format string, args ...any) error {
	_, err := fmt.Fprintf(w, format+"\r\n", args...)
	return err
}

func readLine(r *bufio.Reader) (string, error) {
	line, err := r.ReadString('\n')
	return strings.TrimRight(line, "\r\n"), err
}

func expectOK(r *bufio.Reader, tag string) error {
	return scanUntilOK(r, tag, nil)
}

func scanUntilOK(r *bufio.Reader, tag string, onLine func(string)) error {
	for {
		line, err := readLine(r)
		if err != nil {
			return err
		}
		if onLine != nil {
			onLine(line)
		}
		if strings.HasPrefix(line, tag+" OK") {
			return nil
		}
		if strings.HasPrefix(line, tag+" NO") || strings.HasPrefix(line, tag+" BAD") {
			return fmt.Errorf("imap response: %s", line)
		}
	}
}

func quoteIMAP(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return `"` + s + `"`
}

func buildXOAUTH2(user, accessToken string) string {
	// base64("user=" + user + "\x01auth=Bearer " + token + "\x01\x01")
	raw := "user=" + user + "\x01auth=Bearer " + accessToken + "\x01\x01"
	return encodeBase64Std(raw)
}

func imapRuntimeReady(capability models.RemoteProviderCapability, known bool) bool {
	return known && (capability.SyncImplemented || capability.LiveImplemented)
}

// defaultIMAPHost 只给已实现的 IMAP provider 解析默认主机。
// unknown / 未实现 kind 必须 fail-closed，不得生成 imap.<domain>。
func defaultIMAPHost(providerKind, address string) (string, error) {
	capability, known := models.RemoteProviderCapabilityByKind(providerKind)
	if !imapRuntimeReady(capability, known) {
		return "", UnsupportedProviderError(providerKind)
	}
	if capability.DefaultIMAPHost != "" {
		return capability.DefaultIMAPHost, nil
	}
	if capability.Kind != "generic_imap" {
		return "", UnsupportedProviderError(providerKind)
	}
	domain := domainPart(address)
	switch domain {
	case "outlook.com", "hotmail.com", "live.com":
		return "outlook.office365.com", nil
	default:
		return "imap." + domain, nil
	}
}

func resolveIMAPHost(kind, address, extraHost string) (string, error) {
	capability, known := models.RemoteProviderCapabilityByKind(kind)
	if !imapRuntimeReady(capability, known) {
		return "", UnsupportedProviderError(kind)
	}
	extraHost = strings.TrimSpace(extraHost)
	if extraHost != "" {
		return extraHost, nil
	}
	return defaultIMAPHost(kind, address)
}
