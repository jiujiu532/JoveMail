package dnsprovider

import (
	"encoding/json"
	"fmt"
	"strings"
)

// CredentialBundle is the decrypted secret JSON stored for a DNS account.
type CredentialBundle struct {
	// Kind: token | api_key | spaceship
	Kind      string `json:"kind"`
	Token     string `json:"token,omitempty"`
	APIKey    string `json:"api_key,omitempty"`
	APISecret string `json:"api_secret,omitempty"`
	Email     string `json:"email,omitempty"`
}

func ParseCredentials(plain string) (CredentialBundle, error) {
	plain = strings.TrimSpace(plain)
	if plain == "" {
		return CredentialBundle{}, fmt.Errorf("empty credentials")
	}
	// Legacy plain token (Cloudflare API token only).
	if plain[0] != '{' {
		return CredentialBundle{Kind: "token", Token: plain}, nil
	}
	var bundle CredentialBundle
	if err := json.Unmarshal([]byte(plain), &bundle); err != nil {
		return CredentialBundle{}, fmt.Errorf("invalid credential json: %w", err)
	}
	bundle.Kind = strings.ToLower(strings.TrimSpace(bundle.Kind))
	bundle.Token = strings.TrimSpace(bundle.Token)
	bundle.APIKey = strings.TrimSpace(bundle.APIKey)
	bundle.APISecret = strings.TrimSpace(bundle.APISecret)
	bundle.Email = strings.TrimSpace(bundle.Email)
	if bundle.Kind == "" {
		switch {
		case bundle.Token != "":
			bundle.Kind = "token"
		case bundle.APIKey != "" && bundle.APISecret != "":
			bundle.Kind = "spaceship"
		case bundle.APIKey != "" && bundle.Email != "":
			bundle.Kind = "api_key"
		}
	}
	return bundle, nil
}

func encodeCredentialBundle(bundle CredentialBundle) string {
	b, _ := json.Marshal(bundle) //nolint:gosec // G117: 仅用于 AES-GCM 加密落库前序列化，绝不对外输出
	return string(b)
}

func EncodeCloudflareToken(token string) string {
	return encodeCredentialBundle(CredentialBundle{Kind: "token", Token: strings.TrimSpace(token)})
}

func EncodeCloudflareAPIKey(apiKey, email string) string {
	return encodeCredentialBundle(CredentialBundle{Kind: "api_key", APIKey: strings.TrimSpace(apiKey), Email: strings.TrimSpace(email)})
}

func EncodeSpaceship(apiKey, apiSecret string) string {
	return encodeCredentialBundle(CredentialBundle{Kind: "spaceship", APIKey: strings.TrimSpace(apiKey), APISecret: strings.TrimSpace(apiSecret)})
}
