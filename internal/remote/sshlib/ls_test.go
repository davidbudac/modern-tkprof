package sshlib

import (
	"context"
	"errors"
	"io/fs"
	"net"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/lstest"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
)

// lsClient is a client of a test server with the given options (a private known_hosts: the host key question is answered yes).
func lsClient(t *testing.T, o sshtest.Options) (*Client, *sshtest.Server) {
	t.Helper()
	t.Setenv(remote.EnvListing, "")
	srv := sshtest.Start(t, o)
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes"}}
	return client(t, srv, t.TempDir(), fp), srv
}

// TestLsByCommand: the listing by command is the listing SFTP gives (the same names, paths, sizes, modes, flags and, with a GNU ls, the
// same seconds), for a directory, a link to a directory, a file, a link to a file; and SFTP is not asked.
func TestLsByCommand(t *testing.T) {
	c, srv := lsClient(t, sshtest.Options{Ls: sshtest.LsGNU})
	ctx := context.Background()
	dir := lstest.Tree(t)
	if _, err := c.Test(ctx); err != nil {
		t.Fatal(err)
	}
	sftpBefore := srv.SFTPRequests()
	paths := []string{dir, dir + "/", path.Join(dir, "sub"), path.Join(dir, "a.trc"), path.Join(dir, ".hidden"), path.Join(dir, "caf\u00e9.trc")}
	if !lstest.Windows {
		paths = append(paths, path.Join(dir, "linkdir"), path.Join(dir, "link.trc"))
	}
	for _, p := range paths {
		got, err := c.Ls(ctx, p)
		if err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if srv.SFTPRequests() != sftpBefore {
			t.Fatalf("%s: the listing went through SFTP", p)
		}
		want, err := c.sftpLs(ctx, p)
		if err != nil {
			t.Fatal(err)
		}
		sftpBefore = srv.SFTPRequests()
		t.Run(strings.TrimPrefix(p, dir), func(t *testing.T) { lstest.Equal(t, got, want, 0) })
	}
	// Execs[0] is Test's uname; then one command for each of the listings, and the host's ls is tried
	// (on `/`, by the script itself) in the first only: the style is known after it
	ex := srv.Execs()
	if len(ex) != 1+len(paths) || !strings.Contains(ex[1], "ls -dn $f /") || strings.Contains(ex[2], "ls -dn $f /") {
		t.Errorf("%d commands, want %d; first and second script:\n%s\n%s", len(ex), 1+len(paths), ex[1], ex[2])
	}
}

// TestLsPOSIX: a host whose ls has only POSIX flags (AIX, Solaris, BSD) is listed by the same command, at the precision POSIX ls has: a
// minute, a day for a file older than six months, in UTC whatever the host's time zone is.
func TestLsPOSIX(t *testing.T) {
	c, srv := lsClient(t, sshtest.Options{Ls: sshtest.LsPOSIX, Env: []string{"TZ=America/New_York"}})
	ctx := context.Background()
	dir := lstest.Tree(t)
	got, err := c.Ls(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if n := srv.SFTPRequests(); n != 0 {
		t.Errorf("%d SFTP requests", n)
	}
	want, err := c.sftpLs(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	lstest.Equal(t, got, want, lstest.POSIX)
	for _, e := range got {
		switch e.Name {
		case "a.trc":
			if e.ModTime.Second() != 0 || e.ModTime.Unix() != lsMinute(want, "a.trc") {
				t.Errorf("a.trc: %v, SFTP's %v", e.ModTime, lsMinute(want, "a.trc"))
			}
		case "old.trc":
			if !e.ModTime.Equal(time.Date(2023, 3, 5, 0, 0, 0, 0, time.UTC)) {
				t.Errorf("old.trc: %v, want the day", e.ModTime)
			}
		}
	}
	// the style is remembered: the second listing does not try GNU's flags
	if _, err := c.Ls(ctx, dir); err != nil {
		t.Fatal(err)
	}
	if ex := srv.Execs(); len(ex) != 2 || !strings.Contains(ex[0], "ls -dn $f /") || strings.Contains(ex[1], "ls -dn $f /") || !strings.Contains(ex[1], "f=; ") {
		t.Errorf("scripts %q", ex)
	}
}

func lsMinute(es []remote.Entry, name string) int64 {
	for _, e := range es {
		if e.Name == name {
			return e.ModTime.Truncate(time.Minute).Unix()
		}
	}
	return -1
}

// TestLsFallsBackToSFTP: a host that does not run commands for the connection is listed by SFTP, and the command is not tried again.
func TestLsFallsBackToSFTP(t *testing.T) {
	for name, o := range map[string]sshtest.Options{
		"exec refused":            {NoExec: true},
		"sftp-only (exit 1)":      {ForceCommand: "echo 'This service allows sftp connections only.' >&2; exit 1"},
		"forced command (exit 0)": {ForceCommand: "true"},
		// internal-sftp as the forced command reads its stdin until the client closes it
		"forced command (reads stdin)": {ForceCommand: "cat >/dev/null"},
		"no ls on the host":            {Ls: sshtest.LsNone},
	} {
		t.Run(name, func(t *testing.T) {
			c, srv := lsClient(t, o)
			ctx := context.Background()
			dir := lstest.Tree(t)
			want, err := c.sftpLs(ctx, dir)
			if err != nil {
				t.Fatal(err)
			}
			n0 := srv.SFTPRequests()
			for i := 0; i < 3; i++ {
				got, err := c.Ls(ctx, dir)
				if err != nil {
					t.Fatal(err)
				}
				lstest.Equal(t, got, want, 0)
			}
			if srv.SFTPRequests() == n0 {
				t.Errorf("no SFTP request: the listings did not go through SFTP")
			}
			if n := len(srv.Execs()) + len(srv.Refused()); n != 1 {
				t.Errorf("the host was asked %d times, want once (%q %q)", n, srv.Execs(), srv.Refused())
			}
			if _, cmds := c.ls.Style(); cmds {
				t.Errorf("commands are still used")
			}
		})
	}
}

// TestLsNotThere: a directory that does not exist or cannot be read is the answer, in the words SFTP gave: no SFTP listing, no second
// command, nothing remembered.
func TestLsNotThere(t *testing.T) {
	c, srv := lsClient(t, sshtest.Options{Ls: sshtest.LsGNU})
	ctx := context.Background()
	dir := lstest.Tree(t)
	cases := map[string]error{path.Join(dir, "nope"): fs.ErrNotExist, path.Join(dir, "a.trc", "x"): fs.ErrNotExist, path.Join(dir, "nope") + "/": fs.ErrNotExist}
	if os.Getuid() != 0 && !lstest.Windows {
		cases[path.Join(dir, "noread")] = fs.ErrPermission
	}
	for p, is := range cases {
		_, want := c.sftpLs(ctx, p)
		n0, x0 := srv.SFTPRequests(), len(srv.Execs())
		_, err := c.Ls(ctx, p)
		if err == nil || !errors.Is(err, is) || !strings.Contains(err.Error(), p) {
			t.Errorf("%s: %v, want %v", p, err, is)
		}
		if want != nil && !strings.HasSuffix(filepath.Base(p), "x") && err != nil && err.Error() != want.Error() {
			t.Errorf("%s: %q, SFTP says %q", p, err, want)
		}
		if srv.SFTPRequests() != n0 || len(srv.Execs()) != x0+1 {
			t.Errorf("%s: %d SFTP requests, %d commands: want one command and nothing else", p, srv.SFTPRequests()-n0, len(srv.Execs())-x0)
		}
	}
	if st, cmds := c.ls.Style(); st != remote.LsGNU || !cmds {
		t.Errorf("remembered %q %v", st, cmds)
	}
}

// TestLsUnreachable: a host that cannot be reached is still that, found by the one connection attempt of the listing.
func TestLsUnreachable(t *testing.T) {
	t.Setenv(remote.EnvListing, "")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	c := New(Options{Target: remote.Target{Host: "127.0.0.1", Port: port, User: "oracle"}, Prompter: &remote.FakePrompter{}, Home: t.TempDir()})
	t.Cleanup(func() { c.Close() })
	start := time.Now()
	_, err = c.Ls(context.Background(), "/u01")
	if err == nil || !remote.Unreachable(err) {
		t.Fatalf("%v: not unreachable", err)
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("took %v", d)
	}
	if st, cmds := c.ls.Style(); st != "" || !cmds {
		t.Errorf("remembered %q %v after an unreachable host", st, cmds)
	}
}

// TestLsTooLarge: a listing past the limit is an error, not a short listing, and the host is not left blocked.
func TestLsTooLarge(t *testing.T) {
	c, _ := lsClient(t, sshtest.Options{Ls: sshtest.LsGNU})
	dir := lstest.Big(t, 300)
	old := remote.MaxListing
	remote.MaxListing = 4096
	t.Cleanup(func() { remote.MaxListing = old })
	done := make(chan error, 1)
	go func() { _, err := c.Ls(context.Background(), dir); done <- err }()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "larger than 4096 bytes") {
			t.Fatalf("too large listing: %v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("the listing hangs past the limit")
	}
	remote.MaxListing = old
	if ents, err := c.Ls(context.Background(), dir); err != nil || len(ents) != 300 {
		t.Errorf("after the limit: %d entries, %v", len(ents), err)
	}
}

// TestLsNewlineInName: a name ls cannot say (a newline) sends that directory, and only that one, to SFTP.
func TestLsNewlineInName(t *testing.T) {
	c, srv := lsClient(t, sshtest.Options{Ls: sshtest.LsGNU})
	ctx := context.Background()
	odd := sshtest.HostDir(t)
	for _, n := range []string{"two\nlines.trc", "plain.trc", "fake\n-rw-r--r--. 1 0 0 7 1797876003 b.trc"} {
		if err := os.WriteFile(filepath.Join(odd, n), []byte("x"), 0o640); err != nil {
			t.Skip("this file system has no names with newlines:", err)
		}
	}
	got, err := c.Ls(ctx, odd)
	if err != nil {
		t.Fatal(err)
	}
	want, _ := c.sftpLs(ctx, odd)
	lstest.Equal(t, got, want, 0)
	if len(got) != 3 {
		t.Errorf("%d entries, want 3 (no entry that the names only look like)", len(got))
	}
	n0 := srv.SFTPRequests()
	if _, err := c.Ls(ctx, lstest.Tree(t)); err != nil {
		t.Fatal(err)
	}
	if srv.SFTPRequests() != n0 {
		t.Errorf("the next directory went through SFTP too")
	}
}

// TestLsBig: a trace directory of 8,400 entries (the lab's) is listed whole; the time of each way is logged.
func TestLsBig(t *testing.T) {
	c, srv := lsClient(t, sshtest.Options{Ls: sshtest.LsGNU})
	ctx := context.Background()
	dir := lstest.Big(t, 8400)
	if _, err := c.Test(ctx); err != nil {
		t.Fatal(err)
	}
	t0 := time.Now()
	got, err := c.Ls(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	byCmd := time.Since(t0)
	t0 = time.Now()
	want, err := c.sftpLs(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("8,400 entries on loopback: by command %v, by SFTP %v (%d SFTP requests)", byCmd.Round(time.Millisecond), time.Since(t0).Round(time.Millisecond), srv.SFTPRequests())
	lstest.Equal(t, got, want, 0)
	if len(got) != 8400 {
		t.Errorf("%d entries", len(got))
	}
}
