package models

// Remote provider families. gmail/outlook remain the managed HTTP surface;
// additional families are registered presets and must not fold into generic_imap.
const (
	RemoteFamilyGmail      = "gmail"
	RemoteFamilyOutlook    = "outlook"
	RemoteFamilyICloud     = "icloud"
	RemoteFamilyQQ         = "qq"
	RemoteFamilyLinuxDo    = "linuxdo"
	RemoteFamilyNaver      = "naver"
	RemoteFamilyYandex     = "yandex"
	RemoteFamilyNetEase163 = "163"
	RemoteFamilyNetEase126 = "126"
	RemoteFamilyYahoo      = "yahoo"
	RemoteFamilyAliyun     = "aliyun"

	RemoteTransportIMAP  = "imap"
	RemoteTransportGraph = "graph"
)

// RemoteProviderCapability is the read-only registry row for one provider kind.
// SyncImplemented/LiveImplemented describe current runtime dispatch, not product intent.
type RemoteProviderCapability struct {
	Kind            string
	Family          string
	Transport       string
	SecretKind      string
	DefaultIMAPHost string
	DefaultIMAPPort int
	ReadOnly        bool
	SyncImplemented bool
	LiveImplemented bool
	ProviderDelete  bool
}

var remoteProviderCatalog = []RemoteProviderCapability{
	{
		Kind: "gmail_imap", Family: RemoteFamilyGmail, Transport: RemoteTransportIMAP,
		SecretKind: "app_password", DefaultIMAPHost: "imap.gmail.com", DefaultIMAPPort: 993,
		ReadOnly: true, SyncImplemented: true, LiveImplemented: true,
	},
	{
		Kind: "generic_imap", Family: RemoteFamilyGmail, Transport: RemoteTransportIMAP,
		SecretKind: "app_password", DefaultIMAPPort: 993,
		ReadOnly: true, SyncImplemented: true, LiveImplemented: true,
	},
	{ //nolint:gosec // G101: 凭据类型枚举常量标识，非硬编码密钥
		Kind: "microsoft_graph", Family: RemoteFamilyOutlook, Transport: RemoteTransportGraph,
		SecretKind: "oauth_refresh",
		ReadOnly:   true, SyncImplemented: true, LiveImplemented: true, ProviderDelete: true,
	},
	{ //nolint:gosec // G101: 凭据类型枚举常量标识，非硬编码密钥
		Kind: "microsoft_imap", Family: RemoteFamilyOutlook, Transport: RemoteTransportIMAP,
		SecretKind: "oauth_refresh", DefaultIMAPHost: "outlook.office365.com", DefaultIMAPPort: 993,
		ReadOnly: true, SyncImplemented: true, LiveImplemented: true,
	},
	readOnlyIMAPPreset("icloud_imap", RemoteFamilyICloud, "imap.mail.me.com"),
	readOnlyIMAPPreset("qq_imap", RemoteFamilyQQ, "imap.qq.com"),
	readOnlyIMAPPreset("linuxdo_imap", RemoteFamilyLinuxDo, "mail.linux.do"),
	readOnlyIMAPPreset("naver_imap", RemoteFamilyNaver, "imap.naver.com"),
	readOnlyIMAPPreset("yandex_imap", RemoteFamilyYandex, "imap.yandex.com"),
	readOnlyIMAPPreset("163_imap", RemoteFamilyNetEase163, "imap.163.com"),
	readOnlyIMAPPreset("126_imap", RemoteFamilyNetEase126, "imap.126.com"),
	readOnlyIMAPPreset("yahoo_imap", RemoteFamilyYahoo, "imap.mail.yahoo.com"),
	readOnlyIMAPPreset("aliyun_imap", RemoteFamilyAliyun, "imap.aliyun.com"),
}

func readOnlyIMAPPreset(kind, family, host string) RemoteProviderCapability {
	return RemoteProviderCapability{
		Kind:            kind,
		Family:          family,
		Transport:       RemoteTransportIMAP,
		SecretKind:      "app_password",
		DefaultIMAPHost: host,
		DefaultIMAPPort: 993,
		ReadOnly:        true,
	}
}

func RemoteProviderCatalog() []RemoteProviderCapability {
	out := make([]RemoteProviderCapability, len(remoteProviderCatalog))
	copy(out, remoteProviderCatalog)
	return out
}

func RemoteProviderCapabilityByKind(kind string) (RemoteProviderCapability, bool) {
	for _, row := range remoteProviderCatalog {
		if row.Kind == kind {
			return row, true
		}
	}
	return RemoteProviderCapability{}, false
}

// IsRemoteFamily reports whether family is a registered remote source family.
func IsRemoteFamily(family string) bool {
	if family == "" {
		return false
	}
	for _, row := range remoteProviderCatalog {
		if row.Family == family {
			return true
		}
	}
	return false
}

// IsManagedRemoteFamily is the current HTTP management surface: gmail or outlook.
// New registered families stay out of /api/remote-connections* until their slice lands.
func IsManagedRemoteFamily(family string) bool {
	switch family {
	case RemoteFamilyGmail, RemoteFamilyOutlook:
		return true
	default:
		return false
	}
}

func ProviderKindsForFamily(family string) []string {
	if family == "" {
		return nil
	}
	var kinds []string
	for _, row := range remoteProviderCatalog {
		if row.Family == family {
			kinds = append(kinds, row.Kind)
		}
	}
	return kinds
}

// AllRemoteProviderKinds returns a copy of every registered provider kind.
// Callers may safely use the result in a query without mutating the registry.
func AllRemoteProviderKinds() []string {
	kinds := make([]string, 0, len(remoteProviderCatalog))
	for _, row := range remoteProviderCatalog {
		kinds = append(kinds, row.Kind)
	}
	return kinds
}

func AllRemoteFamilies() []string {
	seen := make(map[string]struct{}, len(remoteProviderCatalog))
	out := make([]string, 0, len(remoteProviderCatalog))
	for _, row := range remoteProviderCatalog {
		if _, ok := seen[row.Family]; ok {
			continue
		}
		seen[row.Family] = struct{}{}
		out = append(out, row.Family)
	}
	return out
}

func IsRemoteProviderKind(kind string) bool {
	_, ok := RemoteProviderCapabilityByKind(kind)
	return ok
}

func RemoteProviderFamily(kind string) string {
	row, ok := RemoteProviderCapabilityByKind(kind)
	if !ok {
		return ""
	}
	return row.Family
}
