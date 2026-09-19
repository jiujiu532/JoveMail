package models

func (RemotePool) TableName() string {
	return "remote_pools"
}

func (RemotePoolAssignment) TableName() string {
	return "remote_pool_assignments"
}

func (a RemotePoolAssignment) IsActive() bool {
	return a.Status == RemoteAssignmentStatusActive
}
