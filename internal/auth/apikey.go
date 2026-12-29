package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
)

var (
	ErrAPIKeyMissing  = errors.New("api key missing")
	ErrAPIKeyInvalid  = errors.New("api key invalid")
	ErrAPIKeyDisabled = errors.New("api key disabled")
	ErrAPIKeyExpired  = errors.New("api key expired")
	ErrAPIQuota       = errors.New("api key quota exceeded")
	ErrAPIDailyQuota  = apiQuotaError("api key daily quota exceeded")
	ErrAPITotalQuota  = apiQuotaError("api key total quota exceeded")
)

const apiKeyPrefixLength = 24
const defaultHashCost = 12
const sha256HashPrefix = "sha256:"

var hashCost atomic.Pointer[int]

func init() {
	cost := defaultHashCost
	hashCost.Store(&cost)
}

func currentHashCost() int {
	if cost := hashCost.Load(); cost != nil {
		return *cost
	}
	return defaultHashCost
}

type apiQuotaError string

func (e apiQuotaError) Error() string {
	return string(e)
}

func (e apiQuotaError) Is(target error) bool {
	return target == ErrAPIQuota
}

type APIKeyService struct {
	DB       *gorm.DB
	Calendar *localday.Calendar
	Clock    localday.Clock
}

func (s APIKeyService) now() time.Time {
	if s.Clock != nil {
		return s.Clock.Now()
	}
	return time.Now()
}

func (s APIKeyService) resolveCalendar() (*localday.Calendar, error) {
	return sitecal.ResolveOrLegacy(s.DB, s.Calendar)
}

func GenerateAPIKey() (plain string, prefix string, err error) {
	random := make([]byte, 32)
	if _, err := rand.Read(random); err != nil {
		return "", "", err
	}
	plain = "key-jovemail-" + base64.RawURLEncoding.EncodeToString(random)
	prefix = plain
	if len(prefix) > apiKeyPrefixLength {
		prefix = prefix[:apiKeyPrefixLength]
	}
	return plain, prefix, nil
}

func HashSecret(secret string) (string, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte(secret), currentHashCost())
	return string(hash), err
}

// HashToken 对高熵随机令牌做 SHA-256 摘要，避免批量签发时的 bcrypt CPU 放大。
func HashToken(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return sha256HashPrefix + hex.EncodeToString(sum[:])
}

func VerifySecret(hash, secret string) bool {
	if strings.HasPrefix(hash, sha256HashPrefix) {
		expected := HashToken(secret)
		return subtle.ConstantTimeCompare([]byte(hash), []byte(expected)) == 1
	}
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(secret)) == nil
}

func SetHashCostForTesting(cost int) func() {
	next := cost
	previous := hashCost.Swap(&next)
	return func() {
		hashCost.Store(previous)
	}
}

func (s APIKeyService) Create(name string, dailyLimit, totalLimit int64) (*models.APIKey, string, error) {
	return s.CreateFor(nil, name, dailyLimit, totalLimit, nil)
}

func (s APIKeyService) CreateFor(ownerID *uint, name string, dailyLimit, totalLimit int64, expiresAt *time.Time) (*models.APIKey, string, error) {
	// 内部签发调用固定在首版的操作清单，新增路由不自动赋权。
	scope := models.APIKeyScope{AllResources: true, Operations: []string{
		"availableDomains", "listMailboxes", "generateEmail", "generateShare", "purchaseDomainCatalog", "deleteMailbox",
		"listEmails", "getEmail", "markEmailRead", "nextEmail", "downloadEmailAttachment", "downloadEmailRaw", "deleteEmail", "clearEmails",
		"listRemoteMailAccounts", "listRemoteMail", "nextRemoteMail", "getRemoteMailMessage", "stats",
	}}
	return s.createFor(ownerID, name, dailyLimit, totalLimit, expiresAt, nil, scope)
}

// CreateScoped 由控制台在核对权限后调用，按签发时选择的范围保存。
func (s APIKeyService) CreateScoped(ownerID uint, name string, dailyLimit, totalLimit int64, expiresAt *time.Time, scope models.APIKeyScope) (*models.APIKey, string, error) {
	if ownerID == 0 || len(scope.Operations) == 0 {
		return nil, "", ErrAPIKeyInvalid
	}
	return s.createFor(&ownerID, name, dailyLimit, totalLimit, expiresAt, nil, scope)
}

// CreateBatchReader 仅在创建时写入不可更改的任务范围。
func (s APIKeyService) CreateBatchReader(ownerID, taskID uint, name string, dailyLimit int64) (*models.APIKey, string, error) {
	if ownerID == 0 || taskID == 0 {
		return nil, "", ErrAPIKeyInvalid
	}
	return s.createFor(&ownerID, name, dailyLimit, 0, nil, &taskID, models.APIKeyScope{})
}

func (s APIKeyService) createFor(ownerID *uint, name string, dailyLimit, totalLimit int64, expiresAt *time.Time, taskID *uint, scope models.APIKeyScope) (*models.APIKey, string, error) {
	plain, prefix, err := GenerateAPIKey()
	if err != nil {
		return nil, "", err
	}
	hash, err := HashSecret(plain)
	if err != nil {
		return nil, "", err
	}
	// KeyValue is intentionally left empty for new keys: only prefix + bcrypt hash
	// are persisted. The plaintext is returned once to the create caller.
	key := &models.APIKey{
		OwnerID:     ownerID,
		BatchTaskID: taskID,
		Scope:       scope,
		Name:        strings.TrimSpace(name),
		KeyPrefix:   prefix,
		KeyHash:     hash,
		KeyValue:    "",
		Enabled:     true,
		DailyLimit:  dailyLimit,
		TotalLimit:  totalLimit,
		ExpiresAt:   expiresAt,
	}
	if key.Name == "" {
		key.Name = "default"
	}
	if err := s.DB.Create(key).Error; err != nil {
		return nil, "", err
	}
	return key, plain, nil
}

func (s APIKeyService) Authenticate(plain string) (*models.APIKey, error) {
	plain = strings.TrimSpace(plain)
	if plain == "" {
		return nil, ErrAPIKeyMissing
	}

	prefix := plain
	if len(prefix) > apiKeyPrefixLength {
		prefix = prefix[:apiKeyPrefixLength]
	}
	var candidates []models.APIKey
	if err := s.DB.Where("key_prefix = ?", prefix).Find(&candidates).Error; err != nil {
		return nil, err
	}
	for _, candidate := range candidates {
		if candidate.KeyHash != "" && VerifySecret(candidate.KeyHash, plain) {
			return validateAPIKeyAt(candidate, s.now())
		}
	}

	// Legacy rows may still store the full key in key_value; never write new plaintext.
	var stored models.APIKey
	err := s.DB.Where("key_value = ? AND key_value <> ''", plain).First(&stored).Error
	if err == nil {
		return validateAPIKeyAt(stored, s.now())
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	return nil, ErrAPIKeyInvalid
}

func validateAPIKeyAt(candidate models.APIKey, now time.Time) (*models.APIKey, error) {
	if !candidate.Enabled {
		return nil, ErrAPIKeyDisabled
	}
	if candidate.ExpiresAt != nil && !candidate.ExpiresAt.After(now) {
		return nil, ErrAPIKeyExpired
	}
	key := candidate
	return &key, nil
}

func (s APIKeyService) Consume(key *models.APIKey) error {
	if key == nil {
		return ErrAPIKeyMissing
	}
	cal, err := s.resolveCalendar()
	if err != nil {
		return err
	}
	now := s.now()
	// 跨天判据在 Go 侧按站点业务日历预算日界，SQL 走跨方言精确 UTC 比较，
	// 彻底消除 SQLite 偏移字典序与 Postgres 会话时区误判。
	todayStart, _ := cal.DayBounds(now)
	beforeCond, beforeArg := sitecal.TimestampBeforeExpr(s.DB, "last_used_at", todayStart)
	expiresCond, expiresArg := sitecal.TimestampAfterExpr(s.DB, "expires_at", now)
	nowUTC := now.UTC()
	result := s.DB.Model(&models.APIKey{}).
		Where("id = ? AND enabled = ?", key.ID, true).
		Where("(daily_limit = 0 OR last_used_at IS NULL OR "+beforeCond+" OR used_today < daily_limit)", beforeArg).
		Where("(total_limit = 0 OR total_used < total_limit)").
		Where("(expires_at IS NULL OR "+expiresCond+")", expiresArg).
		Updates(map[string]interface{}{
			"used_today":   gorm.Expr("CASE WHEN last_used_at IS NULL OR "+beforeCond+" THEN 1 ELSE used_today + 1 END", beforeArg),
			"total_used":   gorm.Expr("total_used + 1"),
			"last_used_at": nowUTC,
		})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return s.consumeFailure(key.ID, cal, now)
	}
	return s.DB.First(key, key.ID).Error
}

func (s APIKeyService) consumeFailure(keyID uint, cal *localday.Calendar, now time.Time) error {
	var fresh models.APIKey
	if err := s.DB.First(&fresh, keyID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrAPIKeyInvalid
		}
		return err
	}
	if !fresh.Enabled {
		return ErrAPIKeyDisabled
	}
	if fresh.ExpiresAt != nil && !fresh.ExpiresAt.After(now) {
		return ErrAPIKeyExpired
	}
	if fresh.TotalLimit > 0 && fresh.TotalUsed >= fresh.TotalLimit {
		return ErrAPITotalQuota
	}
	if fresh.DailyLimit > 0 && fresh.UsedToday >= fresh.DailyLimit && fresh.LastUsedAt != nil && cal.SameDay(*fresh.LastUsedAt, now) {
		return ErrAPIDailyQuota
	}
	return ErrAPIQuota
}

func UsageFor(key *models.APIKey) map[string]string {
	return UsageForWithCalendar(key, localday.SystemLocal(), time.Now())
}

// UsageForWithCalendar 按站点业务日历与给定时刻计算 API Key 用量响应头/信封字段。
func UsageForWithCalendar(key *models.APIKey, cal *localday.Calendar, now time.Time) map[string]string {
	if key == nil {
		return nil
	}
	if cal == nil {
		cal = localday.SystemLocal()
	}
	if now.IsZero() {
		now = time.Now()
	}
	// 日桶在下次成功结算时才更新，跨日的拒绝回执也要按当前站点自然日展示。
	usedToday := key.UsedToday
	if key.LastUsedAt != nil && !cal.SameDay(*key.LastUsedAt, now) {
		usedToday = 0
	}
	remainingToday, dailyUnlimited := remainingQuota(key.DailyLimit, usedToday)
	remainingTotal, totalUnlimited := remainingQuota(key.TotalLimit, key.TotalUsed)
	return map[string]string{
		"daily_limit":     strconv.FormatInt(key.DailyLimit, 10),
		"used_today":      strconv.FormatInt(usedToday, 10),
		"remaining_today": remainingToday,
		"daily_unlimited": strconv.FormatBool(dailyUnlimited),
		"total_limit":     strconv.FormatInt(key.TotalLimit, 10),
		"total_usage":     strconv.FormatInt(key.TotalUsed, 10),
		"remaining_total": remainingTotal,
		"total_unlimited": strconv.FormatBool(totalUnlimited),
	}
}

func remainingQuota(limit, used int64) (string, bool) {
	if limit <= 0 {
		return "unlimited", true
	}
	remaining := limit - used
	if remaining < 0 {
		remaining = 0
	}
	return strconv.FormatInt(remaining, 10), false
}
