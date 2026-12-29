package httpapi

import (
	"crypto/rand"
	"encoding/json"
	"net/http"
	"path/filepath"
	"testing"

	"jovemail/internal/billing"
	"jovemail/internal/config"
)

func TestInstallSameDatabaseInitializesBillingOpener(t *testing.T) {
	// 模拟启动时已交给对账作业的实例，安装后不能从 Handler 重新取指针。
	opener := &billing.RuntimeOpener{}
	h := &Handler{
		DB:            httpTestDB(t),
		BillingOpener: opener,
		Config: config.Config{
			DatabaseDriver: "sqlite",
			DatabaseURL:    ":memory:",
			EnvPath:        filepath.Join(t.TempDir(), "install.env"),
			FrontendDist:   t.TempDir(),
			PublicBaseURL:  "https://mail.example.test",
			MailHostname:   "mail.example.test",
			ExpectedMX:     "mail.example.test",
		},
	}
	response := perform(NewRouter(h), http.MethodPost, "/api/install", map[string]string{
		"admin_email":       "owner@example.test",
		"admin_password":    rand.Text(),
		"business_timezone": "Asia/Shanghai",
	}, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("install status = %d, want 200", response.Code)
	}
	var reply testEnvelope[struct {
		Installed       bool  `json:"installed"`
		RestartRequired *bool `json:"restart_required"`
	}]
	if err := json.Unmarshal(response.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	if !reply.Success || !reply.Data.Installed || reply.Data.RestartRequired == nil || *reply.Data.RestartRequired {
		t.Fatal("same-database installation must succeed without a restart")
	}
	if h.Secrets == nil {
		t.Fatal("install did not initialize the handler cipher")
	}
	probe := rand.Text()
	sealed, err := h.Secrets.Seal(probe)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := opener.Open(sealed); err != nil || got != probe {
		t.Fatal("the original billing opener cannot decrypt data sealed immediately after install")
	}
}
