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

func (h *Handler) listAdminFeedbackTickets(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 10, 100)
	query := h.DB.Model(&models.FeedbackTicket{}).Joins("LEFT JOIN users ON users.id = feedback_tickets.user_id")
	if status := feedbackStatusFilter(c.Query("status")); status != "" {
		query = query.Where("feedback_tickets.status = ?", status)
	}
	switch waiting := feedbackWaitingFilter(c.Query("waiting")); waiting {
	case "admin":
		query = query.Where("feedback_tickets.status = ? AND feedback_tickets.last_author_role = ?", models.FeedbackStatusOpen, models.FeedbackAuthorUser)
	case "user":
		query = query.Where("feedback_tickets.status = ? AND feedback_tickets.last_author_role = ?", models.FeedbackStatusOpen, models.FeedbackAuthorAdmin)
	}
	if q := strings.TrimSpace(c.Query("q")); q != "" {
		like := likeContainsLiteral(q)
		query = query.Where(
			"(feedback_tickets.subject LIKE ?"+likeEscapeClause+" OR users.email LIKE ?"+likeEscapeClause+")",
			like, like,
		)
	}
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var tickets []models.FeedbackTicket
	if err := query.Session(&gorm.Session{}).
		Select("feedback_tickets.*").
		Preload("User").
		Order("feedback_tickets.last_message_at desc, feedback_tickets.id desc").
		Limit(perPage).
		Offset((page - 1) * perPage).
		Find(&tickets).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ids := make([]uint, 0, len(tickets))
	for _, ticket := range tickets {
		ids = append(ids, ticket.ID)
	}
	replied, err := h.feedbackTicketAdminReplySet(ids)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]adminFeedbackTicketView, 0, len(tickets))
	for _, ticket := range tickets {
		items = append(items, adminFeedbackTicketToView(ticket, nil, replied[ticket.ID]))
	}
	ok(c, paginatedResponse[adminFeedbackTicketView]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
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

func (h *Handler) feedbackTicketAdminReplySet(ids []uint) (map[uint]bool, error) {
	out := make(map[uint]bool, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	var replied []uint
	err := h.DB.Model(&models.FeedbackMessage{}).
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
