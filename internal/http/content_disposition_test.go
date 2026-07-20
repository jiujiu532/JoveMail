package httpapi

import (
	"strings"
	"testing"
)

func TestSanitizeDownloadFilename(t *testing.T) {
	cases := map[string]string{
		`../../evil.txt`:     "evil.txt",
		"a\r\nb.bin":         "ab.bin",
		`quote"name.pdf`:     "quote_name.pdf",
		"path\\to\\file.zip": "file.zip",
		"":                   "attachment.bin",
		".":                  "attachment.bin",
		"..":                 "attachment.bin",
		"normal-file.eml":    "normal-file.eml",
		"semi;colon.txt":     "semi_colon.txt",
	}
	for input, want := range cases {
		if got := sanitizeDownloadFilename(input); got != want {
			t.Fatalf("sanitizeDownloadFilename(%q)=%q want %q", input, got, want)
		}
	}
}

func TestContentDispositionAttachmentNoCRLF(t *testing.T) {
	header := contentDispositionAttachment("a\r\nX-Injected: yes\r\n.pdf")
	if strings.ContainsAny(header, "\r\n") {
		t.Fatalf("header contains control chars: %q", header)
	}
	if !strings.Contains(header, "filename=") {
		t.Fatalf("missing filename: %q", header)
	}
}
