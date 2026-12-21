package sshconn

import (
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
)

// loginFake is a remote.SSH that counts its logins (Test is the probe of a
// transport that has no Connect) and the operations running at once.
type loginFake struct {
	tests    atomic.Int32
	loginErr atomic.Pointer[error]     // returned by Test (the login) when set
	gate     chan struct{}             // Test waits for it to close (nil: no wait)
	hold     func(ctx context.Context) // run inside Ls, to hold operations
	ls       atomic.Int32
	inFlight atomic.Int32
	max      atomic.Int32
}

func (f *loginFake) Transport() string { return "lib" }

func (f *loginFake) Test(ctx context.Context) (string, error) {
	f.tests.Add(1)
	if f.gate != nil {
		select {
		case <-f.gate:
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	if e := f.loginErr.Load(); e != nil && *e != nil {
		return "", *e
	}
	return "Linux 5.15", nil
}

func (f *loginFake) Ls(ctx context.Context, p string) ([]remote.Entry, error) {
	f.ls.Add(1)
	n := f.inFlight.Add(1)
	defer f.inFlight.Add(-1)
	for m := f.max.Load(); n > m && !f.max.CompareAndSwap(m, n); m = f.max.Load() {
	}
	if f.hold != nil {
		f.hold(ctx)
	}
	return []remote.Entry{{Name: "a.trc", Path: p + "/a.trc"}}, nil
}

func (f *loginFake) Diag(context.Context) ([]string, error)                              { return nil, nil }
func (f *loginFake) Fetch(context.Context, string, io.Writer, remote.FetchOptions) error { return nil }
func (f *loginFake) Follow(context.Context, string, int64) (io.ReadCloser, error)        { return nil, nil }
func (f *loginFake) Close() error                                                        { return nil }

func newLoginConn(f *loginFake) *conn { return &conn{cur: f, o: Options{Transport: Lib}} }

// settle gives goroutines that were just started the moment they need to
// reach the login they wait for. A slow one finds the login done instead,
// and the assertions (the number of logins, the operations that ran) fail
// then, not pass.
func settle() { time.Sleep(80 * time.Millisecond) }

// Operations that start together on a new connection log in once, and once
// logged in they run at the same time (the gate is not a lock on operations).
func TestLoginOnceForConcurrentFirstOperations(t *testing.T) {
	f := &loginFake{gate: make(chan struct{})}
	const n = 6
	all := make(chan struct{}) // closed when every operation is inside Ls: they run together
	var in atomic.Int32
	f.hold = func(ctx context.Context) {
		if in.Add(1) == n {
			close(all)
		}
		select {
		case <-all:
		case <-time.After(5 * time.Second):
		}
	}
	c := newLoginConn(f)
	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = c.Ls(context.Background(), "/d")
		}()
	}
	settle()
	if got := f.ls.Load(); got != 0 {
		t.Errorf("%d operations ran before the login was done", got)
	}
	close(f.gate)
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Errorf("operation %d: %v", i, err)
		}
	}
	if got := f.tests.Load(); got != 1 {
		t.Errorf("%d logins for %d operations: want 1", got, n)
	}
	if got := f.max.Load(); got != n {
		t.Errorf("%d operations ran at once after the login: want all %d", got, n)
	}
	// a later operation does not log in again
	if _, err := c.Ls(context.Background(), "/d"); err != nil || f.tests.Load() != 1 {
		t.Errorf("later operation: %v, %d logins", err, f.tests.Load())
	}
}

// A login that fails fails every operation that waited for it with the same
// error, once; the next operation logs in again.
func TestLoginFailureIsSharedOnce(t *testing.T) {
	cancelled := errors.New("prompt cancelled")
	f := &loginFake{gate: make(chan struct{})}
	f.loginErr.Store(&cancelled)
	c := newLoginConn(f)
	const n = 5
	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = c.Ls(context.Background(), "/d")
		}()
	}
	settle()
	close(f.gate)
	wg.Wait()
	for i, err := range errs {
		if !errors.Is(err, cancelled) {
			t.Errorf("operation %d: %v, want the cancelled prompt", i, err)
		}
	}
	if got := f.tests.Load(); got != 1 {
		t.Errorf("%d logins: want one, shared", got)
	}
	if f.ls.Load() != 0 {
		t.Errorf("%d operations ran on a connection that never logged in", f.ls.Load())
	}
	// not poisoned: the next operation asks again (a wrong password is asked again)
	f.loginErr.Store(nil)
	if _, err := c.Ls(context.Background(), "/d"); err != nil {
		t.Fatalf("after the failure: %v", err)
	}
	if got := f.tests.Load(); got != 2 {
		t.Errorf("%d logins: want the second operation to log in again", got)
	}
}

// The operation that is logging in ends (its context): the ones waiting take
// over, and one of them logs in.
func TestLoginLeaderLeaves(t *testing.T) {
	f := &loginFake{gate: make(chan struct{})}
	c := newLoginConn(f)
	leaderCtx, leave := context.WithCancel(context.Background())
	leaderDone := make(chan error, 1)
	go func() { _, err := c.Ls(leaderCtx, "/d"); leaderDone <- err }()
	for f.tests.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	var wg sync.WaitGroup
	errs := make([]error, 3)
	for i := range errs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = c.Ls(context.Background(), "/d")
		}()
	}
	settle()
	leave()
	if err := <-leaderDone; !errors.Is(err, context.Canceled) {
		t.Errorf("the leader: %v", err)
	}
	close(f.gate) // the new leader's login goes through
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Errorf("waiting operation %d: %v", i, err)
		}
	}
	if got := f.tests.Load(); got != 2 {
		t.Errorf("%d logins: the cancelled one and one by a waiter, want 2", got)
	}
}

// An operation that stops waiting does not disturb the login or the others.
func TestLoginWaiterLeaves(t *testing.T) {
	f := &loginFake{gate: make(chan struct{})}
	c := newLoginConn(f)
	done := make(chan error, 1)
	go func() { _, err := c.Ls(context.Background(), "/d"); done <- err }()
	for f.tests.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	ctx, leave := context.WithCancel(context.Background())
	waiter := make(chan error, 1)
	go func() { _, err := c.Ls(ctx, "/d"); waiter <- err }()
	settle()
	leave()
	if err := <-waiter; !errors.Is(err, context.Canceled) {
		t.Errorf("the waiter: %v", err)
	}
	close(f.gate)
	if err := <-done; err != nil {
		t.Errorf("the leader: %v", err)
	}
	if f.tests.Load() != 1 {
		t.Errorf("%d logins", f.tests.Load())
	}
}

// Test is the login when it comes first, and runs on its own after.
func TestLoginTestIsTheProbe(t *testing.T) {
	f := &loginFake{}
	c := newLoginConn(f)
	out, err := c.Test(context.Background())
	if err != nil || out != "Linux 5.15" || f.tests.Load() != 1 {
		t.Fatalf("first Test: %q %v, %d runs", out, err, f.tests.Load())
	}
	if _, err := c.Test(context.Background()); err != nil || f.tests.Load() != 2 {
		t.Errorf("second Test: %v, %d runs: want it to run again, not be skipped", err, f.tests.Load())
	}
	if _, err := c.Ls(context.Background(), "/d"); err != nil || f.tests.Load() != 2 {
		t.Errorf("Ls after Test: %v, %d runs", err, f.tests.Load())
	}
}
