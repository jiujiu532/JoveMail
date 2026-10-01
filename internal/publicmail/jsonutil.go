package publicmail

import (
	"encoding/json"
	"fmt"
	"strings"
)

func asObject(v any) map[string]any {
	if typed, ok := v.(map[string]any); ok {
		return typed
	}
	return nil
}

func asArray(v any) []any {
	if typed, ok := v.([]any); ok {
		return typed
	}
	return nil
}

func jsonString(v any) string {
	switch typed := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(typed)
	case json.Number:
		return strings.TrimSpace(typed.String())
	case json.RawMessage:
		var s string
		if json.Unmarshal(typed, &s) == nil {
			return strings.TrimSpace(s)
		}
		return strings.TrimSpace(string(typed))
	case float64:
		if typed == float64(int64(typed)) {
			return fmt.Sprintf("%d", int64(typed))
		}
		return strings.TrimSpace(fmt.Sprintf("%v", typed))
	case float32:
		return jsonString(float64(typed))
	case int:
		return fmt.Sprintf("%d", typed)
	case int64:
		return fmt.Sprintf("%d", typed)
	case uint:
		return fmt.Sprintf("%d", typed)
	case uint64:
		return fmt.Sprintf("%d", typed)
	case bool:
		if typed {
			return "true"
		}
		return "false"
	default:
		raw, err := json.Marshal(typed)
		if err != nil {
			return ""
		}
		var s string
		if json.Unmarshal(raw, &s) == nil {
			return strings.TrimSpace(s)
		}
		return strings.TrimSpace(string(raw))
	}
}

func lookupIgnoreCase(obj map[string]any, keys ...string) any {
	if obj == nil {
		return nil
	}
	for _, key := range keys {
		if v, ok := obj[key]; ok {
			return v
		}
	}
	wanted := make(map[string]struct{}, len(keys))
	for _, key := range keys {
		wanted[strings.ToLower(key)] = struct{}{}
	}
	for k, v := range obj {
		if _, ok := wanted[strings.ToLower(k)]; ok {
			return v
		}
	}
	return nil
}

func pickStringCI(obj map[string]any, keys ...string) string {
	return jsonString(lookupIgnoreCase(obj, keys...))
}

func envelopeData(raw []byte) (map[string]any, []any, error) {
	var top any
	if err := decodeJSON(raw, &top); err != nil {
		return nil, nil, err
	}
	switch typed := top.(type) {
	case []any:
		return nil, typed, nil
	case map[string]any:
		if data, ok := typed["data"]; ok {
			switch inner := data.(type) {
			case map[string]any:
				return inner, nil, nil
			case []any:
				return typed, inner, nil
			}
		}
		return typed, nil, nil
	default:
		return nil, nil, ErrSourceRequestFailed
	}
}

func collectList(obj map[string]any, extra []any, keys ...string) []any {
	if extra != nil {
		return extra
	}
	if obj == nil {
		return nil
	}
	for _, key := range keys {
		if arr := asArray(lookupIgnoreCase(obj, key)); arr != nil {
			return arr
		}
	}
	return nil
}

func firstFrom(obj map[string]any) string {
	if obj == nil {
		return ""
	}
	if s := pickStringCI(obj, "from_address", "fromAddress", "mail_from", "sender"); s != "" {
		return s
	}
	from := lookupIgnoreCase(obj, "from")
	if nested := asObject(from); nested != nil {
		if s := pickStringCI(nested, "address", "email", "addr"); s != "" {
			return s
		}
		if s := pickStringCI(nested, "name"); s != "" {
			return s
		}
	}
	if s := jsonString(from); s != "" && !strings.HasPrefix(s, "{") && !strings.HasPrefix(s, "[") {
		return s
	}
	return ""
}

func firstHTML(v any) string {
	if s := jsonString(v); s != "" && !strings.HasPrefix(s, "[") && !strings.HasPrefix(s, "{") {
		return s
	}
	for _, item := range asArray(v) {
		if s := jsonString(item); s != "" {
			return s
		}
		if nested := asObject(item); nested != nil {
			if s := pickStringCI(nested, "html", "body", "content"); s != "" {
				return s
			}
		}
	}
	return ""
}

func messageFromObject(obj map[string]any) RawMessage {
	htmlVal := lookupIgnoreCase(obj, "html_content", "htmlContent", "html", "body_html")
	text := pickStringCI(obj, "text_content", "textContent", "text", "body", "intro")
	html := firstHTML(htmlVal)
	if html == "" {
		html = pickStringCI(obj, "mail_body")
	}
	if text == "" {
		text = pickStringCI(obj, "mail_body", "excerpt")
	}
	raw := pickStringCI(obj, "raw", "source", "eml")
	msg := RawMessage{
		ProviderKey: pickStringCI(obj, "id", "mail_id", "message_id", "messageId"),
		From:        firstFrom(obj),
		Subject:     pickStringCI(obj, "subject", "mail_subject"),
		Text:        text,
		HTML:        html,
	}
	if raw != "" {
		msg.Raw = []byte(raw)
	}
	return msg
}

func metaJSON(values map[string]string) string {
	if len(values) == 0 {
		return ""
	}
	clean := make(map[string]string, len(values))
	for k, v := range values {
		if strings.TrimSpace(v) == "" {
			continue
		}
		clean[k] = v
	}
	if len(clean) == 0 {
		return ""
	}
	raw, err := json.Marshal(clean)
	if err != nil {
		return ""
	}
	return string(raw)
}

func metaValue(raw, key string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	var obj map[string]string
	if json.Unmarshal([]byte(raw), &obj) == nil {
		return strings.TrimSpace(obj[key])
	}
	var anyObj map[string]any
	if json.Unmarshal([]byte(raw), &anyObj) == nil {
		return pickStringCI(anyObj, key)
	}
	return ""
}
