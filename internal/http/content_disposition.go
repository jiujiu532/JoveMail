package httpapi

import (
	"net/url"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/gin-gonic/gin"
)

// sanitizeDownloadFilename strips path segments, quotes, and control characters so
// Content-Disposition and zip entry names cannot inject headers or traversal.
func sanitizeDownloadFilename(name string) string {
	name = strings.TrimSpace(name)
	// Client/provider filenames may use Windows separators; normalize so Base
	// works the same on Linux CI and Windows hosts.
	name = strings.ReplaceAll(name, "\\", "/")
	name = filepath.Base(name)
	if name == "." || name == ".." || name == string(filepath.Separator) || name == "" {
		return "attachment.bin"
	}
	var b strings.Builder
	b.Grow(len(name))
	for _, r := range name {
		switch {
		case r == '"' || r == '\'' || r == '\\' || r == '/' || r == ';':
			b.WriteByte('_')
		case r < 0x20 || r == 0x7f || unicode.IsControl(r):
			// drop CR/LF/NUL and other controls
		default:
			b.WriteRune(r)
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" || out == "." || out == ".." {
		return "attachment.bin"
	}
	return out
}

func contentDispositionAttachment(filename string) string {
	safe := sanitizeDownloadFilename(filename)
	// ASCII fallback + RFC 5987 UTF-8 form for non-ASCII-safe clients.
	escaped := url.PathEscape(safe)
	return `attachment; filename="` + safe + `"; filename*=UTF-8''` + escaped
}

func setContentDispositionAttachment(c *gin.Context, filename string) {
	if c == nil {
		return
	}
	c.Header("Content-Disposition", contentDispositionAttachment(filename))
}
