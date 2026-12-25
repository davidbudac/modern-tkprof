package sshlib

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// run executes a remote command and returns its stdout (at most 4 MB).
func (c *Client) run(ctx context.Context, cmd string) (string, error) {
	_, s, err := c.session(ctx)
	if err != nil {
		return "", err
	}
	defer s.Close()
	var out, errb bytes.Buffer
	s.Stdout, s.Stderr = &limitWriter{w: &out, n: 4 << 20}, &limitWriter{w: &errb, n: 4 << 10}
	stop := context.AfterFunc(ctx, func() { s.Close() })
	defer stop()
	if err := s.Run(cmd); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if msg := strings.TrimSpace(errb.String()); msg != "" {
			return out.String(), fmt.Errorf("%w: %s", err, msg)
		}
		return out.String(), err
	}
	return out.String(), nil
}

// session opens a session on the live connection. One that ended while connect handed it out
// (before its end was noticed) is dialled again, once, as a dropped connection is: the caller
// then sees the host as it is now (away: unreachable), not the dead connection's "unexpected
// packet". A session the server refuses (OpenChannelError) is the caller's at once.
func (c *Client) session(ctx context.Context) (*ssh.Client, *ssh.Session, error) {
	for try := 0; ; try++ {
		sc, _, err := c.connect(ctx)
		if err != nil {
			return nil, nil, err
		}
		s, err := sc.NewSession()
		var refused *ssh.OpenChannelError
		if err == nil || try > 0 || errors.As(err, &refused) || !c.ended(sc) {
			return sc, s, err
		}
	}
}

// ended reports whether sc's connection has ended, waiting a moment for its end to be noticed.
func (c *Client) ended(sc *ssh.Client) bool {
	c.mu.Lock()
	same, dead := c.sc == sc, c.dead
	c.mu.Unlock()
	if !same {
		return true
	}
	select {
	case <-dead:
		return true
	case <-time.After(time.Second):
		return false
	}
}

// Connect logs in (dials, authenticates, starts SFTP) without running a
// command, so the first of several operations can do that on its own
// (sshconn's login gate).
func (c *Client) Connect(ctx context.Context) error {
	_, _, err := c.connect(ctx)
	return err
}

// Test implements remote.SSH: the host's uname -sr and the server version.
func (c *Client) Test(ctx context.Context) (string, error) {
	out, err := c.run(ctx, remote.ShCommand("uname -sr"))
	if err != nil {
		return "", err
	}
	c.mu.Lock()
	ver := ""
	if c.sc != nil {
		ver = string(c.sc.ServerVersion())
	}
	c.mu.Unlock()
	s := strings.TrimSpace(out)
	if ver != "" {
		s += " (" + ver + ")"
	}
	return s, nil
}

// Diag implements remote.SSH (remote.DiagScript over an exec session).
func (c *Client) Diag(ctx context.Context) ([]string, error) {
	out, err := c.run(ctx, remote.ShCommand(remote.DiagScript))
	if err != nil {
		return nil, err
	}
	return remote.ParseDiag(out), nil
}

// Ls implements remote.SSH: the directory's entries (symbolic links not
// followed), or the one file p names. One `ls` on the host (remote.Lister);
// SFTP when the host does not run commands for us.
func (c *Client) Ls(ctx context.Context, p string) ([]remote.Entry, error) {
	return c.ls.Ls(ctx, p, &remote.LsHost{
		Run:  c.runListing,
		SFTP: c.sftpLs,
		// the errors SFTP gives here (pkg/sftp maps the server's status to these)
		Missing: func(p string) error { return fmt.Errorf("ls %s: %w", p, os.ErrNotExist) },
		Denied:  func(p string) error { return fmt.Errorf("ls %s: %w", p, os.ErrPermission) },
	})
}

// sftpLs lists p through SFTP: the directory's entries (dotfiles hidden as
// in sftp's ls), or the one file p names.
func (c *Client) sftpLs(ctx context.Context, p string) ([]remote.Entry, error) {
	_, sf, err := c.connect(ctx)
	if err != nil {
		return nil, err
	}
	fi, err := sf.Stat(p)
	if err != nil {
		return nil, fmt.Errorf("ls %s: %w", p, err)
	}
	if !fi.IsDir() {
		return []remote.Entry{entry(p, fi)}, nil
	}
	fis, err := sf.ReadDir(p)
	if err != nil {
		return nil, fmt.Errorf("ls %s: %w", p, err)
	}
	out := make([]remote.Entry, 0, len(fis))
	for _, fi := range fis {
		if fi.Name() == "." || fi.Name() == ".." || strings.HasPrefix(fi.Name(), ".") {
			continue // as sftp's ls without -a
		}
		out = append(out, entry(path.Join(p, fi.Name()), fi))
	}
	return out, nil
}

// runListing runs a listing script (remote.LsScript) and returns what it
// printed and its exit status. Only a host that does not run the command is
// remote.ErrExecRefused (the exec request is answered with a failure, or the
// command ends without a status while the connection is still up); a
// dropped connection, a cancelled context and the rest are the caller's.
// Output past remote.MaxListing is an error, not a short listing: the writer
// goes on reading the channel so that the host does not stall, and the
// session is closed.
func (c *Client) runListing(ctx context.Context, script string) (remote.CmdOutput, error) {
	sc, s, err := c.session(ctx)
	if err != nil {
		return remote.CmdOutput{}, err
	}
	defer s.Close()
	var out bytes.Buffer
	ow := &capWriter{w: &out, n: remote.MaxListing, full: func() { go s.Close() }}
	s.Stdout, s.Stderr = ow, io.Discard
	stop := context.AfterFunc(ctx, func() { s.Close() })
	defer stop()
	refused := func(err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// is the connection still there? then it is the host that does not run the command
		if _, _, kerr := sc.SendRequest("keepalive@openssh.com", true, nil); kerr == nil {
			return fmt.Errorf("%w: %v", remote.ErrExecRefused, err)
		}
		return err
	}
	if err := s.Start(remote.ShCommand(script)); err != nil {
		return remote.CmdOutput{}, refused(err)
	}
	err = s.Wait()
	var ee *ssh.ExitError
	var missing *ssh.ExitMissingError
	switch {
	case ctx.Err() != nil:
		return remote.CmdOutput{}, ctx.Err()
	case ow.over:
		return remote.CmdOutput{}, remote.ListingTooLarge()
	case err == nil:
		return remote.CmdOutput{Stdout: out.String()}, nil
	case errors.As(err, &ee) && ee.ExitStatus() >= 0:
		return remote.CmdOutput{Stdout: out.String(), Status: ee.ExitStatus()}, nil
	case errors.As(err, &missing):
		return remote.CmdOutput{}, refused(err)
	}
	return remote.CmdOutput{}, err
}

// capWriter keeps the first n bytes written; a write that would pass n sets
// over, calls full once and from then on discards what it is given (it never
// fails: a failed copy would leave the channel unread and the host blocked).
type capWriter struct {
	w    io.Writer
	n    int
	over bool
	full func()
}

func (c *capWriter) Write(p []byte) (int, error) {
	if c.over {
		return len(p), nil
	}
	if len(p) > c.n {
		c.over = true
		if c.full != nil {
			c.full()
		}
		return len(p), nil
	}
	c.n -= len(p)
	return c.w.Write(p)
}

func entry(p string, fi os.FileInfo) remote.Entry {
	m := fi.Mode()
	return remote.Entry{Name: path.Base(p), Path: p, Size: fi.Size(), Mode: remote.ModeString(m),
		ModTime: fi.ModTime().Truncate(time.Second), Dir: m.IsDir(), Link: m&os.ModeSymlink != 0}
}

// Fetch implements remote.SSH: an SFTP read from o.From (NoGzip does not
// apply: SFTP is not compressed). With o.Length the read is ranged: ReadAt
// asks the server for exactly those bytes (see fetchRange); WriteTo, which
// the whole-file read uses, reads ahead past what the caller wants.
func (c *Client) Fetch(ctx context.Context, p string, w io.Writer, o remote.FetchOptions) error {
	_, sf, err := c.connect(ctx)
	if err != nil {
		return err
	}
	f, err := sf.Open(p)
	if err != nil {
		return fmt.Errorf("%s: %w", p, err)
	}
	defer f.Close()
	stop := context.AfterFunc(ctx, func() { f.Close() })
	defer stop()
	pw := &progressWriter{ctx: ctx, w: w, pos: o.From, fn: o.Progress}
	if o.Length > 0 {
		err = fetchRange(f, pw, o.From, o.Length)
	} else {
		if _, err := f.Seek(o.From, io.SeekStart); err != nil {
			return err
		}
		_, err = f.WriteTo(pw) // concurrent reads from the offset on
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if pw.werr != nil {
		return pw.werr
	}
	if err != nil {
		return fmt.Errorf("fetch %s: %w", p, err)
	}
	return nil
}

// rangeChunk is the most one ReadAt asks for in a ranged read (pkg/sftp
// splits it into packets of at most 32 KiB, up to 64 in flight): a range of
// this size or less is one burst, a longer one is read in several.
const rangeChunk = 256 << 10

// fetchRange writes [off, off+n) of f to w, less at the end of the file. It
// asks the server for no byte outside the range: every ReadAt is as long as
// what is still wanted (at most rangeChunk), never longer (a ReadAt of a
// full buffer would ask for the buffer).
func fetchRange(f *sftp.File, w io.Writer, off, n int64) error {
	buf := make([]byte, min(n, rangeChunk))
	for n > 0 {
		k, err := f.ReadAt(buf[:min(int64(len(buf)), n)], off)
		if k > 0 {
			if _, werr := w.Write(buf[:k]); werr != nil {
				return werr
			}
			off += int64(k)
			n -= int64(k)
		}
		switch {
		case err == io.EOF:
			return nil
		case err != nil:
			return err
		case k == 0:
			return io.ErrNoProgress
		}
	}
	return nil
}

// Follow implements remote.SSH: polls the size every PollInterval and
// streams what was appended. A file that shrinks ends the stream with an
// error.
func (c *Client) Follow(ctx context.Context, p string, from int64) (io.ReadCloser, error) {
	_, sf, err := c.connect(ctx)
	if err != nil {
		return nil, err
	}
	f, err := sf.Open(p)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", p, err)
	}
	interval := c.o.PollInterval
	if interval <= 0 {
		interval = 500 * time.Millisecond
	}
	ctx, cancel := context.WithCancel(ctx)
	pr, pw := io.Pipe()
	go func() {
		defer f.Close()
		err := follow(ctx, f, pw, from, interval)
		if ctx.Err() != nil {
			err = nil
		}
		pw.CloseWithError(err)
	}()
	return &pipeCloser{PipeReader: pr, cancel: cancel}, nil
}

func follow(ctx context.Context, f *sftp.File, w io.Writer, off int64, interval time.Duration) error {
	buf := make([]byte, 256<<10)
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		fi, err := f.Stat()
		if err != nil {
			return err
		}
		if fi.Size() < off {
			return fmt.Errorf("the file shrank from %d to %d bytes", off, fi.Size())
		}
		for off < fi.Size() {
			n, err := f.ReadAt(buf[:min(int64(len(buf)), fi.Size()-off)], off)
			if n > 0 {
				if _, werr := w.Write(buf[:n]); werr != nil {
					return werr
				}
				off += int64(n)
			}
			if err != nil && err != io.EOF {
				return err
			}
			if n == 0 {
				break
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
		}
	}
}

type pipeCloser struct {
	*io.PipeReader
	cancel context.CancelFunc
}

func (p *pipeCloser) Close() error {
	p.cancel()
	return p.PipeReader.Close()
}

// progressWriter counts, reports and stops at the end of ctx.
type progressWriter struct {
	ctx  context.Context
	w    io.Writer
	pos  int64
	fn   func(int64)
	werr error
}

func (p *progressWriter) Write(b []byte) (int, error) {
	if err := p.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := p.w.Write(b)
	p.pos += int64(n)
	if err != nil {
		p.werr = err
		return n, err
	}
	if p.fn != nil {
		p.fn(p.pos)
	}
	return n, nil
}

type limitWriter struct {
	w io.Writer
	n int
}

func (l *limitWriter) Write(p []byte) (int, error) {
	if len(p) > l.n {
		return 0, fmt.Errorf("output too large")
	}
	l.n -= len(p)
	return l.w.Write(p)
}

var _ remote.SSH = (*Client)(nil)
var _ ssh.AlgorithmSigner = (*lockedSigner)(nil)
