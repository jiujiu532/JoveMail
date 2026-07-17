package remotesync

import (
	"bufio"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"time"
)

func encodeBase64Std(s string) string {
	return base64.StdEncoding.EncodeToString([]byte(s))
}

// IMAPFetch does a minimal IMAP auth + SELECT INBOX + FETCH last N messages.
// Supports LOGIN (app password) and AUTHENTICATE XOAUTH2 (Bearer access token).
type IMAPFetch struct {
	Host       string
	Port       int
	User       string
	Pass       string
	AccessToken string // when set, uses XOAUTH2 instead of LOGIN
	Timeout    time.Duration
	DialTLS    func(network, addr string) (net.Conn, error)
}

type IMAPMessage struct {
	UID     uint32
	From    string
	Subject string
	Date    string
	Body    string
}

func (f *IMAPFetch) FetchRecent(limit int) ([]IMAPMessage, error) {
	if limit <= 0 {
		limit = 20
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
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	var conn net.Conn
	var err error
	if f.DialTLS != nil {
		conn, err = f.DialTLS("tcp", addr)
	} else {
		dialer := &net.Dialer{Timeout: timeout}
		conn, err = tls.DialWithDialer(dialer, "tcp", addr, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	}
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(timeout))
	r := bufio.NewReader(conn)
	if _, err := readLine(r); err != nil { // greeting
		return nil, err
	}
	if strings.TrimSpace(f.AccessToken) != "" {
		// AUTHENTICATE XOAUTH2
		if err := writeCmd(conn, "a001 AUTHENTICATE XOAUTH2"); err != nil {
			return nil, err
		}
		// server sends +
		if line, err := readLine(r); err != nil {
			return nil, err
		} else if !strings.HasPrefix(line, "+") {
			return nil, fmt.Errorf("xoauth2 challenge: %s", line)
		}
		payload := buildXOAUTH2(f.User, f.AccessToken)
		if _, err := fmt.Fprintf(conn, "%s\r\n", payload); err != nil {
			return nil, err
		}
		if err := expectOK(r, "a001"); err != nil {
			return nil, fmt.Errorf("xoauth2: %w", err)
		}
	} else {
		if err := writeCmd(conn, "a001 LOGIN %s %s", quoteIMAP(f.User), quoteIMAP(f.Pass)); err != nil {
			return nil, err
		}
		if err := expectOK(r, "a001"); err != nil {
			return nil, fmt.Errorf("login: %w", err)
		}
	}
	if err := writeCmd(conn, "a002 SELECT INBOX"); err != nil {
		return nil, err
	}
	exists := 0
	if err := scanUntilOK(r, "a002", func(line string) {
		if strings.HasPrefix(line, "* ") && strings.Contains(line, " EXISTS") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				exists, _ = strconv.Atoi(fields[1])
			}
		}
	}); err != nil {
		return nil, err
	}
	if exists == 0 {
		_ = writeCmd(conn, "a003 LOGOUT")
		return nil, nil
	}
	start := exists - limit + 1
	if start < 1 {
		start = 1
	}
	if err := writeCmd(conn, "a004 FETCH %d:%d (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] BODY.PEEK[TEXT]<0.4000>)", start, exists); err != nil {
		return nil, err
	}
	var messages []IMAPMessage
	var current *IMAPMessage
	if err := scanUntilOK(r, "a004", func(line string) {
		if strings.HasPrefix(line, "* ") && strings.Contains(line, "FETCH") {
			if current != nil {
				messages = append(messages, *current)
			}
			current = &IMAPMessage{}
			return
		}
		if current == nil {
			return
		}
		upper := strings.ToUpper(line)
		if strings.HasPrefix(upper, "FROM:") {
			current.From = strings.TrimSpace(line[5:])
		} else if strings.HasPrefix(upper, "SUBJECT:") {
			current.Subject = strings.TrimSpace(line[8:])
		} else if strings.HasPrefix(upper, "DATE:") {
			current.Date = strings.TrimSpace(line[5:])
		} else if !strings.HasPrefix(line, "*") && !strings.HasPrefix(line, "a004") && line != ")" && line != "" {
			if current.Body != "" {
				current.Body += "\n"
			}
			current.Body += line
		}
	}); err != nil {
		return nil, err
	}
	if current != nil {
		messages = append(messages, *current)
	}
	_ = writeCmd(conn, "a005 LOGOUT")
	return messages, nil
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

func defaultIMAPHost(providerKind, address string) string {
	switch providerKind {
	case "gmail_imap":
		return "imap.gmail.com"
	case "microsoft_imap":
		return "outlook.office365.com"
	default:
		// best-effort for generic
		domain := domainPart(address)
		if domain == "outlook.com" || domain == "hotmail.com" || domain == "live.com" {
			return "outlook.office365.com"
		}
		return "imap." + domain
	}
}
