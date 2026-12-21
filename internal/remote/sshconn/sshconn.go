// Package sshconn chooses the SSH transport of a connection: the system
// binaries (sshcli) when they are there, the Go library (sshlib) otherwise
// or when forced, and a switch to the library for the rest of the
// connection's life when ssh ignores SSH_ASKPASS (sshcli.ErrAskpassIgnored).
// (It is not remote.NewSSH because sshcli and sshlib import remote.)
package sshconn

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshcli"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshlib"
)

// Transports.
const (
	Auto = "auto"
	CLI  = "cli"
	Lib  = "lib"
)

// ValidTransport reports whether t is "", auto, cli or lib.
func ValidTransport(t string) bool { return t == "" || t == Auto || t == CLI || t == Lib }

// Options configure New.
type Options struct {
	Transport string          // auto (""), cli or lib
	Conn      string          // the connection id prompts carry
	Prompter  remote.Prompter // asks for sshlib, and for sshcli through a Bridge when Askpass is unset
	// Askpass is where the spawned ssh asks (the engine); empty: New starts
	// an in-process sshcli.Bridge answering through Prompter (the CLI).
	Askpass sshcli.AskpassEnv
	// CLI and Lib, when set, are the clients to use (tests); their Target
	// is overwritten.
	CLI *sshcli.Client
	Lib *sshlib.Options
	// OnSwitch is called when an auto connection moves to the library.
	OnSwitch func(err error)
}

// New returns the connection to t. Nothing is dialled yet.
func New(t remote.Target, o Options) (remote.SSH, error) {
	if err := t.Check(); err != nil {
		return nil, err
	}
	if !ValidTransport(o.Transport) {
		return nil, fmt.Errorf("transport %q: want auto, cli or lib", o.Transport)
	}
	c := &conn{t: t, o: o}
	switch o.Transport {
	case Lib:
		c.cur = c.newLib()
		return c, nil
	case CLI:
		if _, _, err := sshcli.Locate(); err != nil && o.CLI == nil {
			return nil, fmt.Errorf("transport cli: %w", err)
		}
	default:
		if _, _, err := sshcli.Locate(); err != nil && o.CLI == nil {
			c.cur = c.newLib()
			return c, nil
		}
	}
	cli, err := c.newCLI()
	if err != nil {
		return nil, err
	}
	c.cur, c.cli = cli, cli
	return c, nil
}

// conn is a remote.SSH that may switch from sshcli to sshlib once, and logs
// in once for however many operations start together (login).
type conn struct {
	t remote.Target
	o Options

	mu     sync.Mutex
	cur    remote.SSH
	cli    *sshcli.Client // nil once switched (or never used)
	bridge *sshcli.Bridge

	// the login gate: authed once an operation got through the login (from then
	// on operations run at the same time); attempt is the login that is under
	// way, which operations starting meanwhile wait for
	gmu     sync.Mutex
	authed  bool
	attempt *attempt
}

// attempt is one login. err, set before done is closed, is how it failed:
// every operation that waited for it fails the same way, once. retry says the
// operation that was logging in ended before the login did (its own context),
// so those waiting log in themselves.
type attempt struct {
	done  chan struct{}
	err   error
	retry bool
}

func (c *conn) newLib() *sshlib.Client {
	o := sshlib.Options{}
	if c.o.Lib != nil {
		o = *c.o.Lib
	}
	o.Target, o.Prompter, o.Conn = c.t, c.o.Prompter, c.o.Conn
	return sshlib.New(o)
}

func (c *conn) newCLI() (*sshcli.Client, error) {
	cl := &sshcli.Client{}
	if c.o.CLI != nil {
		cl = c.o.CLI
	}
	cl.Target = c.t
	cl.Askpass = c.o.Askpass
	if cl.Askpass.Engine == "" {
		b, err := sshcli.StartBridge(c.o.Prompter)
		if err != nil {
			return nil, err
		}
		c.bridge = b
		cl.Askpass = b.Env(c.o.Conn)
	}
	return cl, nil
}

// Transport implements remote.SSH: the transport in use now.
func (c *conn) Transport() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cur.Transport()
}

// connector is a transport that can log in without running a command (sshlib).
type connector interface {
	Connect(ctx context.Context) error
}

// login makes sure the connection is authenticated before an operation runs,
// and that however many operations start together on a new connection log in
// once. The first one (the leader) runs probe: the library's dial, or the
// system ssh's `uname -sr`, which leaves the ControlMaster up for the others;
// the operations that start while it runs wait for it, then run at the same
// time as usual. Without this each of them would start its own ssh, or make
// its own prompt after the leader's was cancelled: one password prompt (and
// one host key question) per operation instead of one per connection. If the
// login fails the operations that waited fail with its error, once (a
// cancelled prompt is cancelled for all of them); the next operation after
// that logs in again, so a wrong password is asked again as it always was.
// An operation whose context ends while it waits leaves; if the leader's
// context ends the others take over. ran says that this call was the leader
// and probe has run.
//
// An auto connection whose cli transport has not authenticated yet moves to
// the library for good when the probe fails with sshcli.ErrAskpassIgnored,
// and the probe runs again there.
func (c *conn) login(ctx context.Context, probe func(remote.SSH) error) (ran bool, err error) {
	for {
		c.gmu.Lock()
		if c.authed {
			c.gmu.Unlock()
			return false, nil
		}
		if a := c.attempt; a != nil {
			c.gmu.Unlock()
			select {
			case <-a.done:
			case <-ctx.Done():
				return false, ctx.Err()
			}
			if a.err != nil && !a.retry {
				return false, a.err
			}
			continue
		}
		a := &attempt{done: make(chan struct{})}
		c.attempt = a
		c.gmu.Unlock()

		err = c.probe(probe)
		c.gmu.Lock()
		c.attempt = nil
		switch {
		case err == nil:
			c.authed = true
		case ctx.Err() != nil:
			a.err, a.retry = err, true
		default:
			a.err = err
		}
		c.gmu.Unlock()
		close(a.done)
		return true, err
	}
}

// probe runs the login probe on the transport in use, moving an auto
// connection to the library when ssh ignores SSH_ASKPASS.
func (c *conn) probe(probe func(remote.SSH) error) error {
	c.mu.Lock()
	cur, cli := c.cur, c.cli
	c.mu.Unlock()
	err := probe(cur)
	if cli != nil && c.o.Transport != CLI && errors.Is(err, sshcli.ErrAskpassIgnored) {
		return probe(c.switchToLib(err))
	}
	return err
}

// do runs op on the transport in use, after the login.
func (c *conn) do(ctx context.Context, op func(remote.SSH) error) error {
	if _, err := c.login(ctx, func(s remote.SSH) error {
		if cn, ok := s.(connector); ok {
			return cn.Connect(ctx)
		}
		_, err := s.Test(ctx)
		return err
	}); err != nil {
		return err
	}
	c.mu.Lock()
	cur := c.cur
	c.mu.Unlock()
	return op(cur)
}

func (c *conn) switchToLib(why error) remote.SSH {
	c.mu.Lock()
	if c.cli == nil {
		cur := c.cur
		c.mu.Unlock()
		return cur
	}
	old := c.cli
	c.cli = nil
	c.cur = c.newLib()
	cur := c.cur
	c.mu.Unlock()
	old.Close()
	if c.o.OnSwitch != nil {
		c.o.OnSwitch(why)
	}
	return cur
}

// Test is the login probe itself when the connection is not authenticated yet.
func (c *conn) Test(ctx context.Context) (out string, err error) {
	ran, err := c.login(ctx, func(s remote.SSH) (e error) { out, e = s.Test(ctx); return })
	if ran || err != nil {
		return out, err
	}
	c.mu.Lock()
	cur := c.cur
	c.mu.Unlock()
	return cur.Test(ctx)
}

func (c *conn) Ls(ctx context.Context, p string) (out []remote.Entry, err error) {
	err = c.do(ctx, func(s remote.SSH) (e error) { out, e = s.Ls(ctx, p); return })
	return
}

func (c *conn) Diag(ctx context.Context) (out []string, err error) {
	err = c.do(ctx, func(s remote.SSH) (e error) { out, e = s.Diag(ctx); return })
	return
}

func (c *conn) Fetch(ctx context.Context, p string, w io.Writer, o remote.FetchOptions) error {
	return c.do(ctx, func(s remote.SSH) error { return s.Fetch(ctx, p, w, o) })
}

func (c *conn) Follow(ctx context.Context, p string, from int64) (r io.ReadCloser, err error) {
	err = c.do(ctx, func(s remote.SSH) (e error) { r, e = s.Follow(ctx, p, from); return })
	return
}

// Close implements remote.SSH.
func (c *conn) Close() error {
	c.mu.Lock()
	cur, bridge := c.cur, c.bridge
	c.bridge = nil
	c.mu.Unlock()
	err := cur.Close()
	if bridge != nil {
		bridge.Close()
	}
	return err
}
