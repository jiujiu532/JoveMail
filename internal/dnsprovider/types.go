package dnsprovider

import "context"

// Zone is a DNS zone or domain hosted at a provider.
type Zone struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status,omitempty"`
}

// Record is a DNS record snapshot.
type Record struct {
	ID       string `json:"id,omitempty"`
	Type     string `json:"type"`
	Name     string `json:"name"`
	Content  string `json:"content"`
	TTL      int    `json:"ttl,omitempty"`
	Priority int    `json:"priority,omitempty"`
	Proxied  bool   `json:"proxied,omitempty"`
}

// Change is one create|update|delete mutation.
type Change struct {
	Operation string  `json:"operation"` // create|update|delete
	Before    *Record `json:"before,omitempty"`
	After     *Record `json:"after,omitempty"`
}

// Adapter is the provider contract (aligned with ShiroMail).
type Adapter interface {
	Validate(ctx context.Context) (status string, err error)
	ListZones(ctx context.Context) ([]Zone, error)
	ListRecords(ctx context.Context, zoneID string) ([]Record, error)
	ApplyChanges(ctx context.Context, zoneID string, changes []Change) error
}

// Supported record types for mail onboarding.
func SupportedRecordTypes() map[string]struct{} {
	return map[string]struct{}{
		"A": {}, "AAAA": {}, "CNAME": {}, "MX": {}, "TXT": {}, "NS": {}, "SRV": {},
	}
}
