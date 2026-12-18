package billing

import (
	"errors"
	"sync"
)

// RuntimeOpener 由单个站点实例持有，首次安装后替换解封依赖，无需重启对账作业。
type RuntimeOpener struct {
	mu     sync.RWMutex
	opener SecretOpener
}

func (o *RuntimeOpener) Set(opener SecretOpener) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.opener = opener
}

func (o *RuntimeOpener) Open(payload string) (string, error) {
	o.mu.RLock()
	defer o.mu.RUnlock()
	if o.opener == nil {
		return "", errors.New("billing opener unavailable")
	}
	return o.opener.Open(payload)
}
