package models

import "slices"

// APIKeyScope 保存签发时选中的操作和实体编号。零值不授予任何操作。
// 租赁库存永远绑定当次租约，即使勾选全部个人资源也不能跨租期。
type APIKeyScope struct {
	Operations    []string `json:"operations"`
	AllResources  bool     `json:"all_resources"`
	MailboxIDs    []uint   `json:"mailbox_ids,omitempty"`
	DomainIDs     []uint   `json:"domain_ids,omitempty"`
	ConnectionIDs []uint   `json:"connection_ids,omitempty"`
	AssignmentIDs []uint   `json:"assignment_ids,omitempty"`
}

func (s APIKeyScope) Allows(operation string) bool {
	return operation != "" && slices.Contains(s.Operations, operation)
}

func (s APIKeyScope) AllowsMailbox(mailbox *uint, domain uint) bool {
	return s.AllResources || domain != 0 && slices.Contains(s.DomainIDs, domain) || mailbox != nil && *mailbox != 0 && slices.Contains(s.MailboxIDs, *mailbox)
}

func (s APIKeyScope) AllowsRemote(conn RemoteConnection, assignment *RemotePoolAssignment) bool {
	if conn.IsPoolAccess() {
		return assignment != nil && assignment.Matches(conn) && assignment.IsActive() && slices.Contains(s.AssignmentIDs, assignment.ID)
	}
	return conn.IsSelfBoundAccess() && (s.AllResources || slices.Contains(s.ConnectionIDs, conn.ID))
}
