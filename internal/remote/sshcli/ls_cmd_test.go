package sshcli

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/lstest"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
)

// The listing by command against this machine's real ssh and sftp and the in-process server (a private known_hosts file: see
// opensshWith). The host's ls is the test server's: GNU's flags (a wrapper over this machine's ls when that is BSD's), POSIX only, none.

func lsHost(t *testing.T, o sshtest.Options) (*Client, *sshtest.Server) {
	t.Helper()
	t.Setenv(remote.EnvListing, "")
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "s3cret"}}
	c, srv, _ := opensshWith(t, fp, o)
	return c, srv
}

// TestLsByCommandOpenSSH: the same entries as sftp's listing (its client shows the minute only, so the times are compared to the minute),
// for a directory, a link to one, a file and a link to a file, and sftp is not run.
func TestLsByCommandOpenSSH(t *testing.T) {
	c, srv := lsHost(t, sshtest.Options{Ls: sshtest.LsGNU})
	ctx := context.Background()
	dir := lstest.Tree(t)
	if _, err := c.Test(ctx); err != nil {
		t.Fatal(err)
	}
	n0 := srv.SFTPRequests()
	for _, p := range []string{dir, dir + "/", filepath.Join(dir, "linkdir"), filepath.Join(dir, "a.trc"), filepath.Join(dir, "link.trc"), filepath.Join(dir, "caf\u00e9.trc")} {
		got, err := c.Ls(ctx, p)
		if err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if srv.SFTPRequests() != n0 {
			t.Fatalf("%s: the listing went through SFTP", p)
		}
		want, err := c.sftpLs(ctx, p)
		if err != nil {
			t.Fatal(err)
		}
		n0 = srv.SFTPRequests()
		if filepath.Base(p) == "linkdir" {
			// the in-process server's SFTP lists nothing for a link to a directory (seen in OpenSSH 10.6's sftp against pkg/sftp's
			// server; the lab's OpenSSH server lists the target): the listing by command follows the link, as the lab's SFTP does
			if len(want) == 0 && len(got) == 1 && got[0].Name == "in.trc" {
				continue
			}
		}
		t.Run(strings.TrimPrefix(p, dir), func(t *testing.T) { lstest.Equal(t, got, want, lstest.POSIX) })
	}
	// the one connection of the ControlMaster served all of it
	if n := srv.Logins(); n != 1 {
		t.Errorf("%d logins", n)
	}
}

func TestLsPOSIXOpenSSH(t *testing.T) {
	c, srv := lsHost(t, sshtest.Options{Ls: sshtest.LsPOSIX, Env: []string{"TZ=America/New_York"}})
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
	if st, cmds := c.ls.Style(); st != remote.LsPOSIX || !cmds {
		t.Errorf("remembered %q %v", st, cmds)
	}
}

// TestLsFallsBackOpenSSH: a host that will not run the command (what the real ssh says about it is read by runListing) is listed by sftp,
// and not asked again.
func TestLsFallsBackOpenSSH(t *testing.T) {
	for name, o := range map[string]sshtest.Options{
		"exec refused":            {NoExec: true},
		"sftp-only (exit 1)":      {ForceCommand: "echo 'This service allows sftp connections only.' >&2; exit 1"},
		"forced command (exit 0)": {ForceCommand: "true"},
		// internal-sftp as the forced command reads its stdin until the client closes it
		"forced command (reads stdin)": {ForceCommand: "cat >/dev/null"},
		"no ls on the host":            {Ls: sshtest.LsNone},
	} {
		for _, mux := range []bool{true, false} {
			t.Run(name+map[bool]string{true: "", false: " without ControlMaster"}[mux], func(t *testing.T) {
				c, srv := lsHost(t, o)
				c.NoMultiplex = !mux
				ctx := context.Background()
				dir := lstest.Tree(t)
				var first []remote.Entry
				for i := 0; i < 3; i++ {
					got, err := c.Ls(ctx, dir)
					if err != nil {
						t.Fatalf("listing %d: %v", i, err)
					}
					if i == 0 {
						first = got
					}
					lstest.Equal(t, got, first, 0)
				}
				want, err := c.sftpLs(ctx, dir)
				if err != nil {
					t.Fatal(err)
				}
				lstest.Equal(t, first, want, 0)
				if n := len(srv.Execs()) + len(srv.Refused()); n != 1 {
					t.Errorf("the host was asked to run the script %d times, want once (%q %q)", n, srv.Execs(), srv.Refused())
				}
				if _, cmds := c.ls.Style(); cmds {
					t.Errorf("commands are still used")
				}
			})
		}
	}
}

// TestLsNotThereOpenSSH: the answer about the path is returned in sftp's own words, with no sftp run and no second command.
func TestLsNotThereOpenSSH(t *testing.T) {
	c, srv := lsHost(t, sshtest.Options{Ls: sshtest.LsGNU})
	ctx := context.Background()
	dir := lstest.Tree(t)
	cases := []string{filepath.Join(dir, "nope"), filepath.Join(dir, "nope") + "/"}
	if os.Getuid() != 0 {
		cases = append(cases, filepath.Join(dir, "noread"))
	}
	for _, p := range cases {
		_, want := c.sftpLs(ctx, p)
		n0, x0 := srv.SFTPRequests(), len(srv.Execs())
		_, err := c.Ls(ctx, p)
		var e, we *Error
		if !errors.As(err, &e) || !errors.As(want, &we) || e.Op != "ls" || e.Code != we.Code || e.Stderr != we.Stderr || err.Error() != want.Error() {
			t.Errorf("%s: %v, sftp says %v", p, err, want)
		}
		if filepath.Base(p) == "noread" && !strings.Contains(err.Error(), "Permission denied") {
			t.Errorf("%s: %v", p, err)
		}
		if srv.SFTPRequests() != n0 || len(srv.Execs()) != x0+1 {
			t.Errorf("%s: %d SFTP requests, %d commands: want one command and nothing else", p, srv.SFTPRequests()-n0, len(srv.Execs())-x0)
		}
	}
	if _, cmds := c.ls.Style(); !cmds {
		t.Errorf("the commands were turned off by an answer about a path")
	}
	_ = fs.ErrNotExist
}

// TestLsTooLargeOpenSSH: a listing past the limit is an error.
func TestLsTooLargeOpenSSH(t *testing.T) {
	c, _ := lsHost(t, sshtest.Options{Ls: sshtest.LsGNU})
	dir := lstest.Big(t, 300)
	old := remote.MaxListing
	remote.MaxListing = 4096
	t.Cleanup(func() { remote.MaxListing = old })
	if _, err := c.Ls(context.Background(), dir); err == nil || !strings.Contains(err.Error(), "larger than 4096 bytes") {
		t.Fatalf("too large listing: %v", err)
	}
	remote.MaxListing = old
	if ents, err := c.Ls(context.Background(), dir); err != nil || len(ents) != 300 {
		t.Errorf("after the limit: %d entries, %v", len(ents), err)
	}
}

// TestLsUnreachableFake: a host that cannot be reached fails the listing as unreachable after one ssh run: no second ssh, no sftp (which
// would wait for the same timeout again).
func TestLsUnreachableFake(t *testing.T) {
	logs := fakeEnv(t)
	t.Setenv("FAKE_SSH_UNREACHABLE", "ssh: connect to host dbmint port 2200: Connection refused")
	c := bridged(t, &remote.FakePrompter{})
	_, err := c.Ls(context.Background(), "/u01/trace")
	if err == nil || !remote.Unreachable(err) {
		t.Fatalf("%v: not unreachable", err)
	}
	calls := sshtest.Calls(logs)
	if len(calls) != 1 || len(calls[0].Batch) != 0 || !strings.Contains(calls[0].Args[len(calls[0].Args)-1], "mtkprof-ls") {
		t.Errorf("%d runs, want the one ssh of the listing: %+v", len(calls), calls)
	}
	if st, cmds := c.ls.Style(); st != "" || !cmds {
		t.Errorf("remembered %q %v after an unreachable host", st, cmds)
	}
	// a refused login is ssh's own failure too
	t.Setenv("FAKE_SSH_UNREACHABLE", "oracle@dbmint: Permission denied (publickey).")
	if _, err := c.Ls(context.Background(), "/u01/trace"); err == nil || remote.Unreachable(err) || !strings.Contains(err.Error(), "Permission denied") {
		t.Errorf("a refused login: %v", err)
	}
	if n := len(sshtest.Calls(logs)); n != 2 {
		t.Errorf("%d runs after a refused login, want 2", n)
	}
}

// TestLsBigOpenSSH: 8,400 entries listed whole; the time of each way is logged.
func TestLsBigOpenSSH(t *testing.T) {
	c, _ := lsHost(t, sshtest.Options{Ls: sshtest.LsGNU})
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
	t.Logf("8,400 entries on loopback: by command %v, by sftp %v", byCmd.Round(time.Millisecond), time.Since(t0).Round(time.Millisecond))
	lstest.Equal(t, got, want, lstest.POSIX)
}
