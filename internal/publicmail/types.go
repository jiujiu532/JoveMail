package publicmail

import "context"

const (
	SourceGPTMail     = "gptmail"
	SourceYYDS        = "yyds"
	SourceMailTM      = "mailtm"
	SourceGuerrilla   = "guerrilla"
	SourceTempMailLol = "tempmaillol"

	OriginNone = "none"
	OriginSite = "site"
	OriginUser = "user"
)

const (
	defaultGPTMailBase     = "https://mail.chatgpt.org.uk"
	defaultYYDSBase        = "https://maliapi.215.im/v1"
	defaultMailTMBase      = "https://api.mail.tm"
	defaultGuerrillaBase   = "https://api.guerrillamail.com/ajax.php"
	defaultTempMailLolBase = "https://api.tempmail.lol"
)

// Credential 是内存中的明文密钥。Origin=site 时只许用 Secret，禁止读 UserSecret。
type Credential struct {
	Origin     string
	Secret     string
	UserSecret string
}

type CreatedBox struct {
	Address  string
	MetaJSON string
	Secret   string
}

type RawMessage struct {
	ProviderKey string
	From        string
	Subject     string
	Text        string
	HTML        string
	Raw         []byte
}

type Adapter interface {
	Create(ctx context.Context, cred Credential, n int) ([]CreatedBox, error)
	Fetch(ctx context.Context, box CreatedBox, cred Credential) ([]RawMessage, error)
	DeleteRemote(ctx context.Context, box CreatedBox, cred Credential) error
}

// AdapterOptions 注入测试用 Client / BaseURL。Guerrilla 可覆盖 ip+agent。
type AdapterOptions struct {
	BaseURL    string
	HTTPClient doer
	ClientIP   string
	UserAgent  string
}
