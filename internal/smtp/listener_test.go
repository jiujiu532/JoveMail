package smtpserver

import (
	"context"
	"errors"
	"net"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/ratelimit"
)

// 只模拟监听的生命周期，不打开端口。
type controlledListener struct {
	interrupted chan struct{}
	closed      chan struct{}
}

func (l *controlledListener) Accept() (net.Conn, error) {
	select {
	case <-l.interrupted:
		return nil, errors.New("accept failed")
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *controlledListener) Close() error {
	close(l.closed)
	return nil
}

func (*controlledListener) Addr() net.Addr { return fakeAddr("mail.test:2525") }

func TestSMTPReadinessFollowsListener(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var ready atomic.Bool
		var attempts atomic.Int32
		newListener := func() *controlledListener {
			return &controlledListener{interrupted: make(chan struct{}), closed: make(chan struct{})}
		}
		first := newListener()
		listen := func(_ context.Context, network, addr string) (net.Listener, error) {
			if network != "tcp" || addr != "mail.test:2525" {
				t.Errorf("unexpected bind: %s %s", network, addr)
			}
			switch attempts.Add(1) {
			case 1:
				return nil, errors.New("bind failed")
			case 2:
				return first, nil
			default:
				return newListener(), nil
			}
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		service := Service{Config: config.Config{SMTPAddr: "mail.test:2525"}, Ready: &ready}
		server := startSMTP(ctx, service, listen, ratelimit.NewWithOptions(ratelimit.Options{}))
		check := func(wantAttempts int32, wantReady bool) {
			t.Helper()
			synctest.Wait()
			gotAttempts, gotReady := attempts.Load(), ready.Load()
			if gotAttempts != wantAttempts || gotReady != wantReady {
				t.Fatalf("bind attempts = %d, ready = %t, want %d, %t", gotAttempts, gotReady, wantAttempts, wantReady)
			}
		}
		check(1, false)
		time.Sleep(time.Second)
		check(2, true)
		close(first.interrupted)
		check(2, false)
		select {
		case <-first.closed:
		default:
			t.Fatal("failed listener still open")
		}
		time.Sleep(2 * time.Second)
		check(3, true)
		if err := server.Shutdown(t.Context()); err != nil {
			t.Fatal(err)
		}
		check(3, false)
		time.Sleep(time.Minute)
		check(3, false)
	})
}

func TestSMTPShutdownDuringBackoff(t *testing.T) {
	for _, method := range []string{"cancel", "shutdown"} {
		t.Run(method, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var ready atomic.Bool
				attempts := 0
				listen := func(context.Context, string, string) (net.Listener, error) {
					attempts++
					return nil, errors.New("bind failed")
				}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				server := startSMTP(ctx, Service{Ready: &ready}, listen, ratelimit.NewWithOptions(ratelimit.Options{}))
				synctest.Wait()
				if method == "cancel" {
					cancel()
				} else if err := server.Shutdown(t.Context()); err != nil {
					t.Fatal(err)
				}
				time.Sleep(time.Minute)
				synctest.Wait()
				if ready.Load() || attempts != 1 {
					t.Fatalf("retried after %s: attempts = %d, ready = %t", method, attempts, ready.Load())
				}
			})
		})
	}
}
