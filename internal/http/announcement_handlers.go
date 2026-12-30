package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/events"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (h *Handler) listAnnouncements(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var announcements []models.Announcement
	if err := h.DB.Order("created_at desc").Find(&announcements).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ids := make([]uint, len(announcements))
	for i, a := range announcements {
		ids[i] = a.ID
	}
	readMap := map[uint]bool{}
	if len(ids) > 0 {
		var reads []models.AnnouncementRead
		h.DB.Where("user_id = ? AND announcement_id IN ?", user.ID, ids).Find(&reads)
		for _, r := range reads {
			readMap[r.AnnouncementID] = true
		}
	}
	type result struct {
		models.Announcement
		Read bool `json:"read"`
	}
	out := make([]result, len(announcements))
	for i, a := range announcements {
		out[i] = result{Announcement: a, Read: readMap[a.ID]}
	}
	ok(c, out)
}

func (h *Handler) unreadAnnouncementCount(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var totalActive int64
	if err := h.DB.Model(&models.Announcement{}).Count(&totalActive).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var readCount int64
	if err := h.DB.Model(&models.AnnouncementRead{}).
		Where("user_id = ? AND announcement_id IN (SELECT id FROM announcements WHERE deleted_at IS NULL)", user.ID).
		Count(&readCount).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	unread := totalActive - readCount
	if unread < 0 {
		unread = 0
	}
	ok(c, gin.H{"unread": unread})
}

func (h *Handler) markAnnouncementRead(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var announcement models.Announcement
	if err := h.DB.First(&announcement, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "announcement not found")
		return
	}
	read := models.AnnouncementRead{
		UserID:         user.ID,
		AnnouncementID: id,
		ReadAt:         time.Now(),
	}
	if err := h.DB.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}, {Name: "announcement_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"read_at"}),
	}).Create(&read).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"read": true})
}

type adminAnnouncementItem struct {
	ID          uint      `gorm:"column:id" json:"id"`
	Title       string    `gorm:"column:title" json:"title"`
	Content     string    `gorm:"column:content" json:"content"`
	AdminID     uint      `gorm:"column:admin_id" json:"admin_id"`
	CreatedAt   time.Time `gorm:"column:created_at" json:"created_at"`
	UpdatedAt   time.Time `gorm:"column:updated_at" json:"updated_at"`
	ReaderCount int64     `gorm:"column:reader_count" json:"reader_count"`
}

type adminAnnouncementSummaryDTO struct {
	Total       int64 `json:"total"`
	ReadRecords int64 `json:"read_records"`
}

type adminAnnouncementListResponse struct {
	Items      []adminAnnouncementItem     `json:"items"`
	Page       int                         `json:"page"`
	PerPage    int                         `json:"per_page"`
	Total      int64                       `json:"total"`
	TotalPages int                         `json:"total_pages"`
	Summary    adminAnnouncementSummaryDTO `json:"summary"`
}

type adminAnnouncementsFilter struct {
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Q             string
	Sort          string
	Direction     string
}

func parseAdminAnnouncementsQuery(c *gin.Context) (int, int, adminAnnouncementsFilter, error) {
	spec := adminAnnouncementsDatasetSpec
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return 0, 0, adminAnnouncementsFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), spec)
	if err != nil {
		return 0, 0, adminAnnouncementsFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), spec)
	if err != nil {
		return 0, 0, adminAnnouncementsFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return 0, 0, adminAnnouncementsFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), spec)
	if err != nil {
		return 0, 0, adminAnnouncementsFilter{}, err
	}
	return page, perPage, adminAnnouncementsFilter{
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Q:             q,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

func buildAdminAnnouncementsQuery(tx *gorm.DB, filter adminAnnouncementsFilter) *gorm.DB {
	query := tx.Model(&models.Announcement{})
	query = applyConsoleTimeRange(query, "announcements.created_at", filter.CreatedFrom, filter.CreatedBefore)
	// Q7 隐私边界：仅搜索标题与精确公告 ID，不搜索正文内容。
	if filter.Q != "" {
		like := likeContainsLiteral(strings.ToLower(filter.Q))
		cond := "(LOWER(announcements.title) LIKE ?" + likeEscapeClause
		args := []any{like}
		if idVal, okID := parseConsolePositiveInt64(filter.Q); okID {
			cond += " OR announcements.id = ?"
			args = append(args, idVal)
		}
		cond += ")"
		query = query.Where(cond, args...)
	}
	return query
}

func applyAdminAnnouncementsOrder(tx *gorm.DB, sortKey, direction string) *gorm.DB {
	dir := "DESC"
	if direction == "asc" {
		dir = "ASC"
	}
	switch sortKey {
	case "reader_count":
		return tx.Order("(SELECT COUNT(*) FROM announcement_reads WHERE announcement_reads.announcement_id = announcements.id) " + dir + ", announcements.id " + dir)
	case "title":
		return tx.Order("LOWER(announcements.title) " + dir + ", announcements.id " + dir)
	case "id":
		return tx.Order("announcements.id " + dir)
	default:
		return tx.Order(consoleTimestampOrderExpr(tx, "announcements.created_at") + " " + dir + ", announcements.id " + dir)
	}
}

func (h *Handler) adminListAnnouncements(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	page, perPage, filter, err := parseAdminAnnouncementsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var (
		total      int64
		totalPages int
		summary    adminAnnouncementSummaryDTO
		items      []adminAnnouncementItem
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		base := buildAdminAnnouncementsQuery(tx, filter)
		if err := base.Session(&gorm.Session{}).Count(&summary.Total).Error; err != nil {
			return err
		}
		total = summary.Total
		totalPages = pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		if total == 0 {
			items = []adminAnnouncementItem{}
			return nil
		}
		if err := tx.Model(&models.AnnouncementRead{}).
			Where("announcement_id IN (?)", base.Session(&gorm.Session{}).Select("announcements.id")).
			Count(&summary.ReadRecords).Error; err != nil {
			return err
		}
		return applyAdminAnnouncementsOrder(
			base.Session(&gorm.Session{}).Select(
				"announcements.id, announcements.title, announcements.content, announcements.admin_id, "+
					"announcements.created_at, announcements.updated_at, "+
					"(SELECT COUNT(*) FROM announcement_reads WHERE announcement_reads.announcement_id = announcements.id) AS reader_count",
			),
			filter.Sort,
			filter.Direction,
		).
			Limit(perPage).
			Offset((page - 1) * perPage).
			Find(&items).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if items == nil {
		items = []adminAnnouncementItem{}
	}

	ok(c, adminAnnouncementListResponse{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
		Summary:    summary,
	})
}

func (h *Handler) adminCreateAnnouncement(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input struct {
		Title   string `json:"title"`
		Content string `json:"content"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.Title == "" {
		fail(c, http.StatusBadRequest, "title is required")
		return
	}
	if input.Content == "" {
		fail(c, http.StatusBadRequest, "content is required")
		return
	}
	var adminUser *models.User
	if u := currentUser(c); u != nil {
		adminUser = u
	} else {
		var u models.User
		if err := h.DB.Where("role = ? AND enabled = ?", models.UserRoleAdmin, true).Order("id asc").First(&u).Error; err != nil {
			fail(c, http.StatusInternalServerError, "no admin user found")
			return
		}
		adminUser = &u
	}
	announcement := models.Announcement{
		Title:   input.Title,
		Content: input.Content,
		AdminID: adminUser.ID,
	}
	if err := h.DB.Create(&announcement).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	if h.Hub != nil {
		type announcePayload struct {
			AnnouncementID uint   `json:"announcement_id"`
			Title          string `json:"title"`
			ContentPreview string `json:"content_preview"`
		}
		preview := announcement.Content
		if len(preview) > 200 {
			preview = preview[:200]
		}
		payload := announcePayload{
			AnnouncementID: announcement.ID,
			Title:          announcement.Title,
			ContentPreview: preview,
		}
		msg, _ := json.Marshal(payload)
		h.Hub.PublishNotification([]string{"global"}, events.NotificationEvent{
			Type:      "ANNOUNCEMENT",
			Message:   string(msg),
			CreatedAt: announcement.CreatedAt.Format(time.RFC3339),
		})
	}

	h.audit("announcement.create", actor(c), strconv.FormatUint(uint64(announcement.ID), 10), "")
	created(c, announcement)
}

func (h *Handler) adminDeleteAnnouncement(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var announcement models.Announcement
	if err := h.DB.First(&announcement, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "announcement not found")
		return
	}
	if err := h.DB.Delete(&announcement).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("announcement.delete", actor(c), strconv.FormatUint(uint64(id), 10), "")
	ok(c, gin.H{"deleted": true})
}

func (h *Handler) announcementStream(c *gin.Context) {
	_, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	if !h.requireSameOriginSessionRead(c) {
		return
	}
	if h.Hub == nil {
		fail(c, http.StatusInternalServerError, "announcement stream unavailable")
		return
	}
	ch, cancel := h.Hub.SubscribeNotifications([]string{notificationGlobalKey})
	defer cancel()

	c.Writer.Header().Set("Content-Type", "text/event-stream")
	c.Writer.Header().Set("Cache-Control", "no-cache")
	c.Writer.Header().Set("Connection", "keep-alive")
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		fail(c, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	_, _ = fmt.Fprint(c.Writer, ": connected\n\n")
	flusher.Flush()
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case event := <-ch:
			// Only forward announcements, not other notification types
			if event.Type == "ANNOUNCEMENT" {
				c.SSEvent("announcement", event)
				flusher.Flush()
			}
		case <-ticker.C:
			_, _ = c.Writer.Write([]byte(": heartbeat\n\n"))
			flusher.Flush()
		}
	}
}
