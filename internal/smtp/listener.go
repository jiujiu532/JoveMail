package smtpserver

import (
	"context"
	"log/slog"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

// 只向 go-smtp 注册一次。重绑监听端口不关闭已接收的连接，也不重置限流器。
type recoveringListener struct {
	ctx     context.Context
	cancel  context.CancelFunc
	listen  listenFunc
	network string
	addr    string
	ready   *atomic.Bool
	started chan struct{}
	once    sync.Once

	mu      sync.Mutex
	current net.Listener
}

func (l *recoveringListener) bind() (net.Listener, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.ctx.Err() != nil {
		return nil, net.ErrClosed
	}
	if l.current == nil {
		ln, err := l.listen(l.ctx, l.network, l.addr)
		if err != nil {
			return nil, err
		}
		if l.ctx.Err() != nil {
			_ = ln.Close()
			return nil, net.ErrClosed
		}
		l.current = ln
		l.ready.Store(true)
		slog.Info("smtp listening", "addr", l.addr)
	}
	return l.current, nil
}

func (l *recoveringListener) Accept() (net.Conn, error) {
	l.once.Do(func() { close(l.started) })
	for delay := time.Second; ; delay = min(2*delay, 30*time.Second) {
		ln, err := l.bind()
		if err == nil {
			var conn net.Conn
			conn, err = ln.Accept()
			if err == nil {
				return conn, nil
			}
			_ = l.release(ln)
		}
		if l.ctx.Err() != nil {
			return nil, net.ErrClosed
		}
		slog.Warn("smtp listener unavailable", "addr", l.addr, "retry_in", delay, "error", err)
		select {
		case <-l.ctx.Done():
			return nil, net.ErrClosed
		case <-time.After(delay):
		}
	}
}

func (l *recoveringListener) release(ln net.Listener) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil || (ln != nil && l.current != ln) {
		return nil
	}
	l.ready.Store(false)
	err := l.current.Close()
	l.current = nil
	return err
}

func (l *recoveringListener) Close() error {
	l.cancel()
	return l.release(nil)
}

func (l *recoveringListener) Addr() net.Addr {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil {
		return nil
	}
	return l.current.Addr()
}
