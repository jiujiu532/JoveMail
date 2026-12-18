package httpapi

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func seedDomainConsent(t *testing.T, db *gorm.DB, ids ...uint) {
	t.Helper()
	for _, id := range ids {
		if err := db.Create(&models.PurchaseConsent{UserID: id, Category: "domain", Version: domainTermsVersion, AcceptedAt: time.Now()}).Error; err != nil {
			t.Fatal(err)
		}
	}
}

func TestPurchaseConsentOwnerVersionAndRevoke(t *testing.T) {
	db := httpTestDB(t)
	owner := seedPatchUserTarget(t, db)
	other := models.User{Email: "other@example.test", PasswordHash: owner.PasswordHash, Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "agreements.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	h, router := domainPurchaseTestHandler(t, db)
	engine := router.(*gin.Engine)
	h.registerIdentityRoutes(engine.Group("/api", h.requireSameOriginSessionWrite()))
	session := purchaseSessionHeaders(t, h, owner)
	session["Sec-Fetch-Site"] = "same-origin"
	_, plain, err := h.APIKeys.CreateFor(&owner.ID, "synthetic", 50, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	key := map[string]string{"X-API-Key": plain}
	const route = "/api/user/purchase-consents"
	body := map[string]any{"version": domainTermsVersion, "accepted": true}
	put := func(category string, headers map[string]string, want int) {
		t.Helper()
		res := perform(engine, http.MethodPut, route+"/"+category, body, headers)
		if res.Code != want {
			t.Fatalf("consent for %s = %d, want %d", category, res.Code, want)
		}
	}
	checkRead := func(want bool) {
		t.Helper()
		res := perform(engine, http.MethodGet, route, nil, session)
		var result testEnvelope[struct {
			Items []purchaseConsentDTO `json:"items"`
		}]
		if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &result) != nil || len(result.Data.Items) != 2 ||
			result.Data.Items[0].Category != "domain" || result.Data.Items[0].Accepted != want || result.Data.Items[1].Accepted {
			t.Fatalf("unexpected consent state, status %d", res.Code)
		}
	}
	put("domain", key, http.StatusUnauthorized)
	put("inventory", session, http.StatusConflict)
	body["user_id"] = other.ID
	put("domain", session, http.StatusBadRequest)
	delete(body, "user_id")
	seedDomainConsent(t, db, other.ID)
	if err := db.Create(&models.PurchaseConsent{UserID: owner.ID, Category: "domain", Version: "retired", AcceptedAt: time.Now()}).Error; err != nil {
		t.Fatal(err)
	}
	checkRead(false)
	purchase := func(path, prefix, version string, headers map[string]string, want int) {
		t.Helper()
		res := perform(engine, http.MethodPost, path, map[string]any{"domain": domain.Domain, "prefix": prefix, "count": 1, "terms_version": version}, headers)
		if res.Code != want {
			t.Fatalf("%s %s = %d, want %d", path, prefix, res.Code, want)
		}
	}
	purchase("/api/generate-email", "a", domainTermsVersion, key, http.StatusPreconditionRequired)
	purchase("/api/generate-email", "a", inventoryTermsVersion, session, http.StatusPreconditionRequired)
	purchase("/api/domain-catalog/purchase", "b", "", session, http.StatusPreconditionRequired)
	if countFirstPartyMailboxes(t, db) != 0 {
		t.Fatal("unconfirmed purchase changed inventory")
	}
	put("domain", session, http.StatusOK)
	checkRead(true)
	purchase("/api/generate-email", "a", "", key, http.StatusCreated)
	purchase("/api/generate-email", "b", "", session, http.StatusPreconditionRequired)
	body["accepted"] = false
	put("domain", session, http.StatusOK)
	checkRead(false)
	purchase("/api/generate-email", "a", "", key, http.StatusOK)
	purchase("/api/domain-catalog/purchase", "b", domainTermsVersion, key, http.StatusPreconditionRequired)
	if countFirstPartyMailboxes(t, db) != 1 {
		t.Fatal("revoked or reused purchase changed inventory")
	}
}
