package domainpool

import (
	"errors"
	"math"
	"strings"
	"time"

	"golang.org/x/net/idna"
	"golang.org/x/net/publicsuffix"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"
)

var (
	ErrAlreadyInPool = errors.New("domain is already in the site pool")
	ErrDonateBlocked = errors.New("donate blocked")
	ErrDomainUnready = errors.New("both root and wildcard MX must be verified")
	ErrDomainName    = errors.New("only a registrable two-label domain can be donated")
	ErrDomainGone    = errors.New("domain not found")
	ErrNotInPool     = errors.New("domain is not in the site pool")
	ErrOfferChanged  = errors.New("donation terms changed")
)

const day = 24 * time.Hour

// 不使用会剥离通配前缀的登记入口规范化函数，不能将子域改写为主域。
func DonationName(name string) (string, error) {
	ascii, err := idna.Lookup.ToASCII(strings.TrimSuffix(strings.TrimSpace(name), "."))
	if err != nil || strings.Count(ascii, ".") != 1 {
		return "", ErrDomainName
	}
	left, right, _ := strings.Cut(ascii, ".")
	suffix, icann := publicsuffix.PublicSuffix(ascii)
	if !icann || suffix != right || left == "" || len(left) > 63 || len(right) > 63 {
		return "", ErrDomainName
	}
	return ascii, nil
}

func lockDomain(tx *gorm.DB, id uint) (models.Domain, error) {
	var d models.Domain
	err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", id).First(&d).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return d, ErrDomainGone
	}
	return d, err
}

// 所有写操作依次锁域名（如有）、账号、入池记录。跨域同时变化也只结算一份账号时间。
func lockAccount(tx *gorm.DB, userID uint) (models.DonateAccount, error) {
	a := models.DonateAccount{UserID: userID}
	if err := tx.Session(&gorm.Session{NewDB: true}).Clauses(clause.OnConflict{DoNothing: true}).Create(&a).Error; err != nil {
		return a, err
	}
	q := tx.Session(&gorm.Session{NewDB: true})
	if sitecal.IsPostgres(q) {
		q = q.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	err := q.First(&a, "user_id = ?", userID).Error
	return a, err
}

func elapsed(a models.DonateAccount, now time.Time) int64 {
	n := a.NaturalNanos
	if a.GrowingSince != nil && now.After(*a.GrowingSince) {
		n += int64(now.Sub(*a.GrowingSince))
	}
	return n
}

func growth(a models.DonateAccount, now time.Time) int64 {
	return elapsed(a, now)/int64(day) + a.BonusDays
}

// 供给改变前的区间由原起点结算，新的最早满期时刻决定何时继续累计。无需每日遍历账号。
func refreshSupply(tx *gorm.DB, a models.DonateAccount, now time.Time) error {
	var next models.DonateDomainLedger
	res := tx.Select("eligible_from").Where("user_id = ? AND status = ? AND paused_at IS NULL", a.UserID, models.DonateLedgerActive).Order("eligible_from").Limit(1).Find(&next)
	if res.Error != nil {
		return res.Error
	}
	n := elapsed(a, now)
	if n < a.NaturalNanos {
		return ErrIllegalPrize
	}
	var since *time.Time
	if res.RowsAffected > 0 {
		start := next.EligibleFrom
		if start.Before(now) {
			start = now
		}
		since = &start
	}
	return tx.Model(&a).Updates(map[string]any{"natural_nanos": n, "growing_since": since}).Error
}

type Summary struct {
	Stage          string `json:"stage"`
	FactorBPS      int64  `json:"factor_bps"`
	GrowthDays     int64  `json:"growth_days"`
	BonusDays      int64  `json:"bonus_days"`
	DrawsAvailable int64  `json:"draws_available"`
	Growing        bool   `json:"growing"`
}

func accountSummary(a models.DonateAccount, m MachineConfig, now time.Time) Summary {
	days := growth(a, now)
	level := m.LevelAt(days)
	return Summary{Stage: level.Name, FactorBPS: level.FactorBPS, GrowthDays: days, BonusDays: a.BonusDays, DrawsAvailable: a.DrawsAvailable, Growing: a.GrowingSince != nil && !a.GrowingSince.After(now)}
}

func ReadSummary(db *gorm.DB, userID uint, m MachineConfig, now time.Time) (Summary, error) {
	var a models.DonateAccount
	err := db.Where("user_id = ?", userID).Limit(1).Find(&a).Error
	return accountSummary(a, m, now), err
}

func ActiveViolations(db *gorm.DB, userID uint, now time.Time) *gorm.DB {
	return db.Model(&models.DonateViolation{}).Where("user_id = ? AND released_at IS NULL AND expires_at > ?", userID, now)
}

func ReleaseViolations(tx *gorm.DB, userID, actorID uint, now time.Time) error {
	if _, err := lockAccount(tx, userID); err != nil {
		return err
	}
	return ActiveViolations(tx, userID, now).Updates(map[string]any{"released_at": now, "released_by": actorID}).Error
}

type Offer struct {
	RewardEligible bool   `json:"reward_eligible"`
	Stage          string `json:"stage"`
	FactorBPS      int64  `json:"factor_bps"`
	Cents          int64  `json:"reward_cents"`
	APICalls       int64  `json:"reward_api_calls"`
	Draws          int64  `json:"reward_draws"`
	MinStayDays    int    `json:"min_stay_days"`
	CommitmentDays int    `json:"commitment_days"`
	RepairDays     int    `json:"repair_days"`
	ViolationDays  int    `json:"violation_days"`
	ExitLimit      int    `json:"exit_limit"`
}

// 预览只给出本人本次适用条件，不返回曾经领取的账号或时间。
func Preview(tx *gorm.DB, d models.Domain, userID uint, now time.Time) (Offer, error) {
	var offer Offer
	if d.OwnerID == nil || *d.OwnerID != userID {
		return offer, ErrDomainGone
	}
	if d.PoolMembership != models.PoolMembershipNone {
		return offer, ErrAlreadyInPool
	}
	name, err := DonationName(d.Domain)
	if err != nil {
		return offer, err
	}
	if !d.Active || !d.MXVerified || !d.WildcardEnabled {
		return offer, ErrDomainUnready
	}
	s, err := LoadSettings(tx)
	if err != nil {
		return offer, err
	}
	var strikes int64
	if err := ActiveViolations(tx, userID, now).Count(&strikes).Error; err != nil {
		return offer, err
	}
	if strikes >= int64(s.ExitLimit) {
		return offer, ErrDonateBlocked
	}
	m, err := ParseMachine(s.MachineJSON)
	if err != nil || len(m.Prizes) == 0 {
		return offer, ErrUnconfigured
	}
	if err := ValidateSettings(s, tx); err != nil {
		return offer, err
	}
	summary, err := ReadSummary(tx, userID, m, now)
	if err != nil {
		return offer, err
	}
	var taken int64
	if err := tx.Model(&models.DonateDomainLedger{}).Where("domain = ? AND reward_eligible = ? AND qualified_at IS NOT NULL", name, true).Count(&taken).Error; err != nil {
		return offer, err
	}
	offer = Offer{RewardEligible: taken == 0, Stage: summary.Stage, FactorBPS: summary.FactorBPS, MinStayDays: s.MinStayDays, RepairDays: s.RepairDays, ViolationDays: s.ViolationDays, ExitLimit: s.ExitLimit}
	if offer.RewardEligible {
		offer.CommitmentDays = s.CommitmentDays
		offer.Cents, offer.APICalls, offer.Draws, err = m.award(m.LevelAt(summary.GrowthDays))
	}
	return offer, err
}

func DonateDomain(tx *gorm.DB, user models.User, domain models.Domain) (models.DonateDomainLedger, error) {
	return DonateAt(tx, user.ID, domain.ID, nil, time.Time{})
}

func DonateAt(tx *gorm.DB, userID, domainID uint, expected *Offer, now time.Time) (models.DonateDomainLedger, error) {
	var ledger models.DonateDomainLedger
	d, err := lockDomain(tx, domainID)
	if err != nil {
		return ledger, err
	}
	if d.OwnerID == nil || *d.OwnerID != userID {
		return ledger, ErrDomainGone
	}
	a, err := lockAccount(tx, userID)
	if err != nil {
		return ledger, err
	}
	if now.IsZero() {
		now = tx.NowFunc()
	}
	offer, err := Preview(tx, d, userID, now)
	if err != nil {
		return ledger, err
	}
	if expected != nil && *expected != offer {
		return ledger, ErrOfferChanged
	}
	name, err := DonationName(d.Domain)
	if err != nil {
		return ledger, err
	}
	ledger = models.DonateDomainLedger{UserID: userID, Domain: name, DomainID: &d.ID, Status: models.DonateLedgerActive, CreatedAt: now,
		Stage: offer.Stage, FactorBPS: offer.FactorBPS, RewardEligible: offer.RewardEligible, RewardCents: offer.Cents, RewardAPICalls: offer.APICalls, RewardDraws: offer.Draws,
		MinStayDays: offer.MinStayDays, CommitmentDays: offer.CommitmentDays, RepairDays: offer.RepairDays, ViolationDays: offer.ViolationDays, EligibleFrom: now.Add(time.Duration(offer.MinStayDays) * day)}
	if offer.RewardEligible {
		deadline := now.Add(time.Duration(offer.CommitmentDays) * day)
		ledger.CommitUntil = &deadline
	}
	res := tx.Model(&d).Where("owner_id = ? AND pool_membership = ?", userID, models.PoolMembershipNone).Updates(map[string]any{
		"pool_membership": models.PoolMembershipIn, "pool_origin": models.PoolOriginUser, "donated_at": now, "pool_entered_by": userID, "mode": models.DomainModePublic, "wildcard_requested": true,
		"health_failure_count": 0, "health_recovery_count": 0, "last_health_status": "healthy", "mx_auto_retry_enabled": false, "pending_delete_at": nil,
	})
	if res.Error != nil {
		return ledger, res.Error
	}
	if res.RowsAffected != 1 {
		return ledger, ErrAlreadyInPool
	}
	if err := tx.Create(&ledger).Error; err != nil {
		return ledger, err
	}
	return ledger, refreshSupply(tx, a, now)
}

// 达标和实际入账分开。先按有效时长锁定资格，不能因为作业延迟而撤销。
func qualify(l *models.DonateDomainLedger, now time.Time) {
	if l.Status == models.DonateLedgerActive && l.PausedAt == nil && l.QualifiedAt == nil && !now.Before(l.EligibleFrom) {
		t := l.EligibleFrom
		l.QualifiedAt = &t
	}
}

func addDraws(tx *gorm.DB, userID uint, count int64) error {
	if count == 0 {
		return nil
	}
	res := tx.Model(&models.DonateAccount{}).Where("user_id = ? AND draws_available <= ?", userID, math.MaxInt64-count).UpdateColumn("draws_available", gorm.Expr("draws_available + ?", count))
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected != 1 {
		return ErrIllegalPrize
	}
	return nil
}
