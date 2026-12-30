package httpapi

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/emaildelivery"
	"jovemail/internal/mailer"
	"jovemail/internal/models"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

func TestRegisterClosedReturnsForbidden(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	router := testRouterWithMailer(t, database, &capturingMailer{})

	response := perform(router, http.MethodPost, "/api/auth/register", map[string]any{
		"email":    "closed@example.com",
		"password": "password123",
	}, nil)
	if response.Code != http.StatusForbidden {
		t.Fatalf("register = %d, want %d: %s", response.Code, http.StatusForbidden, response.Body.String())
	}
}

func TestRegisterRequiresSuccessfulEmailDeliveryTest(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	settings, err := appdb.EnsureLoginSettings(database)
	if err != nil {
		t.Fatal(err)
	}
	settings.RegistrationOpen = true
	settings.EmailRegistrationEnabled = true
	settings.EmailVerificationMode = models.EmailVerificationModeInternal
	settings.InternalSenderPrefix = "no-reply"
	if err := database.Save(settings).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouterWithMailer(t, database, &capturingMailer{})

	response := perform(router, http.MethodPost, "/api/auth/register/captcha", nil, nil)
	if response.Code != http.StatusForbidden {
		t.Fatalf("captcha = %d, want %d: %s", response.Code, http.StatusForbidden, response.Body.String())
	}
	publicSettings := perform(router, http.MethodGet, "/api/auth/login-settings", nil, nil)
	if publicSettings.Code != http.StatusOK {
		t.Fatalf("login settings = %d: %s", publicSettings.Code, publicSettings.Body.String())
	}
	var payload testEnvelope[map[string]any]
	if err := json.Unmarshal(publicSettings.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Data["email_registration_enabled"] != false || payload.Data["email_delivery_ready"] != false {
		t.Fatalf("unverified email delivery leaked as enabled: %s", publicSettings.Body.String())
	}
}

func TestAdminMustTestEmailBeforeEnablingEmailRegistration(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    "admin@example.com",
		"password": "password123",
	}, nil)
	headers := sessionHeaders(login)
	settingsPayload := map[string]any{
		"expected_version":           1,
		"registration_open":          true,
		"email_registration_enabled": true,
		"email_verification_mode":    models.EmailVerificationModeSMTP,
		"smtp_host":                  "smtp.example.com",
		"smtp_port":                  587,
		"smtp_security":              models.SMTPSecuritySTARTTLS,
		"smtp_username":              "mailer",
		"smtp_password":              "secret",
		"smtp_from_email":            "no-reply@example.com",
	}
	testSettingsDraft := map[string]any{
		"registration_open":          true,
		"email_registration_enabled": true,
		"email_verification_mode":    models.EmailVerificationModeSMTP,
		"smtp_host":                  "smtp.example.com",
		"smtp_port":                  587,
		"smtp_security":              models.SMTPSecuritySTARTTLS,
		"smtp_username":              "mailer",
		"smtp_password":              "secret",
		"smtp_from_email":            "no-reply@example.com",
	}

	blocked := perform(router, http.MethodPatch, "/api/admin/registration-settings", settingsPayload, headers)
	if blocked.Code != http.StatusBadRequest {
		t.Fatalf("patch without test = %d, want %d: %s", blocked.Code, http.StatusBadRequest, blocked.Body.String())
	}
	tested := perform(router, http.MethodPost, "/api/admin/registration-settings/test-email", map[string]any{
		"recipient": "owner@example.com",
		"settings":  testSettingsDraft,
	}, headers)
	if tested.Code != http.StatusOK {
		t.Fatalf("test email = %d, want %d: %s", tested.Code, http.StatusOK, tested.Body.String())
	}
	if len(sender.settings) != 1 || sender.settings[0].Mode != models.EmailVerificationModeSMTP || sender.settings[0].SMTPHost != "smtp.example.com" {
		t.Fatalf("test email did not use draft SMTP settings: %+v", sender.settings)
	}
	saved := perform(router, http.MethodPatch, "/api/admin/registration-settings", settingsPayload, headers)
	if saved.Code != http.StatusOK {
		t.Fatalf("patch after test = %d, want %d: %s", saved.Code, http.StatusOK, saved.Body.String())
	}
	var payload testEnvelope[map[string]any]
	if err := json.Unmarshal(saved.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Data["email_delivery_ready"] != true {
		t.Fatalf("saved settings were not marked delivery-ready: %s", saved.Body.String())
	}
}

func TestPublicLoginSettingsExposeRegistrationFlagsOnly(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	settings, err := appdb.EnsureLoginSettings(database)
	if err != nil {
		t.Fatal(err)
	}
	settings.RegistrationOpen = true
	settings.EmailRegistrationEnabled = true
	settings.EmailVerificationMode = models.EmailVerificationModeSMTP
	settings.SMTPHost = "smtp.example.com"
	settings.SMTPPassword = "super-secret-password"
	settings.SMTPFromEmail = "no-reply@example.com"
	markEmailDeliveryTested(settings)
	if err := database.Save(settings).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouterWithMailer(t, database, &capturingMailer{})

	response := perform(router, http.MethodGet, "/api/auth/login-settings", nil, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("login settings = %d: %s", response.Code, response.Body.String())
	}
	var payload testEnvelope[map[string]any]
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Data["registration_open"] != true || payload.Data["email_registration_enabled"] != true {
		t.Fatalf("registration flags missing from public settings: %s", response.Body.String())
	}
	if _, ok := payload.Data["smtp_password"]; ok {
		t.Fatalf("public settings exposed smtp_password: %s", response.Body.String())
	}
	if strings.Contains(response.Body.String(), "super-secret-password") {
		t.Fatalf("public settings leaked smtp password: %s", response.Body.String())
	}
}

func TestRegisterCreatesPendingWithoutUserOrSession(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	response := registerForVerification(t, router, "new-user@example.com", "password123")
	if response.VerificationID == "" {
		t.Fatal("verification_id is empty")
	}
	if response.DeliveryID == "" {
		t.Fatal("delivery_id is empty")
	}
	if !response.ExpiresAt.After(time.Now()) {
		t.Fatalf("expires_at = %s, want future", response.ExpiresAt)
	}
	if len(sender.messages) != 1 {
		t.Fatalf("sent messages = %d, want 1", len(sender.messages))
	}
	var userCount int64
	if err := database.Model(&models.User{}).Where("email = ?", "new-user@example.com").Count(&userCount).Error; err != nil {
		t.Fatal(err)
	}
	if userCount != 0 {
		t.Fatalf("user count = %d, want 0", userCount)
	}
	var pending models.PendingRegistration
	if err := database.First(&pending, "verification_id = ?", response.VerificationID).Error; err != nil {
		t.Fatal(err)
	}
	if pending.Email != "new-user@example.com" || pending.CodeHash == "" || pending.PasswordHash == "" {
		t.Fatalf("pending registration not populated safely: %+v", pending)
	}
	if pending.Nickname != "new-user" {
		t.Fatalf("pending nickname = %q, want %q", pending.Nickname, "new-user")
	}
}

func TestRegisterRejectsMissingNickname(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)
	captcha := requestRegistrationCaptcha(t, router)

	response := perform(router, http.MethodPost, "/api/auth/register", map[string]any{
		"email":          "compat-user@example.com",
		"password":       "password123",
		"captcha_id":     captcha.CaptchaID,
		"captcha_answer": fmt.Sprintf("%d", solveCaptchaChallenge(t, captcha.Challenge)),
	}, nil)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("register = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}
	if len(sender.messages) != 0 {
		t.Fatalf("sent messages = %d, want 0", len(sender.messages))
	}
	var pendingCount int64
	if err := database.Model(&models.PendingRegistration{}).Where("email = ?", "compat-user@example.com").Count(&pendingCount).Error; err != nil {
		t.Fatal(err)
	}
	if pendingCount != 0 {
		t.Fatalf("pending registrations = %d, want 0", pendingCount)
	}
}

func TestRegistrationEmailDeliveryStatusIsPubliclyRedacted(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	router := testRouterWithMailer(t, database, &capturingMailer{})

	registered := registerForVerification(t, router, "redacted@example.com", "password123")
	response := perform(router, http.MethodGet, "/api/email-deliveries/"+registered.DeliveryID, nil, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("email delivery status = %d, want %d: %s", response.Code, http.StatusOK, response.Body.String())
	}
	var payload testEnvelope[map[string]any]
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Data["status"] != models.EmailDeliveryStatusSucceeded {
		t.Fatalf("status = %v, want %s", payload.Data["status"], models.EmailDeliveryStatusSucceeded)
	}
	for _, key := range []string{"recipient", "subject", "reference_id", "stage_log"} {
		if _, ok := payload.Data[key]; ok {
			t.Fatalf("public delivery status exposed %s: %s", key, response.Body.String())
		}
	}
	for _, leak := range []string{"redacted@example.com", registered.VerificationID, "Verify your email"} {
		if strings.Contains(response.Body.String(), leak) {
			t.Fatalf("public delivery status leaked %q: %s", leak, response.Body.String())
		}
	}
}

func TestRegisterRejectsInvalidNicknames(t *testing.T) {
	cases := []struct {
		name     string
		nickname any
	}{
		{name: "too long", nickname: strings.Repeat("a", maxNicknameRunes+1)},
		{name: "control char", nickname: "bad\nname"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			database := httpTestDB(t)
			createInstalledAdmin(t, database)
			enableEmailRegistration(t, database)
			sender := &capturingMailer{}
			router := testRouterWithMailer(t, database, sender)
			captcha := requestRegistrationCaptcha(t, router)
			body := map[string]any{
				"email":          "invalid-nickname@example.com",
				"password":       "password123",
				"captcha_id":     captcha.CaptchaID,
				"captcha_answer": fmt.Sprintf("%d", solveCaptchaChallenge(t, captcha.Challenge)),
			}
			if tc.nickname != nil {
				body["nickname"] = tc.nickname
			}

			response := perform(router, http.MethodPost, "/api/auth/register", body, nil)
			if response.Code != http.StatusBadRequest {
				t.Fatalf("register = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
			}
			if len(sender.messages) != 0 {
				t.Fatalf("sent messages = %d, want 0", len(sender.messages))
			}
			var pendingCount int64
			if err := database.Model(&models.PendingRegistration{}).Where("email = ?", "invalid-nickname@example.com").Count(&pendingCount).Error; err != nil {
				t.Fatal(err)
			}
			if pendingCount != 0 {
				t.Fatalf("pending count = %d, want 0", pendingCount)
			}
		})
	}
}

func TestRegisterWithTurnstileStillRequiresEmailVerification(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	settings, err := appdb.EnsureLoginSettings(database)
	if err != nil {
		t.Fatal(err)
	}
	settings.TurnstileEnabled = true
	settings.TurnstileSiteKey = "site-key"
	settings.TurnstileSecretKey = "secret-key"
	if err := database.Save(settings).Error; err != nil {
		t.Fatal(err)
	}
	originalClient := oauthHTTPClient
	oauthHTTPClient = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       io.NopCloser(strings.NewReader(`{"success":true}`)),
			Request:    req,
		}, nil
	})}
	defer func() { oauthHTTPClient = originalClient }()

	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)
	response := perform(router, http.MethodPost, "/api/auth/register", map[string]any{
		"email":           "turnstile@example.com",
		"nickname":        "Turnstile User",
		"password":        "password123",
		"turnstile_token": "valid-turnstile-token",
	}, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("register = %d, want %d: %s", response.Code, http.StatusOK, response.Body.String())
	}
	if hasSessionCookie(response.Result().Cookies()) {
		t.Fatal("turnstile registration unexpectedly set a session cookie")
	}
	var payload testEnvelope[registrationResponse]
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if !payload.Data.EmailVerificationRequired || payload.Data.VerificationID == "" {
		t.Fatalf("turnstile registration should require email verification: %s", response.Body.String())
	}
	if len(sender.messages) != 1 {
		t.Fatalf("turnstile registration sent email verification messages = %d, want 1", len(sender.messages))
	}
	var userCount int64
	if err := database.Model(&models.User{}).Where("email = ?", "turnstile@example.com").Count(&userCount).Error; err != nil {
		t.Fatal(err)
	}
	if userCount != 0 {
		t.Fatalf("user count = %d, want 0", userCount)
	}
}

func TestLoginRejectsUnverifiedUserWhenTurnstileEnabled(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	settings, err := appdb.EnsureLoginSettings(database)
	if err != nil {
		t.Fatal(err)
	}
	settings.TurnstileEnabled = true
	settings.TurnstileSiteKey = "site-key"
	settings.TurnstileSecretKey = "secret-key"
	if err := database.Save(settings).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouterWithMailer(t, database, &capturingMailer{})
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&models.User{
		Email:         "unverified@example.com",
		PasswordHash:  hash,
		EmailVerified: false,
		Role:          models.UserRoleUser,
		Enabled:       true,
	}).Error; err != nil {
		t.Fatal(err)
	}
	originalClient := oauthHTTPClient
	oauthHTTPClient = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       io.NopCloser(strings.NewReader(`{"success":true}`)),
			Request:    req,
		}, nil
	})}
	defer func() { oauthHTTPClient = originalClient }()
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":           "unverified@example.com",
		"password":        "password123",
		"turnstile_token": "valid-turnstile-token",
	}, nil)
	if login.Code != http.StatusForbidden {
		t.Fatalf("login = %d, want %d: %s", login.Code, http.StatusForbidden, login.Body.String())
	}
}

func TestAuthUserResponsesUseSafeDTO(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:         "auth-safe@example.com",
		PasswordHash:  hash,
		Nickname:      "Auth Safe",
		EmailVerified: true,
		Role:          models.UserRoleUser,
		Enabled:       true,
		AvatarURL:     "https://example.com/private-avatar.png",
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, database)

	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    user.Email,
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login = %d: %s", login.Code, login.Body.String())
	}
	assertNoUserPrivateFields(t, login.Body.String())
	var loginPayload testEnvelope[UserDTO]
	if err := json.Unmarshal(login.Body.Bytes(), &loginPayload); err != nil {
		t.Fatal(err)
	}
	if loginPayload.Data.Email != user.Email || loginPayload.Data.Nickname != user.Nickname {
		t.Fatalf("login user dto = %+v, want email/nickname from user", loginPayload.Data)
	}

	me := perform(router, http.MethodGet, "/api/auth/me", nil, sessionHeaders(login))
	if me.Code != http.StatusOK {
		t.Fatalf("me = %d: %s", me.Code, me.Body.String())
	}
	assertNoUserPrivateFields(t, me.Body.String())
	var mePayload testEnvelope[struct {
		Installed bool    `json:"installed"`
		User      UserDTO `json:"user"`
	}]
	if err := json.Unmarshal(me.Body.Bytes(), &mePayload); err != nil {
		t.Fatal(err)
	}
	if !mePayload.Data.Installed || mePayload.Data.User.ID != user.ID {
		t.Fatalf("me payload = %+v, want installed user %d", mePayload.Data, user.ID)
	}
}

func TestRegisterWithoutTurnstileRejectsMissingCaptcha(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	response := perform(router, http.MethodPost, "/api/auth/register", map[string]any{
		"email":    "missing-captcha@example.com",
		"password": "password123",
	}, nil)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("register = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}
	if len(sender.messages) != 0 {
		t.Fatalf("sent messages = %d, want 0", len(sender.messages))
	}
}

func TestRegisterWithoutTurnstileRejectsWrongCaptchaAndIncrementsAttempts(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)
	captcha := requestRegistrationCaptcha(t, router)

	wrongAnswer := solveCaptchaChallenge(t, captcha.Challenge) + 1
	response := perform(router, http.MethodPost, "/api/auth/register", map[string]any{
		"email":          "wrong-captcha@example.com",
		"password":       "password123",
		"captcha_id":     captcha.CaptchaID,
		"captcha_answer": fmt.Sprintf("%d", wrongAnswer),
	}, nil)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("register = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}
	var stored models.RegistrationCaptcha
	if err := database.First(&stored, "captcha_id = ?", captcha.CaptchaID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.AttemptCount != 1 {
		t.Fatalf("attempt_count = %d, want 1", stored.AttemptCount)
	}
	if len(sender.messages) != 0 {
		t.Fatalf("sent messages = %d, want 0", len(sender.messages))
	}
}

func TestRegisterWithoutTurnstileAcceptsCorrectCaptchaAndCreatesPending(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	response := registerForVerification(t, router, "correct-captcha@example.com", "password123")
	if response.VerificationID == "" {
		t.Fatal("verification_id is empty")
	}
	var captchaCount int64
	if err := database.Model(&models.RegistrationCaptcha{}).Count(&captchaCount).Error; err != nil {
		t.Fatal(err)
	}
	if captchaCount != 0 {
		t.Fatalf("captcha count = %d, want 0", captchaCount)
	}
	if len(sender.messages) != 1 {
		t.Fatalf("sent messages = %d, want 1", len(sender.messages))
	}
}

func TestRegisterDuplicateEmailWithinCooldownDoesNotResend(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	registered := registerForVerification(t, router, "cooldown@example.com", "password123")
	response := submitRegistrationWithCaptcha(t, router, "cooldown@example.com", "password123")
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("duplicate register = %d, want %d: %s", response.Code, http.StatusTooManyRequests, response.Body.String())
	}
	if len(sender.messages) != 1 {
		t.Fatalf("sent messages = %d, want 1", len(sender.messages))
	}
	var pending models.PendingRegistration
	if err := database.First(&pending, "verification_id = ?", registered.VerificationID).Error; err != nil {
		t.Fatal(err)
	}
	if pending.SentCount != 1 {
		t.Fatalf("sent_count = %d, want 1", pending.SentCount)
	}
}

func TestRegisterDuplicateEmailAfterCooldownResends(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	first := registerForVerification(t, router, "resend@example.com", "password123")
	oldSentAt := time.Now().Add(-registrationVerificationCooldown - time.Second)
	if err := database.Model(&models.PendingRegistration{}).
		Where("verification_id = ?", first.VerificationID).
		Update("last_sent_at", oldSentAt).Error; err != nil {
		t.Fatal(err)
	}
	response := submitRegistrationWithCaptcha(t, router, "resend@example.com", "password456")
	if response.Code != http.StatusOK {
		t.Fatalf("register after cooldown = %d, want %d: %s", response.Code, http.StatusOK, response.Body.String())
	}
	if len(sender.messages) != 2 {
		t.Fatalf("sent messages = %d, want 2", len(sender.messages))
	}
	var payload testEnvelope[registrationResponse]
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Data.VerificationID == "" || payload.Data.VerificationID == first.VerificationID {
		t.Fatalf("unexpected resend verification id: %+v", payload.Data)
	}
	var pending models.PendingRegistration
	if err := database.First(&pending, "verification_id = ?", payload.Data.VerificationID).Error; err != nil {
		t.Fatal(err)
	}
	if pending.SentCount != 2 {
		t.Fatalf("sent_count = %d, want 2", pending.SentCount)
	}
}

func TestRegisterDuplicateEmailSendLimit(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	registered := registerForVerification(t, router, "send-limit@example.com", "password123")
	if err := database.Model(&models.PendingRegistration{}).
		Where("verification_id = ?", registered.VerificationID).
		Updates(map[string]any{
			"last_sent_at": time.Now().Add(-registrationVerificationCooldown - time.Second),
			"sent_count":   maxRegistrationVerificationSends,
		}).Error; err != nil {
		t.Fatal(err)
	}
	response := submitRegistrationWithCaptcha(t, router, "send-limit@example.com", "password456")
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("register over send limit = %d, want %d: %s", response.Code, http.StatusTooManyRequests, response.Body.String())
	}
	if len(sender.messages) != 1 {
		t.Fatalf("sent messages = %d, want 1", len(sender.messages))
	}
}

func TestRegisterVerifyWrongCodeFails(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	registered := registerForVerification(t, router, "wrong-code@example.com", "password123")
	wrongCode := "000000"
	if sender.lastCode(t) == wrongCode {
		wrongCode = "111111"
	}
	verify := perform(router, http.MethodPost, "/api/auth/register/verify", map[string]any{
		"verification_id": registered.VerificationID,
		"code":            wrongCode,
	}, nil)
	if verify.Code != http.StatusBadRequest {
		t.Fatalf("verify = %d, want %d: %s", verify.Code, http.StatusBadRequest, verify.Body.String())
	}
	var userCount int64
	if err := database.Model(&models.User{}).Where("email = ?", "wrong-code@example.com").Count(&userCount).Error; err != nil {
		t.Fatal(err)
	}
	if userCount != 0 {
		t.Fatalf("user count = %d, want 0", userCount)
	}
	var pending models.PendingRegistration
	if err := database.First(&pending, "verification_id = ?", registered.VerificationID).Error; err != nil {
		t.Fatal(err)
	}
	if pending.AttemptCount != 1 {
		t.Fatalf("attempt_count = %d, want 1", pending.AttemptCount)
	}
}

func TestRegisterVerifyRejectsAfterMaxAttempts(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	registered := registerForVerification(t, router, "attempt-limit@example.com", "password123")
	wrongCode := wrongVerificationCode(t, sender)
	for i := 0; i < maxRegistrationVerificationAttempts; i++ {
		verify := perform(router, http.MethodPost, "/api/auth/register/verify", map[string]any{
			"verification_id": registered.VerificationID,
			"code":            wrongCode,
		}, nil)
		if verify.Code != http.StatusBadRequest {
			t.Fatalf("verify attempt %d = %d, want %d: %s", i+1, verify.Code, http.StatusBadRequest, verify.Body.String())
		}
	}
	verify := perform(router, http.MethodPost, "/api/auth/register/verify", map[string]any{
		"verification_id": registered.VerificationID,
		"code":            wrongCode,
	}, nil)
	if verify.Code != http.StatusTooManyRequests {
		t.Fatalf("verify over limit = %d, want %d: %s", verify.Code, http.StatusTooManyRequests, verify.Body.String())
	}
	var pending models.PendingRegistration
	if err := database.First(&pending, "verification_id = ?", registered.VerificationID).Error; err != nil {
		t.Fatal(err)
	}
	if pending.AttemptCount != maxRegistrationVerificationAttempts {
		t.Fatalf("attempt_count = %d, want %d", pending.AttemptCount, maxRegistrationVerificationAttempts)
	}
	var userCount int64
	if err := database.Model(&models.User{}).Where("email = ?", "attempt-limit@example.com").Count(&userCount).Error; err != nil {
		t.Fatal(err)
	}
	if userCount != 0 {
		t.Fatalf("user count = %d, want 0", userCount)
	}
}

func TestRegisterVerifyCorrectCodeCreatesVerifiedUserAndSession(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	registered := registerForVerification(t, router, "verified@example.com", "password123")
	verify := perform(router, http.MethodPost, "/api/auth/register/verify", map[string]any{
		"verification_id": registered.VerificationID,
		"code":            sender.lastCode(t),
	}, nil)
	if verify.Code != http.StatusOK {
		t.Fatalf("verify = %d, want %d: %s", verify.Code, http.StatusOK, verify.Body.String())
	}
	if !hasSessionCookie(verify.Result().Cookies()) {
		t.Fatal("verify did not set a session cookie")
	}
	var user models.User
	if err := database.First(&user, "email = ?", "verified@example.com").Error; err != nil {
		t.Fatal(err)
	}
	if !user.EmailVerified || !user.Enabled {
		t.Fatalf("user verification/enabled flags = verified:%t enabled:%t", user.EmailVerified, user.Enabled)
	}
	if user.Nickname != "verified" {
		t.Fatalf("user nickname = %q, want %q", user.Nickname, "verified")
	}
	var pendingCount int64
	if err := database.Model(&models.PendingRegistration{}).Where("email = ?", "verified@example.com").Count(&pendingCount).Error; err != nil {
		t.Fatal(err)
	}
	if pendingCount != 0 {
		t.Fatalf("pending count = %d, want 0", pendingCount)
	}
}

func TestLegacyUnverifiedRegisterVerifyOverwritesPassword(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	enableEmailRegistration(t, database)
	sender := &capturingMailer{}
	router := testRouterWithMailer(t, database, sender)

	oldHash, err := auth.HashSecret("old-password")
	if err != nil {
		t.Fatal(err)
	}
	legacy := models.User{
		Email:         "legacy@example.com",
		PasswordHash:  oldHash,
		EmailVerified: false,
		Role:          models.UserRoleUser,
		Enabled:       true,
		DailyLimit:    1000,
	}
	if err := database.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}

	registered := registerForVerification(t, router, "legacy@example.com", "new-password")
	verify := perform(router, http.MethodPost, "/api/auth/register/verify", map[string]any{
		"verification_id": registered.VerificationID,
		"code":            sender.lastCode(t),
	}, nil)
	if verify.Code != http.StatusOK {
		t.Fatalf("verify = %d, want %d: %s", verify.Code, http.StatusOK, verify.Body.String())
	}
	var user models.User
	if err := database.First(&user, "email = ?", "legacy@example.com").Error; err != nil {
		t.Fatal(err)
	}
	if !user.EmailVerified {
		t.Fatal("legacy user was not marked verified")
	}
	if auth.VerifySecret(user.PasswordHash, "old-password") {
		t.Fatal("legacy password still works after verification")
	}
	if !auth.VerifySecret(user.PasswordHash, "new-password") {
		t.Fatal("new registration password was not stored")
	}
	if user.Nickname != "legacy" {
		t.Fatalf("legacy nickname = %q, want %q", user.Nickname, "legacy")
	}
}

type registrationResponse struct {
	EmailVerificationRequired bool      `json:"email_verification_required"`
	VerificationID            string    `json:"verification_id"`
	DeliveryID                string    `json:"delivery_id"`
	EmailDeliveryStatus       string    `json:"email_delivery_status"`
	ExpiresAt                 time.Time `json:"expires_at"`
}

type captchaResponse struct {
	CaptchaID string    `json:"captcha_id"`
	Challenge string    `json:"challenge"`
	ExpiresAt time.Time `json:"expires_at"`
}

type testEnvelope[T any] struct {
	Success bool `json:"success"`
	Data    T    `json:"data"`
	Error   any  `json:"error"`
}

type capturingMailer struct {
	err      error
	settings []mailer.Settings
	messages []mailer.Message
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func (m *capturingMailer) Send(_ context.Context, settings mailer.Settings, message mailer.Message) error {
	if m.err != nil {
		return m.err
	}
	m.settings = append(m.settings, settings)
	m.messages = append(m.messages, message)
	return nil
}

func (m *capturingMailer) lastCode(t *testing.T) string {
	t.Helper()
	if len(m.messages) == 0 {
		t.Fatal("no email was sent")
	}
	code := regexp.MustCompile(`\b\d{6}\b`).FindString(m.messages[len(m.messages)-1].Text)
	if code == "" {
		t.Fatalf("verification code not found in email text: %q", m.messages[len(m.messages)-1].Text)
	}
	return code
}

func createInstalledAdmin(t *testing.T, database *gorm.DB) {
	t.Helper()
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{
		Email:         "admin@example.com",
		PasswordHash:  hash,
		EmailVerified: true,
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
	}
	if err := database.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if database.Migrator().HasTable(&models.SiteCalendar{}) {
		adminID := admin.ID
		_, _, _ = appdb.ConfirmSiteCalendar(database, "Asia/Shanghai", &adminID, models.SiteCalendarSourceInstall, time.Now())
	}
}

func enableEmailRegistration(t *testing.T, database *gorm.DB) {
	t.Helper()
	settings, err := appdb.EnsureLoginSettings(database)
	if err != nil {
		t.Fatal(err)
	}
	settings.RegistrationOpen = true
	settings.EmailRegistrationEnabled = true
	settings.EmailVerificationMode = models.EmailVerificationModeInternal
	settings.InternalSenderPrefix = "no-reply"
	markEmailDeliveryTested(settings)
	if err := database.Save(settings).Error; err != nil {
		t.Fatal(err)
	}
}

func markEmailDeliveryTested(settings *models.LoginSettings) {
	now := time.Now()
	settings.EmailDeliveryTestedAt = &now
	settings.EmailDeliveryTestHash = loginEmailSettingsFingerprint(config.Config{MailHostname: "mail.example.com"}, settings)
	settings.EmailDeliveryTestRecipient = "admin@example.com"
}

func registerForVerification(t *testing.T, router http.Handler, email, password string) registrationResponse {
	t.Helper()
	response := submitRegistrationWithCaptcha(t, router, email, password)
	if response.Code != http.StatusOK {
		t.Fatalf("register = %d, want %d: %s", response.Code, http.StatusOK, response.Body.String())
	}
	if hasSessionCookie(response.Result().Cookies()) {
		t.Fatal("register unexpectedly set a session cookie")
	}
	var payload testEnvelope[registrationResponse]
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if !payload.Success || !payload.Data.EmailVerificationRequired {
		t.Fatalf("unexpected register payload: %+v", payload)
	}
	return payload.Data
}

func submitRegistrationWithCaptcha(t *testing.T, router http.Handler, email, password string) *httptest.ResponseRecorder {
	t.Helper()
	captcha := requestRegistrationCaptcha(t, router)
	nickname, _, _ := strings.Cut(email, "@")
	return perform(router, http.MethodPost, "/api/auth/register", map[string]any{
		"email":          email,
		"nickname":       nickname,
		"password":       password,
		"captcha_id":     captcha.CaptchaID,
		"captcha_answer": fmt.Sprintf("%d", solveCaptchaChallenge(t, captcha.Challenge)),
	}, nil)
}

func requestRegistrationCaptcha(t *testing.T, router http.Handler) captchaResponse {
	t.Helper()
	response := perform(router, http.MethodPost, "/api/auth/register/captcha", nil, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("captcha = %d, want %d: %s", response.Code, http.StatusOK, response.Body.String())
	}
	var payload testEnvelope[captchaResponse]
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Data.CaptchaID == "" || payload.Data.Challenge == "" || !payload.Data.ExpiresAt.After(time.Now()) {
		t.Fatalf("unexpected captcha payload: %+v", payload)
	}
	return payload.Data
}

func solveCaptchaChallenge(t *testing.T, challenge string) int {
	t.Helper()
	var left, right int
	if _, err := fmt.Sscanf(challenge, "%d + %d = ?", &left, &right); err != nil {
		t.Fatalf("cannot solve captcha challenge %q: %v", challenge, err)
	}
	return left + right
}

func wrongVerificationCode(t *testing.T, sender *capturingMailer) string {
	t.Helper()
	wrongCode := "000000"
	if sender.lastCode(t) == wrongCode {
		wrongCode = "111111"
	}
	return wrongCode
}

func hasSessionCookie(cookies []*http.Cookie) bool {
	for _, cookie := range cookies {
		if cookie.Name == sessionCookieName && cookie.Value != "" {
			return true
		}
	}
	return false
}

func TestInstallDNSCheckBlockedAfterInstallAndGatesDevMode(t *testing.T) {
	// 生产模式（cfg.DevMode=false）即使请求体传入 dev_mode=true，也不得走 .test 跳过捷径。
	prodDB := httpTestDB(t)
	prodRouter := testRouterWithConfig(t, prodDB, func(cfg *config.Config) {
		cfg.DevMode = false
		cfg.MailHostname = "mail.demo.test"
		cfg.ExpectedMX = "mail.demo.test"
	})
	prodResp := perform(prodRouter, http.MethodPost, "/api/install/dns-check", map[string]any{
		"domain":   "demo.test",
		"dev_mode": true,
	}, nil)
	if prodResp.Code != http.StatusBadRequest {
		t.Fatalf("prod dns-check with body dev_mode=true = %d %s, want 400", prodResp.Code, prodResp.Body.String())
	}

	// 开发模式（cfg.DevMode=true）未安装前允许 .test 捷径。
	devDB := httpTestDB(t)
	devRouter := testRouterWithConfig(t, devDB, func(cfg *config.Config) {
		cfg.DevMode = true
		cfg.MailHostname = "mail.demo.test"
		cfg.ExpectedMX = "mail.demo.test"
	})
	devResp := perform(devRouter, http.MethodPost, "/api/install/dns-check", map[string]any{
		"domain":   "demo.test",
		"dev_mode": true,
	}, nil)
	if devResp.Code != http.StatusOK || !strings.Contains(devResp.Body.String(), `"verified":true`) {
		t.Fatalf("dev dns-check before install = %d %s, want 200 verified", devResp.Code, devResp.Body.String())
	}

	// 已安装后，无论 dev_mode 如何都必须返回 409 already installed。
	createInstalledAdmin(t, devDB)
	afterInstall := perform(devRouter, http.MethodPost, "/api/install/dns-check", map[string]any{
		"domain":   "demo.test",
		"dev_mode": true,
	}, nil)
	if afterInstall.Code != http.StatusConflict {
		t.Fatalf("dns-check after install = %d %s, want 409", afterInstall.Code, afterInstall.Body.String())
	}
	if !strings.Contains(afterInstall.Body.String(), "already installed") {
		t.Fatalf("dns-check after install body = %s", afterInstall.Body.String())
	}
}

func TestInstallStatusRedactsInternalConfigForRegularUser(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	regular := models.User{
		Email:         "regular-status@example.test",
		PasswordHash:  hash,
		EmailVerified: true,
		Role:          models.UserRoleUser,
		Enabled:       true,
	}
	if err := database.Create(&regular).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouterWithConfig(t, database, func(cfg *config.Config) {
		cfg.HTTPAddr = ":3000"
		cfg.SMTPAddr = ":2525"
		cfg.PublicBaseURL = "https://mail.example.com"
		cfg.MailHostname = "mail.example.com"
		cfg.ExpectedMX = "mail.example.com"
		cfg.DatabaseDriver = "postgres"
		cfg.DatabaseURL = "postgres://user:pass@127.0.0.1:5432/jovemail?sslmode=disable"
		cfg.EnvPath = "/opt/jovemail/.env"
	})

	userLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    regular.Email,
		"password": "password123",
	}, nil)
	if userLogin.Code != http.StatusOK {
		t.Fatalf("user login = %d %s", userLogin.Code, userLogin.Body.String())
	}
	userStatus := perform(router, http.MethodGet, "/api/install/status", nil, sessionHeaders(userLogin))
	if userStatus.Code != http.StatusOK {
		t.Fatalf("user install status = %d %s", userStatus.Code, userStatus.Body.String())
	}
	var payload testEnvelope[map[string]any]
	if err := json.Unmarshal(userStatus.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if _, exists := payload.Data["deployment"]; exists {
		t.Fatalf("regular user install status leaked deployment: %s", userStatus.Body.String())
	}
	cfgMap, ok := payload.Data["config"].(map[string]any)
	if !ok {
		t.Fatalf("regular user install status config missing: %s", userStatus.Body.String())
	}
	for _, forbidden := range []string{"http_addr", "smtp_addr", "database_driver", "database_url", "env_path"} {
		if _, exists := cfgMap[forbidden]; exists {
			t.Fatalf("regular user install status leaked config.%s: %s", forbidden, userStatus.Body.String())
		}
	}
}

func TestInstallWritesSecretEncryptionKeyToEnv(t *testing.T) {
	t.Run("auto-generates 64-char hex key when absent", func(t *testing.T) {
		database := httpTestDB(t)
		envPath := filepath.Join(t.TempDir(), ".env")
		router := testRouterWithConfig(t, database, func(cfg *config.Config) {
			cfg.DevMode = false
			cfg.EnvPath = envPath
			cfg.SecretEncryptionKey = ""
		})
		resp := perform(router, http.MethodPost, "/api/install", map[string]any{
			"admin_email":       "admin@example.com",
			"admin_password":    "password123",
			"database_driver":   "sqlite",
			"database_url":      ":memory:",
			"public_base_url":   "https://mail.example.com",
			"mail_hostname":     "mail.example.com",
			"expected_mx":       "mail.example.com",
			"business_timezone": "Asia/Shanghai",
		}, nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("install = %d %s", resp.Code, resp.Body.String())
		}
		raw, err := os.ReadFile(envPath)
		if err != nil {
			t.Fatal(err)
		}
		match := regexp.MustCompile(`SECRET_ENCRYPTION_KEY="([^"]+)"`).FindStringSubmatch(string(raw))
		if len(match) != 2 {
			t.Fatalf("env missing SECRET_ENCRYPTION_KEY:\n%s", string(raw))
		}
		if len(match[1]) != 64 {
			t.Fatalf("generated SECRET_ENCRYPTION_KEY len = %d, want 64", len(match[1]))
		}
		if _, err := hex.DecodeString(match[1]); err != nil {
			t.Fatalf("generated SECRET_ENCRYPTION_KEY not valid hex: %v", err)
		}
	})

	t.Run("preserves configured key", func(t *testing.T) {
		database := httpTestDB(t)
		envPath := filepath.Join(t.TempDir(), ".env")
		preset := strings.Repeat("ab", 32)
		router := testRouterWithConfig(t, database, func(cfg *config.Config) {
			cfg.DevMode = false
			cfg.EnvPath = envPath
			cfg.SecretEncryptionKey = preset
		})
		resp := perform(router, http.MethodPost, "/api/install", map[string]any{
			"admin_email":       "admin@example.com",
			"admin_password":    "password123",
			"database_driver":   "sqlite",
			"database_url":      ":memory:",
			"public_base_url":   "https://mail.example.com",
			"mail_hostname":     "mail.example.com",
			"expected_mx":       "mail.example.com",
			"business_timezone": "Asia/Shanghai",
		}, nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("install = %d %s", resp.Code, resp.Body.String())
		}
		raw, err := os.ReadFile(envPath)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(raw), `SECRET_ENCRYPTION_KEY="`+preset+`"`) {
			t.Fatalf("env did not preserve configured SECRET_ENCRYPTION_KEY:\n%s", string(raw))
		}
	})
}

func TestAdminLoginSettingsSealsSecretsAtRestAndDecryptsOnUse(t *testing.T) {
	database := httpTestDB(t)
	createInstalledAdmin(t, database)
	ciph, err := secret.New("login-settings-encryption-key-0123456789")
	if err != nil {
		t.Fatal(err)
	}
	sender := &capturingMailer{}
	cfg := config.Config{
		DevMode:             false,
		MailHostname:        "mail.example.com",
		ExpectedMX:          "mail.example.com",
		SessionSecret:       "login-settings-session-secret-0123456789",
		InboxTokenSecret:    "login-settings-inbox-secret-0123456789",
		SecretEncryptionKey: "login-settings-encryption-key-0123456789",
	}
	handler := &Handler{
		Config:   cfg,
		DB:       database,
		Sessions: auth.NewSessionService(cfg.SessionSecret, database),
		Mailer:   sender,
		Secrets:  ciph,
	}
	handler.EmailWorker = emaildelivery.NewWorker(database, sender)
	handler.EmailWorker.OnSuccess = EmailDeliverySuccessCallback(cfg)
	router := NewRouter(handler)

	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    "admin@example.com",
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)

	registrationDraft := map[string]any{
		"registration_open":          true,
		"email_registration_enabled": true,
		"email_verification_mode":    models.EmailVerificationModeSMTP,
		"smtp_host":                  "smtp.example.com",
		"smtp_port":                  587,
		"smtp_security":              models.SMTPSecuritySTARTTLS,
		"smtp_username":              "mailer",
		"smtp_password":              "smtp-pass-plain-value",
		"smtp_from_email":            "no-reply@example.com",
	}
	registrationPatch := map[string]any{
		"expected_version":           1,
		"registration_open":          true,
		"email_registration_enabled": true,
		"email_verification_mode":    models.EmailVerificationModeSMTP,
		"smtp_host":                  "smtp.example.com",
		"smtp_port":                  587,
		"smtp_security":              models.SMTPSecuritySTARTTLS,
		"smtp_username":              "mailer",
		"smtp_password":              "smtp-pass-plain-value",
		"smtp_from_email":            "no-reply@example.com",
	}
	securityPatch := map[string]any{
		"expected_version":     1,
		"turnstile_enabled":    true,
		"turnstile_site_key":   "ts-site-key",
		"turnstile_secret_key": "ts-secret-plain-value",
	}

	tested := perform(router, http.MethodPost, "/api/admin/registration-settings/test-email", map[string]any{
		"recipient": "owner@example.com",
		"settings":  registrationDraft,
	}, headers)
	if tested.Code != http.StatusOK {
		t.Fatalf("test email = %d %s", tested.Code, tested.Body.String())
	}

	savedReg := perform(router, http.MethodPatch, "/api/admin/registration-settings", registrationPatch, headers)
	if savedReg.Code != http.StatusOK {
		t.Fatalf("patch registration settings = %d %s", savedReg.Code, savedReg.Body.String())
	}
	if strings.Contains(savedReg.Body.String(), "smtp-pass-plain-value") {
		t.Fatalf("registration patch response leaked plaintext secret: %s", savedReg.Body.String())
	}

	savedSec := perform(router, http.MethodPatch, "/api/admin/login-security", securityPatch, headers)
	if savedSec.Code != http.StatusOK {
		t.Fatalf("patch login security = %d %s", savedSec.Code, savedSec.Body.String())
	}
	if strings.Contains(savedSec.Body.String(), "ts-secret-plain-value") {
		t.Fatalf("security patch response leaked plaintext secret: %s", savedSec.Body.String())
	}

	// 数据库必须存 AES-GCM v1: 密文，而非明文。
	var stored models.LoginSettings
	if err := database.First(&stored).Error; err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(stored.TurnstileSecretKey, "v1:") || strings.Contains(stored.TurnstileSecretKey, "ts-secret-plain-value") {
		t.Fatalf("turnstile_secret_key not sealed in DB: %q", stored.TurnstileSecretKey)
	}
	if !strings.HasPrefix(stored.SMTPPassword, "v1:") || strings.Contains(stored.SMTPPassword, "smtp-pass-plain-value") {
		t.Fatalf("smtp_password not sealed in DB: %q", stored.SMTPPassword)
	}

	// 读取管理端与公开端登录设置时，email_delivery_ready 必须因明文指纹一致仍为 true。
	adminGet := perform(router, http.MethodGet, "/api/admin/registration-settings", nil, headers)
	if adminGet.Code != http.StatusOK || !strings.Contains(adminGet.Body.String(), `"email_delivery_ready":true`) {
		t.Fatalf("admin get registration settings = %d %s", adminGet.Code, adminGet.Body.String())
	}
	publicGet := perform(router, http.MethodGet, "/api/auth/login-settings", nil, nil)
	if publicGet.Code != http.StatusOK || !strings.Contains(publicGet.Body.String(), `"email_delivery_ready":true`) {
		t.Fatalf("public get login settings = %d %s", publicGet.Code, publicGet.Body.String())
	}

	// 使用掩码 "***" 再次触发测试邮件时，应解封密文并向 SMTP 发送真实明文密码。
	retest := perform(router, http.MethodPost, "/api/admin/registration-settings/test-email", map[string]any{
		"recipient": "owner@example.com",
		"settings": map[string]any{
			"smtp_password": "***",
		},
	}, headers)
	if retest.Code != http.StatusOK {
		t.Fatalf("retest email = %d %s", retest.Code, retest.Body.String())
	}
	if len(sender.settings) < 2 || sender.settings[1].SMTPPassword != "smtp-pass-plain-value" {
		t.Fatalf("retest mailer settings = %+v, want decrypted smtp password", sender.settings)
	}

	// Turnstile 校验应向 Cloudflare 发送解封后的真实明文密钥。
	var sentTurnstileSecret string
	originalClient := oauthHTTPClient
	oauthHTTPClient = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		rawBody, _ := io.ReadAll(req.Body)
		var body map[string]string
		_ = json.Unmarshal(rawBody, &body)
		sentTurnstileSecret = body["secret"]
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       io.NopCloser(strings.NewReader(`{"success":true}`)),
			Request:    req,
		}, nil
	})}
	defer func() { oauthHTTPClient = originalClient }()

	if err := handler.verifyTurnstileIfEnabled("tok-123"); err != nil {
		t.Fatalf("verifyTurnstileIfEnabled failed: %v", err)
	}
	if sentTurnstileSecret != "ts-secret-plain-value" {
		t.Fatalf("turnstile verify secret = %q, want decrypted plaintext", sentTurnstileSecret)
	}
}
