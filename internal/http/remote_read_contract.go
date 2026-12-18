package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// 未标注来源的存量副本不能推定完整，实际附件元数据与服务商的附件提示分开。
type remoteCopyDTO struct {
	MessageDetailDTO
	RawAvailable           bool   `json:"raw_available"`
	BodyCoverage           string `json:"body_coverage"`
	SourceFolder           string `json:"source_folder,omitempty"`
	ProviderHasAttachments bool   `json:"provider_has_attachments,omitempty"`
}

// 通用附件元数据含第一方地址。远程工作区按连接和类型构造地址，公开分享只读元数据。
func restrictRemoteAttachments(attachments []AttachmentMetadata, allowDownload bool) {
	for i := range attachments {
		attachments[i].DownloadURL = ""
		attachments[i].Downloadable = allowDownload && attachments[i].Downloadable
	}
}

func remoteCopyDetail(msg models.Message, attachments []AttachmentMetadata, hasStore bool) remoteCopyDTO {
	restrictRemoteAttachments(attachments, hasStore)
	dto := remoteCopyDTO{MessageDetailDTO: webMessageDetail(msg, attachments), BodyCoverage: "unknown", RawAvailable: hasStore && strings.TrimSpace(msg.RawStorageKey) != ""}
	var headers map[string][]string
	if json.Unmarshal([]byte(msg.HeadersJSON), &headers) == nil {
		if values := headers["x-jovemail-body"]; len(values) == 1 && (values[0] == "preview" || values[0] == "provider_body") {
			dto.BodyCoverage = values[0]
		}
		if values := headers["x-jovemail-folder"]; len(values) == 1 && (values[0] == "junk" || values[0] == "inbox") {
			dto.SourceFolder = values[0]
		}
		if values := headers["x-jovemail-has-attachments"]; len(values) == 1 {
			dto.ProviderHasAttachments = values[0] == "true"
		}
	}
	return dto
}

// 文件读取、领取和上游调用都可能跨过租约交接点，返回前复核原租约。
func (h *Handler) remoteGrantCurrent(c *gin.Context) bool {
	access := remoteAccessFromContext(c)
	if access == nil || access.Connection == nil {
		fail(c, http.StatusNotFound, "connection not found")
		return false
	}
	current, err := models.LookupAccessibleRemoteConnection(h.DB, access.ActorID, access.Connection.ID, models.RemoteProviderFamily(access.Connection.ProviderKind))
	if err != nil || !access.CanRead() || current.Connection == nil || current.Connection.NormalizedAccessMode() != access.Connection.NormalizedAccessMode() {
		fail(c, http.StatusNotFound, "connection not found")
		return false
	}
	if access.Connection.IsPoolAccess() && (current.AssignmentID == nil || access.AssignmentID == nil || current.Generation != access.Generation || *current.AssignmentID != *access.AssignmentID) {
		fail(c, http.StatusNotFound, "connection not found")
		return false
	}
	return true
}

func failRemoteRead(c *gin.Context, err error) {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		fail(c, http.StatusNotFound, "remote message not found")
		return
	}
	fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
}
