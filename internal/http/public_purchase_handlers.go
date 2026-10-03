package httpapi

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/publicmail"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type publicPurchaseRequest struct {
	SourceID   string `json:"source_id"`
	Count      int    `json:"count"`
	TTLHours   int    `json:"ttl_hours"`
	Credential string `json:"credential"`
}

type publicPurchaseDTO struct {
	Items []publicMailboxDTO `json:"items"`
}

func (h *Handler) purchasePublicCatalog(c *gin.Context) {
	actor, ownerID, allowed := h.requirePublicOwner(c)
	if !allowed {
		return
	}
	var input publicPurchaseRequest
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	settings, _, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if !settings.PublicEnabled {
		fail(c, http.StatusConflict, "public plane is disabled")
		return
	}
	sourceID := strings.ToLower(strings.TrimSpace(input.SourceID))
	setting, err := h.loadPublicSourceSetting(sourceID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			notFoundPublic(c)
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if !setting.Enabled {
		fail(c, http.StatusConflict, "source is disabled")
		return
	}
	buyMin, buyMax := publicBuyRange(settings)
	if input.Count < buyMin || input.Count > buyMax {
		fail(c, http.StatusConflict, "count is outside the allowed range")
		return
	}
	ttlMin, ttlMax := publicTTLRange(settings)
	if input.TTLHours < ttlMin || input.TTLHours > ttlMax {
		fail(c, http.StatusConflict, "ttl is outside the allowed range")
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlanePublic) {
		return
	}
	n := int64(input.Count)
	if !actor.isAdmin() {
		if err := quota.CanBuy(h.DB, ownerID, quota.PlanePublic, n); err != nil {
			var exhausted *quota.ErrQuotaExhausted
			if errors.As(err, &exhausted) {
				failQuota(c, exhausted)
				return
			}
			var disabled *quota.ErrUserDisabled
			if errors.As(err, &disabled) {
				fail(c, http.StatusForbidden, "user disabled")
				return
			}
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}
	cred, userCredID, err := h.resolvePurchaseCredential(ownerID, setting, input.Credential)
	if err != nil {
		var client publicClientError
		if errors.As(err, &client) {
			fail(c, client.status, client.message)
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	adapter, err := h.publicAdapter(c, setting)
	if err != nil {
		failPublicSource(c, err)
		return
	}
	ctx := c.Request.Context()
	boxes, err := adapter.Create(ctx, cred, input.Count)
	if err != nil {
		failPublicSource(c, err)
		return
	}
	var expiresAt *time.Time
	if input.TTLHours > 0 {
		t := time.Now().Add(time.Duration(input.TTLHours) * time.Hour)
		expiresAt = &t
	}
	rows := make([]models.PublicMailbox, 0, len(boxes))
	txErr := h.DB.Transaction(func(tx *gorm.DB) error {
		if !actor.isAdmin() {
			if err := quota.Consume(tx, ownerID, quota.DimPublicBoxDaily, n); err != nil {
				return err
			}
		}
		for _, box := range boxes {
			sealed, err := h.sealSecret(box.Secret)
			if err != nil {
				return err
			}
			row := models.PublicMailbox{
				OwnerID:              ownerID,
				SourceID:             setting.SourceID,
				Address:              strings.TrimSpace(box.Address),
				CredentialOrigin:     cred.Origin,
				UserCredentialID:     userCredID,
				ProviderSecretCipher: sealed,
				ProviderMetaJSON:     box.MetaJSON,
				ExpiresAt:            expiresAt,
			}
			if err := tx.Create(&row).Error; err != nil {
				return err
			}
			rows = append(rows, row)
		}
		return nil
	})
	if txErr != nil {
		for _, box := range boxes {
			_ = adapter.DeleteRemote(ctx, box, cred)
		}
		_ = h.DB.Where("owner_id = ? AND source_id = ? AND address IN ?", ownerID, setting.SourceID, createdAddresses(boxes)).
			Delete(&models.PublicMailbox{})
		var exhausted *quota.ErrQuotaExhausted
		if errors.As(txErr, &exhausted) {
			failQuota(c, exhausted)
			return
		}
		fail(c, http.StatusInternalServerError, txErr.Error())
		return
	}
	items := make([]publicMailboxDTO, 0, len(rows))
	for _, row := range rows {
		items = append(items, publicMailboxToDTO(row))
	}
	created(c, publicPurchaseDTO{Items: items})
}

func createdAddresses(boxes []publicmail.CreatedBox) []string {
	out := make([]string, 0, len(boxes))
	for _, box := range boxes {
		if addr := strings.TrimSpace(box.Address); addr != "" {
			out = append(out, addr)
		}
	}
	return out
}

func (h *Handler) resolvePurchaseCredential(ownerID uint, setting models.PublicSourceSetting, requested string) (publicmail.Credential, *uint, error) {
	mode := effectivePublicCredentialMode(setting)
	requested = strings.ToLower(strings.TrimSpace(requested))
	cred := publicmail.Credential{}
	switch mode {
	case models.PublicCredentialModeNone:
		if requested != "" && requested != publicmail.OriginNone {
			return cred, nil, publicClientError{status: http.StatusBadRequest, message: "credential must be none"}
		}
		cred.Origin = publicmail.OriginNone
		return cred, nil, nil
	case models.PublicCredentialModeUserOnly:
		if requested != "" && requested != publicmail.OriginUser {
			return cred, nil, publicClientError{status: http.StatusBadRequest, message: "credential must be user"}
		}
		return h.userPurchaseCredential(ownerID, setting.SourceID)
	case models.PublicCredentialModeSiteOrUser:
		switch requested {
		case publicmail.OriginSite:
			secret := h.openSecret(setting.SiteSecretCipher)
			if strings.TrimSpace(secret) == "" {
				return cred, nil, publicClientError{status: http.StatusBadRequest, message: "site credential is not configured"}
			}
			cred.Origin = publicmail.OriginSite
			cred.Secret = secret
			return cred, nil, nil
		case publicmail.OriginUser:
			return h.userPurchaseCredential(ownerID, setting.SourceID)
		default:
			return cred, nil, publicClientError{status: http.StatusBadRequest, message: "credential must be site or user"}
		}
	default:
		return cred, nil, publicClientError{status: http.StatusBadRequest, message: "invalid credential_mode"}
	}
}

func (h *Handler) userPurchaseCredential(ownerID uint, sourceID string) (publicmail.Credential, *uint, error) {
	cred := publicmail.Credential{Origin: publicmail.OriginUser}
	var row models.PublicUserCredential
	err := h.DB.Where("owner_id = ? AND source_id = ?", ownerID, sourceID).First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) || strings.TrimSpace(row.SecretCipher) == "" {
		return cred, nil, publicClientError{status: http.StatusBadRequest, message: "user credential is not configured"}
	}
	if err != nil {
		return cred, nil, err
	}
	secret := h.openSecret(row.SecretCipher)
	if strings.TrimSpace(secret) == "" {
		return cred, nil, publicClientError{status: http.StatusBadRequest, message: "user credential is not configured"}
	}
	cred.Secret = secret
	cred.UserSecret = secret
	id := row.ID
	return cred, &id, nil
}

func (h *Handler) listPublicMailboxes(c *gin.Context) {
	_, ownerID, allowed := h.requirePublicOwner(c)
	if !allowed {
		return
	}
	var boxes []models.PublicMailbox
	if err := h.DB.Where("owner_id = ?", ownerID).Order("created_at desc").Find(&boxes).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]publicMailboxDTO, 0, len(boxes))
	for _, box := range boxes {
		items = append(items, publicMailboxToDTO(box))
	}
	ok(c, gin.H{"items": items})
}

func (h *Handler) deletePublicMailbox(c *gin.Context) {
	_, ownerID, allowed := h.requirePublicOwner(c)
	if !allowed {
		return
	}
	id, okID := parsePublicUint(c.Param("id"))
	if !okID {
		notFoundPublic(c)
		return
	}
	box, err := h.loadOwnedPublicMailbox(ownerID, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			notFoundPublic(c)
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	setting, _ := h.loadPublicSourceSetting(box.SourceID)
	createdBox := h.createdBoxFrom(box)
	cred, credErr := h.credentialForPublicBox(box, setting)
	var blobKeys []string
	txErr := h.DB.Transaction(func(tx *gorm.DB) error {
		query := tx.Model(&models.Message{}).Where("public_mailbox_id = ?", box.ID)
		keys, err := collectMessageStorageKeys(tx, query)
		if err != nil {
			return err
		}
		blobKeys = keys
		if err := deleteMessageDependentsForQuery(tx, query); err != nil {
			return err
		}
		if err := tx.Unscoped().Where("public_mailbox_id = ?", box.ID).Delete(&models.Message{}).Error; err != nil {
			return err
		}
		return tx.Delete(&box).Error
	})
	if txErr != nil {
		fail(c, http.StatusInternalServerError, txErr.Error())
		return
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	if credErr == nil {
		if adapter, err := h.publicAdapter(c, setting); err == nil {
			_ = adapter.DeleteRemote(c.Request.Context(), createdBox, cred)
		}
	}
	ok(c, gin.H{"deleted": true})
}
