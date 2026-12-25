package sshcli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
	"golang.org/x/crypto/ssh"
)

// openssh is a client running this machine's real ssh and sftp against the
// in-process server (password auth, unknown host key), asking through a
// bridge answered by fp. Skipped without OpenSSH.
func openssh(t *testing.T, fp remote.Prompter) (*Client, *sshtest.Server, string) {
	t.Helper()
	return opensshWith(t, fp, sshtest.Options{})
}

// opensshWith is openssh with the options of the server (its password is s3cret). The known_hosts file is
// private (-F /dev/null -o UserKnownHostsFile=...: OpenSSH reads "~" from the password database, not $HOME,
// so a test that did not do this would write the server's key into the user's own known_hosts).
func opensshWith(t *testing.T, fp remote.Prompter, o sshtest.Options) (*Client, *sshtest.Server, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("ControlMaster and setsid paths are tested on Unix")
	}
	sshBin, sftpBin, err := Locate()
	if err != nil {
		t.Skip("no OpenSSH client:", err)
	}
	o.Password = "s3cret"
	srv := sshtest.Start(t, o)
	b, err := StartBridge(fp)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	kh := filepath.Join(t.TempDir(), "known_hosts")
	c := &Client{Target: remote.Target{Host: srv.Host, Port: srv.Port, User: "oracle"}, SSH: sshBin, SFTP: sftpBin,
		Askpass:    b.Env("c1"),
		ControlDir: shortDir(t),
		Args: []string{"-F", "/dev/null", "-o", "UserKnownHostsFile=" + kh, "-o", "GlobalKnownHostsFile=/dev/null",
			"-o", "PubkeyAuthentication=no", "-o", "PreferredAuthentications=password", "-o", "NumberOfPasswordPrompts=2"}}
	t.Cleanup(func() { c.Close() })
	return c, srv, kh
}

func TestOpenSSH(t *testing.T) {
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "s3cret"}}
	c, srv, kh := openssh(t, fp)
	ctx := context.Background()
	out, err := c.Test(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, runtimeUname(t)) {
		t.Errorf("Test: %q", out)
	}
	if k := fp.Kinds(); !slices.Equal(k, []string{"hostkey", "password"}) {
		t.Fatalf("prompts %v", k)
	}
	if p := fp.Prompts()[0]; p.Fingerprint != ssh.FingerprintSHA256(srv.HostKey) {
		t.Errorf("hostkey prompt fingerprint %q, want %q (text %q)", p.Fingerprint, ssh.FingerprintSHA256(srv.HostKey), p.Text)
	}
	if b, _ := os.ReadFile(kh); !bytes.Contains(b, []byte(strings.TrimSpace(string(ssh.MarshalAuthorizedKey(srv.HostKey)))[:40])) {
		t.Errorf("known_hosts not written by ssh after yes: %q", b)
	}

	dir := t.TempDir()
	want, _ := os.ReadFile(fixture)
	os.WriteFile(filepath.Join(dir, "basic binds.trc"), want, 0o640)
	os.Mkdir(filepath.Join(dir, "sub"), 0o755)
	ents, err := c.Ls(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(ents) != 2 || ents[0].Name != "basic binds.trc" || ents[0].Size != int64(len(want)) || ents[0].Path != filepath.Join(dir, "basic binds.trc") || !ents[1].Dir {
		t.Errorf("ls: %+v", ents)
	}
	var buf bytes.Buffer
	if err := c.Fetch(ctx, ents[0].Path, &buf, remote.FetchOptions{}); err != nil || !bytes.Equal(buf.Bytes(), want) {
		t.Fatalf("fetch: %d bytes, %v", buf.Len(), err)
	}
	buf.Reset()
	if err := c.Fetch(ctx, ents[0].Path, &buf, remote.FetchOptions{From: 1000, NoGzip: true}); err != nil || !bytes.Equal(buf.Bytes(), want[1000:]) {
		t.Fatalf("fetch from 1000: %d bytes, %v", buf.Len(), err)
	}
	// one authentication for all of it: the ControlMaster carries the rest
	if n := srv.Logins(); n != 1 {
		t.Errorf("%d logins, want 1 (multiplexed)", n)
	}
	if k := fp.Kinds(); len(k) != 2 {
		t.Errorf("asked again: %v", k)
	}
	c.Close()
	if _, err := c.Test(ctx); err != nil {
		t.Fatal(err)
	}
	if n := srv.Logins(); n != 2 {
		t.Errorf("%d logins after Close, want a new master", n)
	}
	if k := fp.Kinds(); !slices.Equal(k, []string{"hostkey", "password"}) {
		t.Errorf("after Close: prompts %v, want the password from the bridge's cache", k)
	}
}

// shortDir is a ControlMaster directory short enough for a socket path.
func shortDir(t *testing.T) string {
	d, err := os.MkdirTemp("/tmp", "mtkcm")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	return d
}

func runtimeUname(t *testing.T) string {
	b, err := exec.Command("uname", "-s").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(b))
}

func TestOpenSSHWrongPassword(t *testing.T) {
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "wrong"}}
	c, _, _ := openssh(t, fp)
	c.NoMultiplex = true
	_, err := c.Test(context.Background())
	if err == nil || !strings.Contains(err.Error(), "Permission denied") {
		t.Fatalf("wrong password: %v", err)
	}
	if k := fp.Kinds(); !slices.Equal(k, []string{"hostkey", "password", "password"}) {
		t.Errorf("prompts %v (NumberOfPasswordPrompts=2)", k)
	}
}

func TestOpenSSHFollowAndThroughput(t *testing.T) {
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "s3cret"}}
	c, srv, _ := openssh(t, fp)
	ctx := context.Background()
	p := filepath.Join(t.TempDir(), "live.trc")
	os.WriteFile(p, []byte("head\n"), 0o644)
	r, err := c.Follow(ctx, p, 0)
	if err != nil {
		t.Fatal(err)
	}
	head := make([]byte, 5)
	if _, err := io.ReadFull(r, head); err != nil || string(head) != "head\n" {
		t.Fatalf("follow head %q %v", head, err)
	}
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	start := time.Now()
	f.WriteString("WAIT #1\n")
	f.Close()
	line := make([]byte, 8)
	if _, err := io.ReadFull(r, line); err != nil || string(line) != "WAIT #1\n" {
		t.Fatalf("follow %q %v", line, err)
	}
	t.Logf("follow latency (OpenSSH, local tail -f): %s", time.Since(start).Round(time.Millisecond))
	start = time.Now()
	r.Close()
	if el := time.Since(start); el > time.Second {
		t.Errorf("Close took %s: the remote tail did not stop at the end of stdin", el)
	}
	time.Sleep(3500 * time.Millisecond)
	if l := srv.Lingered(); len(l) > 0 {
		t.Errorf("remote processes outlived the session: %q", l)
	}

	// the whole fetch path, gzip and plain, on an 8 MB trace-like file (the speed is logged, not checked:
	// REMOTE.md's figures were measured with 64 MB)
	big := filepath.Join(t.TempDir(), "big.trc")
	var src bytes.Buffer
	for i := 0; src.Len() < 8<<20; i++ {
		src.WriteString("WAIT #140055553: nam='db file sequential read' ela= 123 file#=7 block#=")
		src.WriteString(itoa(int64(i * 7919 % 1000003)))
		src.WriteString(" blocks=1 obj#=73181 tim=12345678901234\n")
	}
	os.WriteFile(big, src.Bytes(), 0o644)
	sum := sha256.Sum256(src.Bytes())
	for _, noGzip := range []bool{false, true} {
		h := sha256.New()
		start := time.Now()
		if err := c.Fetch(ctx, big, h, remote.FetchOptions{NoGzip: noGzip}); err != nil {
			t.Fatal(err)
		}
		el := time.Since(start)
		if !bytes.Equal(h.Sum(nil), sum[:]) {
			t.Errorf("sha256 differs (noGzip %v)", noGzip)
		}
		t.Logf("fetch %d MB, OpenSSH over loopback, gzip=%v: %s, %.0f MB/s", src.Len()>>20, !noGzip, el.Round(time.Millisecond), float64(src.Len())/1e6/el.Seconds())
	}
}

// slowPrompter answers like fp after waiting: a user typing a password.
type slowPrompter struct {
	fp remote.Prompter
	d  time.Duration
}

func (s slowPrompter) Ask(ctx context.Context, p remote.Prompt) (string, error) {
	select {
	case <-time.After(s.d):
	case <-ctx.Done():
		return "", ctx.Err()
	}
	return s.fp.Ask(ctx, p)
}

// ConnectTimeout bounds the TCP connection and the banner, not the questions
// ssh asks afterwards: a user may take longer than the timeout to accept a host
// key or type a password (measured with OpenSSH 10.6; other versions are not
// verified).
func TestConnectTimeoutLeavesPrompts(t *testing.T) {
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "s3cret"}}
	c, _, _ := openssh(t, slowPrompter{fp, 1600 * time.Millisecond})
	c.NoMultiplex = true
	c.ConnectTimeout = time.Second
	start := time.Now()
	out, err := c.Test(context.Background())
	if err != nil {
		t.Fatalf("Test with ConnectTimeout=1 and two answers of 1.6 s: %v", err)
	}
	t.Logf("opened after %s (%q): ConnectTimeout=1 did not cut the prompts", time.Since(start).Round(100*time.Millisecond), out)
	if len(fp.Kinds()) != 2 {
		t.Errorf("prompts %v", fp.Kinds())
	}
}

// Through a proxy ConnectTimeout also covers the wait for the banner, which
// includes whatever the proxy's own ssh is asking (a bastion's OTP): a run that
// takes longer than the timeout fails as "timed out during banner exchange",
// which is not an unreachable host. That is why the default timeout is left out
// for a host the configuration proxies, and why this text is not Unreachable.
func TestProxyCommandVsConnectTimeout(t *testing.T) {
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "s3cret"}}
	c, srv, _ := openssh(t, fp)
	c.NoMultiplex = true
	proxy := "ProxyCommand=sh -c 'sleep 2; exec nc " + srv.Host + " " + strconv.Itoa(srv.Port) + "'"
	c.Args = append(c.Args, "-o", proxy)
	c.ConnectTimeout = time.Second // explicit: used as it is
	_, err := c.Test(context.Background())
	var e *Error
	if !errors.As(err, &e) || !strings.Contains(e.Stderr, "timed out during banner exchange") {
		t.Fatalf("a proxy slower than ConnectTimeout: %v", err)
	}
	if remote.Unreachable(err) {
		t.Errorf("a banner exchange that timed out is not an unreachable host: %v", err)
	}
	// the default leaves the proxied host's own timeout alone (and asks `ssh -G` once)
	c.ConnectTimeout = 0
	if o := c.connectTimeoutOpts(); o != nil {
		t.Errorf("proxied host: %v, want no ConnectTimeout", o)
	}
	if _, err := c.Test(context.Background()); err != nil {
		t.Errorf("proxied host with the default: %v", err)
	}
}

func TestConnectTimeoutOpts(t *testing.T) {
	if _, _, err := Locate(); err != nil {
		t.Skip("no OpenSSH client:", err)
	}
	cases := []struct {
		name    string
		timeout time.Duration
		args    []string
		want    []string
	}{
		{"plain host: the default", 0, []string{"-F", "/dev/null"}, []string{"-o", "ConnectTimeout=10"}},
		{"set in the client", 3 * time.Second, []string{"-F", "/dev/null"}, []string{"-o", "ConnectTimeout=3"}},
		{"never", -1, []string{"-F", "/dev/null"}, nil},
		{"configured by the user", 0, []string{"-F", "/dev/null", "-o", "ConnectTimeout=30"}, nil},
		{"ProxyJump", 0, []string{"-F", "/dev/null", "-o", "ProxyJump=bastion"}, nil},
		{"ProxyCommand", 0, []string{"-F", "/dev/null", "-o", "ProxyCommand=nc %h %p"}, nil},
	}
	for _, tc := range cases {
		c := &Client{Target: remote.Target{Host: "db.example.invalid", User: "oracle"}, ConnectTimeout: tc.timeout, Args: tc.args}
		if got := c.connectTimeoutOpts(); !slices.Equal(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
	for g, want := range map[string]bool{
		"connecttimeout none\n":                  false,
		"connecttimeout 0\nproxyjump none\n":     false,
		"user x\nconnecttimeout 30\n":            true,
		"proxyjump bastion\nconnecttimeout none": true,
		"proxycommand nc %h %p\n":                true,
		"":                                       false,
	} {
		if ownTimeout(g) != want {
			t.Errorf("ownTimeout(%q) != %v", g, want)
		}
	}
}

// remote.Unreachable on what the system's ssh and sftp really print for a host
// that is away (the text is the one the table of remote's tests holds), and not
// for hosts that answered.
func TestOpenSSHUnreachable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ControlMaster and setsid paths are tested on Unix")
	}
	sshBin, sftpBin, err := Locate()
	if err != nil {
		t.Skip("no OpenSSH client:", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dead := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	b, err := StartBridge(&remote.FakePrompter{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	mk := func(host string, port int) *Client {
		return &Client{Target: remote.Target{Host: host, Port: port, User: "oracle"}, SSH: sshBin, SFTP: sftpBin, Askpass: b.Env("c1"), NoMultiplex: true,
			Args: []string{"-F", "/dev/null", "-o", "UserKnownHostsFile=/dev/null"}}
	}
	ctx := context.Background()
	for name, c := range map[string]*Client{"a closed port": mk("127.0.0.1", dead), "a name that does not resolve": mk("nosuchhost.invalid", 22)} {
		_, err := c.Test(ctx) // ssh
		var e *Error
		if !errors.As(err, &e) || e.Code != 255 || !remote.Unreachable(err) {
			t.Errorf("%s, ssh: %v", name, err)
		}
		_, err = c.Ls(ctx, "/tmp") // sftp
		if !errors.As(err, &e) || e.Code != 255 || !remote.Unreachable(err) {
			t.Errorf("%s, sftp: %v", name, err)
		}
		t.Logf("%s: %v", name, err)
		if errors.Is(err, ErrAskpassIgnored) {
			t.Errorf("%s: taken for the askpass failure", name)
		}
	}
	// a host that answers and refuses the login
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "wrong"}}
	c, _, _ := openssh(t, fp)
	c.NoMultiplex = true
	if _, err := c.Test(ctx); err == nil || remote.Unreachable(err) {
		t.Errorf("a refused login: %v", err)
	}
	fp2 := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "no"}}
	c2, _, _ := openssh(t, fp2)
	c2.NoMultiplex = true
	if _, err := c2.Test(ctx); err == nil || remote.Unreachable(err) {
		t.Errorf("a host key that was not accepted: %v", err)
	}
}
