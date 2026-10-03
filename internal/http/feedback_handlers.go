package httpapi

import (
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	feedbackMaxOpenTickets   = 5
	feedbackSubjectMaxRunes  = 200
	feedbackBodyMaxRunes     = 5000
	feedbackNoticeTitleRunes = 80
)

type feedbackTicketInput struct {
	Subject string `json:"subject"`
	Body    string `json:"body"`
}

type feedbackReplyInput struct {
	Body string `json:"body"`
}

type feedbackMessageView struct {
	ID         uint      `json:"id"`
	AuthorID   uint      `json:"author_id"`
	AuthorRole string    `json:"author_role"`
	Body       string    `json:"body"`
	CreatedAt  time.Time `json:"created_at"`
}

type feedbackTicketView struct {
	ID             uint                  `json:"id"`
	Subject        string                `json:"subject"`
	Status         string                `json:"status"`
	LastMessageAt  *time.Time            `json:"last_message_at,omitempty"`
	LastAuthorRole string                `json:"last_author_role"`
	ClosedAt       *time.Time            `json:"closed_at,omitempty"`
	CreatedAt      time.Time             `json:"created_at"`
	Messages       []feedbackMessageView `json:"messages,omitempty"`
}

func (h *Handler) listFeedbackTickets(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 10, 100)
	query := h.DB.Model(&models.FeedbackTicket{}).Where("user_id = ?", user.ID)
	if status := feedbackStatusFilter(c.Query("status")); status != "" {
		query = query.Where("status = ?", status)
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
		Order("last_message_at desc, id desc").
		Limit(perPage).
		Offset((page - 1) * perPage).
		Find(&tickets).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]feedbackTicketView, 0, len(tickets))
	for _, ticket := range tickets {
		items = append(items, feedbackTicketToView(ticket, nil))
	}
	ok(c, paginatedResponse[feedbackTicketView]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) createFeedbackTicket(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input feedbackTicketInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	subject, okSubject := validateFeedbackSubject(input.Subject)
	if !okSubject {
		fail(c, http.StatusBadRequest, feedbackSubjectError(input.Subject))
		return
	}
	body, okBody := validateFeedbackBody(input.Body)
	if !okBody {
		fail(c, http.StatusBadRequest, feedbackBodyError(input.Body))
		return
	}

	now := time.Now()
	ticket := models.FeedbackTicket{
		UserID:         user.ID,
		Subject:        subject,
		Status:         models.FeedbackStatusOpen,
		LastMessageAt:  &now,
		LastAuthorRole: models.FeedbackAuthorUser,
	}
	var message models.FeedbackMessage
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var owner models.User
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&owner, "id = ?", user.ID).Error; err != nil {
			return err
		}
		var openCount int64
		if err := tx.Model(&models.FeedbackTicket{}).
			Where("user_id = ? AND status = ?", user.ID, models.FeedbackStatusOpen).
			Count(&openCount).Error; err != nil {
			return err
		}
		if openCount >= feedbackMaxOpenTickets {
			return errTooManyOpenFeedbackTickets
		}
		if err := tx.Create(&ticket).Error; err != nil {
			return err
		}
		message = models.FeedbackMessage{
			TicketID:   ticket.ID,
			AuthorID:   user.ID,
			AuthorRole: models.FeedbackAuthorUser,
			Body:       body,
			CreatedAt:  now,
		}
		return tx.Create(&message).Error
	})
	if err != nil {
		if errors.Is(err, errTooManyOpenFeedbackTickets) {
			fail(c, http.StatusBadRequest, "too many open tickets")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	h.notifyFeedback(nil, models.NotificationTypeFeedbackNew, "新反馈："+truncateRunes(subject, feedbackNoticeTitleRunes))
	h.audit("feedback.create", actor(c), strconv.FormatUint(uint64(ticket.ID), 10), "")
	created(c, feedbackTicketToView(ticket, []models.FeedbackMessage{message}))
}

func (h *Handler) getFeedbackTicket(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	ticket, messages, loaded := h.loadOwnedFeedbackTicket(c, user.ID, true)
	if !loaded {
		return
	}
	ok(c, feedbackTicketToView(*ticket, messages))
}

func (h *Handler) replyFeedbackTicket(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	ticket, _, loaded := h.loadOwnedFeedbackTicket(c, user.ID, false)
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
	message, err := h.appendFeedbackMessage(ticket, user.ID, models.FeedbackAuthorUser, body)
	if err != nil {
		if errors.Is(err, errFeedbackTicketClosed) {
			fail(c, http.StatusConflict, "ticket closed")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.notifyFeedback(nil, models.NotificationTypeFeedbackReply, "用户追评："+truncateRunes(ticket.Subject, feedbackNoticeTitleRunes))
	h.audit("feedback.reply", actor(c), strconv.FormatUint(uint64(ticket.ID), 10), "")
	created(c, feedbackMessageToView(message))
}

func (h *Handler) loadOwnedFeedbackTicket(c *gin.Context, userID uint, withMessages bool) (*models.FeedbackTicket, []models.FeedbackMessage, bool) {
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return nil, nil, false
	}
	var ticket models.FeedbackTicket
	err = h.DB.Where("id = ? AND user_id = ?", id, userID).First(&ticket).Error
	if err != nil {
		fail(c, http.StatusNotFound, "ticket not found")
		return nil, nil, false
	}
	if !withMessages {
		return &ticket, nil, true
	}
	messages, err := h.listFeedbackMessages(ticket.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return nil, nil, false
	}
	return &ticket, messages, true
}

func (h *Handler) loadFeedbackTicketByID(c *gin.Context, withMessages bool) (*models.FeedbackTicket, []models.FeedbackMessage, bool) {
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return nil, nil, false
	}
	var ticket models.FeedbackTicket
	if err := h.DB.Preload("User").First(&ticket, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "ticket not found")
		return nil, nil, false
	}
	if !withMessages {
		return &ticket, nil, true
	}
	messages, err := h.listFeedbackMessages(ticket.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return nil, nil, false
	}
	return &ticket, messages, true
}

func (h *Handler) listFeedbackMessages(ticketID uint) ([]models.FeedbackMessage, error) {
	var messages []models.FeedbackMessage
	err := h.DB.Where("ticket_id = ?", ticketID).Order("created_at asc, id asc").Find(&messages).Error
	return messages, err
}

func (h *Handler) bindFeedbackReplyBody(c *gin.Context) (string, bool) {
	var input feedbackReplyInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return "", false
	}
	body, ok := validateFeedbackBody(input.Body)
	if !ok {
		fail(c, http.StatusBadRequest, feedbackBodyError(input.Body))
		return "", false
	}
	return body, true
}

func (h *Handler) appendFeedbackMessage(ticket *models.FeedbackTicket, authorID uint, role, body string) (models.FeedbackMessage, error) {
	now := time.Now()
	message := models.FeedbackMessage{
		TicketID:   ticket.ID,
		AuthorID:   authorID,
		AuthorRole: role,
		Body:       body,
		CreatedAt:  now,
	}
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.FeedbackTicket
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&current, "id = ?", ticket.ID).Error; err != nil {
			return err
		}
		if current.Status != models.FeedbackStatusOpen {
			return errFeedbackTicketClosed
		}
		if err := tx.Create(&message).Error; err != nil {
			return err
		}
		updates := map[string]any{
			"last_message_at":  now,
			"last_author_role": role,
		}
		if err := tx.Model(&current).Updates(updates).Error; err != nil {
			return err
		}
		ticket.LastMessageAt = &now
		ticket.LastAuthorRole = role
		ticket.Status = current.Status
		return nil
	})
	if errors.Is(err, errFeedbackTicketClosed) {
		return models.FeedbackMessage{}, errFeedbackTicketClosed
	}
	return message, err
}

func (h *Handler) notifyFeedback(userID *uint, ntype, message string) {
	if ntype == "" || ntype == "ANNOUNCEMENT" {
		return
	}
	notification := models.Notification{
		UserID:    userID,
		Type:      ntype,
		Message:   message,
		CreatedAt: time.Now(),
	}
	if err := h.DB.Create(&notification).Error; err != nil {
		slog.Warn("failed to create feedback notification", "type", ntype, "error", err)
		return
	}
	if h.Hub != nil {
		h.Hub.PublishNotification(notificationPublishKeys(userID), notificationEvent(notification))
	}
}

func feedbackTicketToView(ticket models.FeedbackTicket, messages []models.FeedbackMessage) feedbackTicketView {
	view := feedbackTicketView{
		ID:             ticket.ID,
		Subject:        ticket.Subject,
		Status:         ticket.Status,
		LastMessageAt:  ticket.LastMessageAt,
		LastAuthorRole: ticket.LastAuthorRole,
		ClosedAt:       ticket.ClosedAt,
		CreatedAt:      ticket.CreatedAt,
	}
	if len(messages) > 0 {
		view.Messages = make([]feedbackMessageView, 0, len(messages))
		for _, message := range messages {
			view.Messages = append(view.Messages, feedbackMessageToView(message))
		}
	}
	return view
}

func feedbackMessageToView(message models.FeedbackMessage) feedbackMessageView {
	return feedbackMessageView{
		ID:         message.ID,
		AuthorID:   message.AuthorID,
		AuthorRole: message.AuthorRole,
		Body:       message.Body,
		CreatedAt:  message.CreatedAt,
	}
}

func feedbackStatusFilter(value string) string {
	switch strings.TrimSpace(strings.ToLower(value)) {
	case models.FeedbackStatusOpen:
		return models.FeedbackStatusOpen
	case models.FeedbackStatusClosed:
		return models.FeedbackStatusClosed
	default:
		return ""
	}
}

func feedbackWaitingFilter(value string) string {
	switch strings.TrimSpace(strings.ToLower(value)) {
	case "admin":
		return "admin"
	case "user":
		return "user"
	default:
		return ""
	}
}

func feedbackWaiting(ticket models.FeedbackTicket) string {
	if ticket.Status != models.FeedbackStatusOpen {
		return ""
	}
	if ticket.LastAuthorRole == models.FeedbackAuthorUser {
		return "admin"
	}
	if ticket.LastAuthorRole == models.FeedbackAuthorAdmin {
		return "user"
	}
	return ""
}

func validateFeedbackSubject(value string) (string, bool) {
	subject := strings.TrimSpace(value)
	if subject == "" || utf8.RuneCountInString(subject) > feedbackSubjectMaxRunes {
		return "", false
	}
	return subject, true
}

func validateFeedbackBody(value string) (string, bool) {
	body := strings.TrimSpace(value)
	if body == "" || utf8.RuneCountInString(body) > feedbackBodyMaxRunes {
		return "", false
	}
	return body, true
}

func feedbackSubjectError(value string) string {
	if strings.TrimSpace(value) == "" {
		return "subject is required"
	}
	return "subject too long"
}

func feedbackBodyError(value string) string {
	if strings.TrimSpace(value) == "" {
		return "body is required"
	}
	return "body too long"
}

func truncateRunes(value string, max int) string {
	if max <= 0 {
		return ""
	}
	runes := []rune(strings.TrimSpace(value))
	if len(runes) <= max {
		return string(runes)
	}
	return string(runes[:max]) + "…"
}

type feedbackSentinelError string

func (e feedbackSentinelError) Error() string { return string(e) }

const (
	errTooManyOpenFeedbackTickets feedbackSentinelError = "too many open tickets"
	errFeedbackTicketClosed       feedbackSentinelError = "ticket closed"
	errFeedbackCloseNeedsReply    feedbackSentinelError = "reply before closing"
)
