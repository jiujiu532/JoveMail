package httpapi

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type adminFeedbackTicketView struct {
	feedbackTicketView
	UserID        uint   `json:"user_id"`
	UserEmail     string `json:"user_email"`
	Waiting       string `json:"waiting,omitempty"`
	HasAdminReply bool   `json:"has_admin_reply"`
}

type adminFeedbackSummaryDTO struct {
	Total        int64 `gorm:"column:total" json:"total"`
	Open         int64 `gorm:"column:open_count" json:"open"`
	Closed       int64 `gorm:"column:closed_count" json:"closed"`
	WaitingAdmin int64 `gorm:"column:waiting_admin" json:"waiting_admin"`
	WaitingUser  int64 `gorm:"column:waiting_user" json:"waiting_user"`
}

type adminFeedbackTicketListResponse struct {
	Items      []adminFeedbackTicketView `json:"items"`
	Page       int                       `json:"page"`
	PerPage    int                       `json:"per_page"`
	Total      int64                     `json:"total"`
	TotalPages int                       `json:"total_pages"`
	Summary    adminFeedbackSummaryDTO   `json:"summary"`
}

type adminFeedbackTicketsFilter struct {
	Status        string
	Waiting       string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Q             string
	Sort          string
	Direction     string
}

func parseAdminFeedbackTicketsQuery(c *gin.Context) (int, int, adminFeedbackTicketsFilter, error) {
	spec := adminFeedbackTicketsDatasetSpec
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return 0, 0, adminFeedbackTicketsFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), spec)
	if err != nil {
		return 0, 0, adminFeedbackTicketsFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), spec)
	if err != nil {
		return 0, 0, adminFeedbackTicketsFilter{}, err
	}
	waiting, err := parseConsoleEnumFilter("waiting", c.Query("waiting"), spec)
	if err != nil {
		return 0, 0, adminFeedbackTicketsFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), spec)
	if err != nil {
		return 0, 0, adminFeedbackTicketsFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return 0, 0, adminFeedbackTicketsFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), spec)
	if err != nil {
		return 0, 0, adminFeedbackTicketsFilter{}, err
	}
	return page, perPage, adminFeedbackTicketsFilter{
		Status:        status,
		Waiting:       waiting,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Q:             q,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

func buildAdminFeedbackTicketsQuery(tx *gorm.DB, filter adminFeedbackTicketsFilter) *gorm.DB {
	query := tx.Model(&models.FeedbackTicket{}).Joins("LEFT JOIN users ON users.id = feedback_tickets.user_id")
	if filter.Status != "" {
		query = query.Where("feedback_tickets.status = ?", filter.Status)
	}
	switch filter.Waiting {
	case "admin":
		query = query.Where("feedback_tickets.status = ? AND feedback_tickets.last_author_role = ?", models.FeedbackStatusOpen, models.FeedbackAuthorUser)
	case "user":
		query = query.Where("feedback_tickets.status = ? AND feedback_tickets.last_author_role = ?", models.FeedbackStatusOpen, models.FeedbackAuthorAdmin)
	}
	query = applyConsoleTimeRange(query, "feedback_tickets.created_at", filter.CreatedFrom, filter.CreatedBefore)
	// Q7 隐私边界：仅搜索主题、用户邮箱与精确工单 ID，不搜索消息正文。
	if filter.Q != "" {
		like := likeContainsLiteral(strings.ToLower(filter.Q))
		cond := "(LOWER(feedback_tickets.subject) LIKE ?" + likeEscapeClause +
			" OR LOWER(users.email) LIKE ?" + likeEscapeClause
		args := []any{like, like}
		if idVal, okID := parseConsolePositiveInt64(filter.Q); okID {
			cond += " OR feedback_tickets.id = ?"
			args = append(args, idVal)
		}
		cond += ")"
		query = query.Where(cond, args...)
	}
	return query
}

func applyAdminFeedbackTicketsOrder(tx *gorm.DB, sortKey, direction string) *gorm.DB {
	dir := "DESC"
	if direction == "asc" {
		dir = "ASC"
	}
	switch sortKey {
	case "created_at":
		return tx.Order(consoleTimestampOrderExpr(tx, "feedback_tickets.created_at") + " " + dir + ", feedback_tickets.id " + dir)
	case "status":
		return tx.Order("feedback_tickets.status " + dir + ", feedback_tickets.id " + dir)
	case "id":
		return tx.Order("feedback_tickets.id " + dir)
	default:
		return tx.Order("CASE WHEN feedback_tickets.last_message_at IS NULL THEN 1 ELSE 0 END ASC, " + consoleTimestampOrderExpr(tx, "feedback_tickets.last_message_at") + " " + dir + ", feedback_tickets.id " + dir)
	}
}

func (h *Handler) listAdminFeedbackTickets(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	page, perPage, filter, err := parseAdminFeedbackTicketsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var (
		total      int64
		totalPages int
		summary    adminFeedbackSummaryDTO
		items      []adminFeedbackTicketView
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		base := buildAdminFeedbackTicketsQuery(tx, filter)
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COALESCE(SUM(CASE WHEN feedback_tickets.status = ? THEN 1 ELSE 0 END), 0) AS open_count, "+
					"COALESCE(SUM(CASE WHEN feedback_tickets.status = ? THEN 1 ELSE 0 END), 0) AS closed_count, "+
					"COALESCE(SUM(CASE WHEN feedback_tickets.status = ? AND feedback_tickets.last_author_role = ? THEN 1 ELSE 0 END), 0) AS waiting_admin, "+
					"COALESCE(SUM(CASE WHEN feedback_tickets.status = ? AND feedback_tickets.last_author_role = ? THEN 1 ELSE 0 END), 0) AS waiting_user",
				models.FeedbackStatusOpen,
				models.FeedbackStatusClosed,
				models.FeedbackStatusOpen,
				models.FeedbackAuthorUser,
				models.FeedbackStatusOpen,
				models.FeedbackAuthorAdmin,
			).
			Scan(&summary).Error; err != nil {
			return err
		}
		total = summary.Total
		totalPages = pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		if total == 0 {
			items = []adminFeedbackTicketView{}
			return nil
		}

		var tickets []models.FeedbackTicket
		if err := applyAdminFeedbackTicketsOrder(
			base.Session(&gorm.Session{}).Select("feedback_tickets.*").Preload("User"),
			filter.Sort,
			filter.Direction,
		).
			Limit(perPage).
			Offset((page - 1) * perPage).
			Find(&tickets).Error; err != nil {
			return err
		}
		ids := make([]uint, 0, len(tickets))
		for _, ticket := range tickets {
			ids = append(ids, ticket.ID)
		}
		replied, err := feedbackTicketAdminReplySetTx(tx, ids)
		if err != nil {
			return err
		}
		items = make([]adminFeedbackTicketView, 0, len(tickets))
		for _, ticket := range tickets {
			items = append(items, adminFeedbackTicketToView(ticket, nil, replied[ticket.ID]))
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if items == nil {
		items = []adminFeedbackTicketView{}
	}

	ok(c, adminFeedbackTicketListResponse{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
		Summary:    summary,
	})
}

func (h *Handler) getAdminFeedbackTicket(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	ticket, messages, loaded := h.loadFeedbackTicketByID(c, true)
	if !loaded {
		return
	}
	ok(c, adminFeedbackTicketToView(*ticket, messages, feedbackHasAdminReply(messages)))
}

func (h *Handler) replyAdminFeedbackTicket(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	ticket, _, loaded := h.loadFeedbackTicketByID(c, false)
	if !loaded {
		return
	}
	if ticket.Status != models.FeedbackStatusOpen {
		fail(c, http.StatusConflict, "ticket closed")
		return
	}
	body, okBody := h.bindFeedbackReplyBody(c)
	if !okBody {
		return
	}
	message, err := h.appendFeedbackMessage(ticket, admin.ID, models.FeedbackAuthorAdmin, body)
	if err != nil {
		if errors.Is(err, errFeedbackTicketClosed) {
			fail(c, http.StatusConflict, "ticket closed")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ownerID := ticket.UserID
	h.notifyFeedback(&ownerID, models.NotificationTypeFeedbackReply, "管理员回复："+truncateRunes(ticket.Subject, feedbackNoticeTitleRunes))
	h.audit("feedback.reply", actor(c), strconv.FormatUint(uint64(ticket.ID), 10), "")
	created(c, feedbackMessageToView(message))
}

func (h *Handler) closeAdminFeedbackTicket(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	ticket, _, loaded := h.loadFeedbackTicketByID(c, false)
	if !loaded {
		return
	}
	if ticket.Status == models.FeedbackStatusClosed {
		ok(c, adminFeedbackTicketToView(*ticket, nil, true))
		return
	}
	now := time.Now()
	adminID := admin.ID
	closedNow := false
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.FeedbackTicket
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&current, "id = ?", ticket.ID).Error; err != nil {
			return err
		}
		if current.Status == models.FeedbackStatusClosed {
			current.User = ticket.User
			*ticket = current
			return nil
		}
		var adminReplies int64
		if err := tx.Model(&models.FeedbackMessage{}).
			Where("ticket_id = ? AND author_role = ?", current.ID, models.FeedbackAuthorAdmin).
			Count(&adminReplies).Error; err != nil {
			return err
		}
		if adminReplies == 0 {
			return errFeedbackCloseNeedsReply
		}
		updates := map[string]any{
			"status":       models.FeedbackStatusClosed,
			"closed_at":    now,
			"closed_by_id": adminID,
		}
		if err := tx.Model(&current).Updates(updates).Error; err != nil {
			return err
		}
		current.Status = models.FeedbackStatusClosed
		current.ClosedAt = &now
		current.ClosedByID = &adminID
		current.User = ticket.User
		*ticket = current
		closedNow = true
		return nil
	})
	if err != nil {
		if errors.Is(err, errFeedbackCloseNeedsReply) {
			fail(c, http.StatusBadRequest, "reply before closing")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if closedNow {
		ownerID := ticket.UserID
		h.notifyFeedback(&ownerID, models.NotificationTypeFeedbackClosed, "工单已关闭："+truncateRunes(ticket.Subject, feedbackNoticeTitleRunes))
		h.audit("feedback.close", actor(c), strconv.FormatUint(uint64(ticket.ID), 10), "")
	}
	ok(c, adminFeedbackTicketToView(*ticket, nil, true))
}

func feedbackTicketAdminReplySetTx(tx *gorm.DB, ids []uint) (map[uint]bool, error) {
	out := make(map[uint]bool, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	var replied []uint
	err := tx.Model(&models.FeedbackMessage{}).
		Where("ticket_id IN ? AND author_role = ?", ids, models.FeedbackAuthorAdmin).
		Distinct("ticket_id").
		Pluck("ticket_id", &replied).Error
	if err != nil {
		return nil, err
	}
	for _, id := range replied {
		out[id] = true
	}
	return out, nil
}

func feedbackHasAdminReply(messages []models.FeedbackMessage) bool {
	for _, message := range messages {
		if message.AuthorRole == models.FeedbackAuthorAdmin {
			return true
		}
	}
	return false
}

func adminFeedbackTicketToView(ticket models.FeedbackTicket, messages []models.FeedbackMessage, hasAdminReply bool) adminFeedbackTicketView {
	if !hasAdminReply {
		hasAdminReply = feedbackHasAdminReply(messages)
	}
	return adminFeedbackTicketView{
		feedbackTicketView: feedbackTicketToView(ticket, messages),
		UserID:             ticket.UserID,
		UserEmail:          ticket.User.Email,
		Waiting:            feedbackWaiting(ticket),
		HasAdminReply:      hasAdminReply,
	}
}
