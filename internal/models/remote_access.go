package models

import (
	"encoding/json"
	"strings"
	"time"

	"gorm.io/gorm"
)

// RemoteAccessContext is the internal authorization view for a remote connection.
// Self-bound access is owner-only. Pool access requires an active assignment
// for the actor; Role=admin never bypasses this check.
type RemoteAccessContext struct {
	ActorID      uint
	Connection   *RemoteConnection
	AccessMode   string
	Assignment   *RemotePoolAssignment
	AssignmentID *uint
	Generation   uint
}

func NormalizeRemoteAccessMode(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case RemoteAccessModePool:
		return RemoteAccessModePool
	default:
		return RemoteAccessModeSelfBound
	}
}

func (c RemoteConnection) NormalizedAccessMode() string {
	return NormalizeRemoteAccessMode(c.AccessMode)
}

func (c RemoteConnection) IsPoolAccess() bool {
	return c.NormalizedAccessMode() == RemoteAccessModePool
}

func (c RemoteConnection) IsSelfBoundAccess() bool {
	return !c.IsPoolAccess()
}

func (ctx RemoteAccessContext) CanRead() bool {
	if ctx.Connection == nil || ctx.ActorID == 0 {
		return false
	}
	if ctx.Connection.IsSelfBoundAccess() {
		return ctx.Connection.OwnerID == ctx.ActorID
	}
	a := ctx.Assignment
	return a != nil && ctx.AssignmentID != nil && a.ID == *ctx.AssignmentID && a.UserID == ctx.ActorID && a.Generation == ctx.Generation && a.Matches(*ctx.Connection) && a.IsActive()
}

// CanManage is self-bound owner only. Pool assignees can read mail but never
// delete the connection, rotate credentials, export secrets, or share it.
func (ctx RemoteAccessContext) CanManage() bool {
	return ctx.CanRead() && ctx.Connection.IsSelfBoundAccess() && ctx.Connection.OwnerID == ctx.ActorID
}

func (ctx RemoteAccessContext) LiveClaimGeneration() uint {
	if ctx.Connection != nil && ctx.Connection.IsPoolAccess() {
		return ctx.Generation
	}
	return 0
}

func (ctx RemoteAccessContext) MessageVisible(message Message) bool {
	if !ctx.CanRead() || message.RemoteConnectionID == nil || *message.RemoteConnectionID != ctx.Connection.ID {
		return false
	}
	if !ctx.Connection.IsPoolAccess() {
		return message.RemoteAssignmentID == nil && message.AccessGeneration == 0
	}
	if message.AccessGeneration != ctx.Generation {
		return false
	}
	if ctx.AssignmentID == nil || message.RemoteAssignmentID == nil {
		return false
	}
	if *message.RemoteAssignmentID != *ctx.AssignmentID {
		return false
	}
	var headers map[string][]string
	if json.Unmarshal([]byte(message.HeadersJSON), &headers) != nil || len(headers[RemoteReceiptHeader]) != 1 {
		return false
	}
	at, err := time.Parse(RemoteReceiptFormat, headers[RemoteReceiptHeader][0])
	return err == nil && at.UTC().Format(RemoteReceiptFormat) == headers[RemoteReceiptHeader][0] && ctx.Assignment.ContainsReceipt(at)
}

// ScopeAccessibleRemoteMessages limits imported remote mail to the actor's
// current grant. Pool rows from a previous assignment/generation are excluded.
func ScopeAccessibleRemoteMessages(db *gorm.DB, ctx *RemoteAccessContext) *gorm.DB {
	query := db.Model(&Message{})
	if ctx == nil || !ctx.CanRead() {
		return query.Where("1 = 0")
	}
	query = query.Where("remote_connection_id = ?", ctx.Connection.ID)
	if !ctx.Connection.IsPoolAccess() {
		return query.Where("remote_assignment_id IS NULL AND access_generation = 0")
	}
	grant := ScopeActivePoolAssignments(db.Session(&gorm.Session{NewDB: true}), time.Now()).
		Select("remote_connection_id").Where("id = ? AND user_id = ? AND generation = ?", *ctx.AssignmentID, ctx.ActorID, ctx.Generation)
	query = query.Where("remote_assignment_id = ? AND access_generation = ?", *ctx.AssignmentID, ctx.Generation).
		Where("remote_connection_id IN (?)", grant)
	return scopePoolReceipt(query, ctx.Assignment)
}

// 先验证唯一的 UTC 收件证据，再做定长字符串比较，避免数据库时间精度损失。
// 列表、计数、领取与批量更新均在分页前应用相同判断。
func scopePoolReceipt(q *gorm.DB, a *RemotePoolAssignment) *gorm.DB {
	start, end := a.AssignedAt.UTC().Format(RemoteReceiptFormat), a.ExpiresAt.UTC().Format(RemoteReceiptFormat)
	if q.Dialector.Name() == "sqlite" {
		// json_each 只展开指定数组。标量没有下标，多项数组不能作为单封信的时间证据。
		return q.Where(`EXISTS (
			SELECT 1 FROM json_each(CASE WHEN json_valid(headers_json) THEN headers_json END, '$."x-jovemail-received-at"') AS receipt
			WHERE receipt.key = 0 AND receipt.type = 'text'
			AND json_array_length(CASE WHEN json_valid(headers_json) THEN headers_json END, '$."x-jovemail-received-at"') = 1
			AND receipt.value >= ? AND receipt.value < ?
			AND receipt.value = strftime('%Y-%m-%dT%H:%M:%S', substr(receipt.value,1,19), '+0 seconds')
				|| printf('.%09dZ', CAST(substr(receipt.value,21,9) AS INTEGER))
		)`, start, end)
	}
	// PostgreSQL 16 先验证输入，损坏的旧副本不能阻断其他正常邮件的查询。
	return q.Where(`EXISTS (
		SELECT 1 FROM (SELECT CASE WHEN pg_input_is_valid(headers_json, 'jsonb')
			THEN headers_json::jsonb -> 'x-jovemail-received-at' END AS dates) AS receipt
		WHERE dates = jsonb_build_array(dates ->> 0)
		AND (dates ->> 0) COLLATE "C" >= ? AND (dates ->> 0) COLLATE "C" < ?
		AND (dates ->> 0) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{9}Z$'
		AND pg_input_is_valid(dates ->> 0, 'timestamptz')
	)`, start, end)
}

// ScopeAllAccessibleRemoteConnections lists every family the actor may use.
func ScopeAllAccessibleRemoteConnections(db *gorm.DB, actorID uint) *gorm.DB {
	if db == nil || actorID == 0 {
		return db.Model(&RemoteConnection{}).Where("1 = 0")
	}
	return accessibleRemoteConnectionsQuery(db, actorID)
}

func applyAccessibleRemoteConnectionScope(query *gorm.DB, actorID uint) *gorm.DB {
	if actorID == 0 {
		return query.Where("1 = 0")
	}
	grants := ScopeActivePoolAssignments(query.Session(&gorm.Session{NewDB: true}), time.Now()).
		Select("1").Where("remote_pool_assignments.remote_connection_id = remote_connections.id AND remote_pool_assignments.user_id = ?", actorID).
		Where("remote_pool_assignments.generation = remote_connections.access_generation AND remote_pool_assignments.pool_id = remote_connections.pool_id")
	return query.Where(`((access_mode = ? OR access_mode = '' OR access_mode IS NULL) AND owner_id = ?)
 OR (access_mode = ? AND inventory_status IN ? AND access_generation > 0 AND EXISTS (?))`,
		RemoteAccessModeSelfBound, actorID, RemoteAccessModePool, []string{RemotePoolInventoryAssigned, RemotePoolInventoryReading}, grants)
}

func accessibleRemoteConnectionsQuery(db *gorm.DB, actorID uint) *gorm.DB {
	return applyAccessibleRemoteConnectionScope(
		db.Model(&RemoteConnection{}).Where("provider_kind IN ?", AllRemoteProviderKinds()),
		actorID,
	)
}

// ScopeAccessibleRemoteConnections lists the actor's self-bound connections plus
// currently assigned pool connections. Inventory without an active assignment
// is never included.
func ScopeAccessibleRemoteConnections(db *gorm.DB, actorID uint, family string) *gorm.DB {
	query := db.Model(&RemoteConnection{})
	kinds := ProviderKindsForFamily(family)
	if len(kinds) == 0 {
		return query.Where("1 = 0")
	}
	return applyAccessibleRemoteConnectionScope(query.Where("provider_kind IN ?", kinds), actorID)
}

// LookupAccessibleRemoteConnection loads a connection the actor may use.
// Wrong family, wrong user, revoked assignment, and missing rows all return
// gorm.ErrRecordNotFound so callers can map them to the same 404.
func LookupAccessibleRemoteConnection(db *gorm.DB, actorID, connectionID uint, family string) (*RemoteAccessContext, error) {
	if db == nil || actorID == 0 || connectionID == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	kinds := ProviderKindsForFamily(family)
	if len(kinds) == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	var conn RemoteConnection
	if err := db.Model(&RemoteConnection{}).
		Where("id = ? AND provider_kind IN ?", connectionID, kinds).
		First(&conn).Error; err != nil {
		return nil, err
	}
	return AccessContextForConnection(db, actorID, &conn)
}

// LookupManagedRemoteConnection is LookupAccessibleRemoteConnection plus the
// self-bound owner check. Pool inventory never returns through this helper.
func LookupManagedRemoteConnection(db *gorm.DB, actorID, connectionID uint, family string) (*RemoteAccessContext, error) {
	ctx, err := LookupAccessibleRemoteConnection(db, actorID, connectionID, family)
	if err != nil {
		return nil, err
	}
	if !ctx.CanManage() {
		return nil, gorm.ErrRecordNotFound
	}
	return ctx, nil
}

func AccessContextForConnection(db *gorm.DB, actorID uint, conn *RemoteConnection) (*RemoteAccessContext, error) {
	if db == nil || conn == nil || actorID == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	ctx := &RemoteAccessContext{
		ActorID:    actorID,
		Connection: conn,
		AccessMode: conn.NormalizedAccessMode(),
	}
	if conn.IsSelfBoundAccess() {
		if conn.OwnerID != actorID {
			return nil, gorm.ErrRecordNotFound
		}
		return ctx, nil
	}
	assignment, err := LoadActivePoolAssignment(db, conn.ID)
	if err != nil {
		return nil, err
	}
	if assignment.UserID != actorID || !assignment.Matches(*conn) {
		return nil, gorm.ErrRecordNotFound
	}
	assignmentID := assignment.ID
	ctx.Assignment = assignment
	ctx.AssignmentID = &assignmentID
	ctx.Generation = assignment.Generation
	return ctx, nil
}

func LoadActivePoolAssignment(db *gorm.DB, connectionID uint) (*RemotePoolAssignment, error) {
	if db == nil || connectionID == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	var assignment RemotePoolAssignment
	if err := db.Where("remote_connection_id = ? AND status = ?", connectionID, RemoteAssignmentStatusActive).
		Order("id asc").
		First(&assignment).Error; err != nil {
		return nil, err
	}
	if !assignment.IsActive() {
		return nil, gorm.ErrRecordNotFound
	}
	return &assignment, nil
}

// ResolveAccessibleRemoteConnectionDetailed resolves a primary/alias address to a
// connection the actor may use (self-bound owner or active pool assignee).
func ResolveAccessibleRemoteConnectionDetailed(db *gorm.DB, actorID uint, email string) (*RemoteResolveResult, *RemoteAccessContext, error) {
	if db == nil {
		return nil, nil, gorm.ErrRecordNotFound
	}
	requested, err := NormalizeRemoteAlias(email)
	if err != nil {
		return nil, nil, err
	}
	candidates := RemoteAliasCandidates(requested)
	if len(candidates) == 0 {
		return nil, nil, gorm.ErrRecordNotFound
	}

	for _, candidate := range candidates {
		var byPrimary RemoteConnection
		if err := accessibleRemoteConnectionsQuery(db, actorID).
			Where("LOWER(address) = ?", candidate).
			Order("id asc").
			First(&byPrimary).Error; err == nil {
			ctx, err := AccessContextForConnection(db, actorID, &byPrimary)
			if err != nil {
				return nil, nil, err
			}
			via := "primary"
			fallback := candidate != requested
			if fallback {
				via = "plus_fallback"
			}
			return &RemoteResolveResult{
				Connection:     &byPrimary,
				RequestedEmail: requested,
				ResolvedEmail:  strings.ToLower(byPrimary.Address),
				FallbackUsed:   fallback,
				MatchedVia:     via,
			}, ctx, nil
		} else if err != gorm.ErrRecordNotFound {
			return nil, nil, err
		}
	}

	for _, candidate := range candidates {
		var aliases []RemoteAlias
		if err := db.Where("normalized_address = ?", candidate).Order("id asc").Find(&aliases).Error; err != nil {
			return nil, nil, err
		}
		for _, alias := range aliases {
			var conn RemoteConnection
			if err := accessibleRemoteConnectionsQuery(db, actorID).
				Where("id = ?", alias.RemoteConnectionID).
				First(&conn).Error; err != nil {
				if err == gorm.ErrRecordNotFound {
					continue
				}
				return nil, nil, err
			}
			ctx, err := AccessContextForConnection(db, actorID, &conn)
			if err != nil {
				if err == gorm.ErrRecordNotFound {
					continue
				}
				return nil, nil, err
			}
			return &RemoteResolveResult{
				Connection:     ctx.Connection,
				RequestedEmail: requested,
				ResolvedEmail:  alias.NormalizedAddress,
				FallbackUsed:   candidate != requested || alias.NormalizedAddress != requested,
				MatchedVia:     "stored_alias",
			}, ctx, nil
		}
	}
	return nil, nil, gorm.ErrRecordNotFound
}
