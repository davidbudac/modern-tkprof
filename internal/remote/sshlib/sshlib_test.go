package sshlib

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

const fixture = "../../../testdata/traces/19c/basic_binds.trc"

func client(t *testing.T, srv *sshtest.Server, home string, fp remote.Prompter) *Client {
	t.Helper()
	t.Setenv("SSH_AUTH_SOCK", "")
	c := New(Options{Target: remote.Target{Host: srv.Host, Port: srv.Port, User: "oracle"}, Prompter: fp, Conn: "c9", Home: home,
		PollInterval: 50 * time.Millisecond})
	t.Cleanup(func() { c.Close() })
	return c
}

func TestPasswordAndHostKey(t *testing.T) {
	srv := sshtest.Start(t, sshtest.Options{User: "oracle", Password: "pw"})
	home := t.TempDir()
	fp := &remote.FakePrompter{Answers: []string{"yes", "pw"}}
	c := client(t, srv, home, fp)
	ctx := context.Background()
	out, err := c.Test(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "SSH-2.0-Go") {
		t.Errorf("Test: %q", out)
	}
	ps := fp.Prompts()
	if len(ps) != 2 || ps[0].Kind != remote.KindHostKey || ps[1].Kind != remote.KindPassword {
		t.Fatalf("prompts %+v", ps)
	}
	fpr := ssh.FingerprintSHA256(srv.HostKey)
	if ps[0].Fingerprint != fpr || !strings.Contains(ps[0].Text, fpr) || ps[0].Connection != "c9" || !ps[0].Echo {
		t.Errorf("hostkey prompt %+v", ps[0])
	}
	if ps[1].Text != "oracle@127.0.0.1's password: " || ps[1].Echo {
		t.Errorf("password prompt %+v", ps[1])
	}
	kh, err := os.ReadFile(filepath.Join(home, ".ssh", "known_hosts"))
	if err != nil {
		t.Fatal(err)
	}
	if want := "[127.0.0.1]:"; !strings.HasPrefix(string(kh), want) || !strings.Contains(string(kh), "ssh-ed25519 ") {
		t.Errorf("known_hosts %q", kh)
	}
	// a dropped connection is redialled with the cached password
	srv.DropConnections()
	time.Sleep(50 * time.Millisecond)
	if _, err := c.Test(ctx); err != nil {
		t.Fatal(err)
	}
	if n := len(fp.Prompts()); n != 2 || srv.Logins() != 2 {
		t.Errorf("redial: %d prompts, %d logins", n, srv.Logins())
	}
	// a new client: the host is known now; Close forgot the password
	c.Close()
	fp2 := &remote.FakePrompter{Answers: []string{"wrong", "pw"}}
	c2 := client(t, srv, home, fp2)
	if _, err := c2.Test(ctx); err != nil {
		t.Fatal(err)
	}
	if k := fp2.Kinds(); !slices.Equal(k, []string{"password", "password"}) {
		t.Errorf("known host, wrong then right password: %v", k)
	}
}

func TestHostKeyRejectedAndChanged(t *testing.T) {
	srv := sshtest.Start(t, sshtest.Options{Password: "pw"})
	home := t.TempDir()
	c := client(t, srv, home, &remote.FakePrompter{Answers: []string{"no"}})
	if _, err := c.Test(context.Background()); !errors.Is(err, ErrHostKeyRejected) {
		t.Fatalf("rejected: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, ".ssh", "known_hosts")); !os.IsNotExist(err) {
		t.Errorf("known_hosts written after no: %v", err)
	}
	// known_hosts holds another key for this host
	other, _, _ := ed25519.GenerateKey(rand.Reader)
	ok, _ := ssh.NewPublicKey(other)
	os.MkdirAll(filepath.Join(home, ".ssh"), 0o700)
	if err := appendKnownHost(filepath.Join(home, ".ssh", "known_hosts"), "[127.0.0.1]:"+itoa(srv.Port), ok); err != nil {
		t.Fatal(err)
	}
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"}}
	c = client(t, srv, home, fp)
	_, err := c.Test(context.Background())
	if err == nil || !strings.Contains(err.Error(), "has changed") || len(fp.Prompts()) != 0 {
		t.Errorf("changed key: %v, prompts %v", err, fp.Kinds())
	}
}

func itoa(n int) string { return strconv.Itoa(n) }

// writeKey writes an ed25519 key (with a passphrase when pass != "") as
// <home>/.ssh/id_ed25519.
func writeKey(t *testing.T, home, pass string) ssh.PublicKey {
	t.Helper()
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	var blk *pem.Block
	var err error
	if pass == "" {
		blk, err = ssh.MarshalPrivateKey(priv, "test")
	} else {
		blk, err = ssh.MarshalPrivateKeyWithPassphrase(priv, "test", []byte(pass))
	}
	if err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(filepath.Join(home, ".ssh"), 0o700)
	if err := os.WriteFile(filepath.Join(home, ".ssh", "id_ed25519"), pem.EncodeToMemory(blk), 0o600); err != nil {
		t.Fatal(err)
	}
	pub, _ := ssh.NewPublicKey(priv.Public())
	return pub
}

func TestKeyWithPassphrase(t *testing.T) {
	home := t.TempDir()
	pub := writeKey(t, home, "open sesame")
	srv := sshtest.Start(t, sshtest.Options{Keys: []ssh.PublicKey{pub}})
	fp := &remote.FakePrompter{Answers: []string{"yes", "wrong", "open sesame"}}
	c := client(t, srv, home, fp)
	if _, err := c.Test(context.Background()); err != nil {
		t.Fatal(err)
	}
	if k := fp.Kinds(); !slices.Equal(k, []string{"hostkey", "passphrase", "passphrase"}) {
		t.Errorf("prompts %v", k)
	}
	if p := fp.Prompts()[1]; !strings.Contains(p.Text, "Enter passphrase for key '"+home+"/.ssh/id_ed25519'") {
		t.Errorf("passphrase prompt %q", p.Text)
	}
	// the key is not asked for when the server does not take it
	srv2 := sshtest.Start(t, sshtest.Options{Password: "pw"})
	fp2 := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"}}
	c2 := client(t, srv2, home, fp2)
	if _, err := c2.Test(context.Background()); err != nil {
		t.Fatal(err)
	}
	if k := fp2.Kinds(); !slices.Equal(k, []string{"hostkey", "password"}) {
		t.Errorf("unaccepted key: prompts %v", k)
	}
}

func TestPlainKeyAndAgent(t *testing.T) {
	home := t.TempDir()
	pub := writeKey(t, home, "")
	srv := sshtest.Start(t, sshtest.Options{Keys: []ssh.PublicKey{pub}})
	fp := &remote.FakePrompter{Answers: []string{"yes"}}
	c := client(t, srv, home, fp)
	if _, err := c.Test(context.Background()); err != nil {
		t.Fatal(err)
	}
	if k := fp.Kinds(); !slices.Equal(k, []string{"hostkey"}) {
		t.Errorf("plain key: prompts %v", k)
	}
	if runtime.GOOS == "windows" {
		return
	}
	// an agent holding a key the files do not have
	_, apriv, _ := ed25519.GenerateKey(rand.Reader)
	apub, _ := ssh.NewPublicKey(apriv.Public())
	kr := agent.NewKeyring()
	kr.Add(agent.AddedKey{PrivateKey: apriv})
	sock := filepath.Join(t.TempDir(), "agent.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Skip("no unix sockets:", err)
	}
	defer ln.Close()
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go agent.ServeAgent(kr, conn)
		}
	}()
	srv2 := sshtest.Start(t, sshtest.Options{Keys: []ssh.PublicKey{apub}})
	fp2 := &remote.FakePrompter{Answers: []string{"yes"}}
	c2 := client(t, srv2, home, fp2)
	t.Setenv("SSH_AUTH_SOCK", sock)
	if _, err := c2.Test(context.Background()); err != nil {
		t.Fatal(err)
	}
	if k := fp2.Kinds(); !slices.Equal(k, []string{"hostkey"}) {
		t.Errorf("agent: prompts %v", k)
	}
}

func TestKeyboardInteractive(t *testing.T) {
	srv := sshtest.Start(t, sshtest.Options{KeyboardInteractive: []sshtest.KIQuestion{
		{Q: "Password: ", Answer: "pw"}, {Q: "Verification code: ", Echo: true, Answer: "123456"}}})
	fp := &remote.FakePrompter{Answers: []string{"yes", "pw", "123456"}}
	c := client(t, srv, t.TempDir(), fp)
	if _, err := c.Test(context.Background()); err != nil {
		t.Fatal(err)
	}
	ps := fp.Prompts()
	if k := fp.Kinds(); !slices.Equal(k, []string{"hostkey", "password", "otp"}) {
		t.Fatalf("prompts %v", k)
	}
	if ps[2].Text != "Verification code: " || !ps[2].Echo || ps[1].Echo {
		t.Errorf("KI prompts %+v", ps)
	}
	// redial: the password is cached, the code is not
	srv.DropConnections()
	time.Sleep(50 * time.Millisecond)
	fp.SetAnswers("123456")
	if _, err := c.Test(context.Background()); err != nil {
		t.Fatal(err)
	}
	if k := fp.Kinds(); !slices.Equal(k, []string{"hostkey", "password", "otp", "otp"}) {
		t.Errorf("redial prompts %v", k)
	}
}

func TestPromptCancelled(t *testing.T) {
	srv := sshtest.Start(t, sshtest.Options{Password: "pw"})
	c := client(t, srv, t.TempDir(), &remote.FakePrompter{Answers: []string{"yes"}, Err: nil})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := c.Test(ctx); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
}

func TestOps(t *testing.T) {
	base := sshtest.HostDir(t)
	os.MkdirAll(path.Join(base, "diag/rdbms/cdb1/cdb1/trace"), 0o755)
	srv := sshtest.Start(t, sshtest.Options{Env: []string{"ORACLE_BASE=" + base}})
	c := client(t, srv, t.TempDir(), &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes"}})
	ctx := context.Background()

	dirs, err := c.Diag(ctx)
	if err != nil || len(dirs) == 0 || dirs[0] != sshtest.ShellPath(base+"/diag/rdbms/cdb1/cdb1/trace") {
		t.Errorf("diag %v %v", dirs, err)
	}

	dir := sshtest.HostDir(t)
	want, _ := os.ReadFile(fixture)
	p := path.Join(dir, "basic binds.trc")
	os.WriteFile(p, want, 0o640)
	os.Mkdir(filepath.Join(dir, "sub"), 0o750)
	links := 1
	if err := os.Symlink("basic binds.trc", path.Join(dir, "link.trc")); err != nil {
		if runtime.GOOS != "windows" { // where it needs a privilege
			t.Fatal(err)
		}
		links = 0
	}
	os.WriteFile(filepath.Join(dir, ".hidden"), nil, 0o600)
	ents, err := c.Ls(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(ents) != 2+links {
		t.Fatalf("ls %+v", ents)
	}
	fileMode, dirMode := "-rw-r-----", "drwxr-x---"
	byName := map[string]remote.Entry{}
	for _, e := range ents {
		if runtime.GOOS == "windows" { // no such permissions: only the type
			fileMode, dirMode, e.Mode = "-", "d", e.Mode[:1]
		}
		byName[e.Name] = e
	}
	if e := byName["basic binds.trc"]; e.Size != int64(len(want)) || e.Mode != fileMode || e.Path != p || e.Dir || e.Link {
		t.Errorf("file %+v", e)
	}
	if e := byName["sub"]; !e.Dir || e.Mode != dirMode {
		t.Errorf("dir %+v", e)
	}
	if e := byName["link.trc"]; links > 0 && (!e.Link || e.Mode[0] != 'l') {
		t.Errorf("link %+v", e)
	}
	if one, err := c.Ls(ctx, p); err != nil || len(one) != 1 || one[0].Path != p {
		t.Errorf("ls of a file: %+v %v", one, err)
	}
	if _, err := c.Ls(ctx, "/no/such"); err == nil {
		t.Errorf("ls of a missing dir")
	}

	for _, from := range []int64{0, 777, int64(len(want))} {
		var buf bytes.Buffer
		var last int64 = -1
		if err := c.Fetch(ctx, p, &buf, remote.FetchOptions{From: from, Progress: func(x int64) { last = x }}); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(buf.Bytes(), want[from:]) {
			t.Errorf("fetch from %d: %d bytes", from, buf.Len())
		}
		if from < int64(len(want)) && last != int64(len(want)) {
			t.Errorf("progress %d", last)
		}
	}
	cctx, cancel := context.WithCancel(ctx)
	err = c.Fetch(cctx, p, io.Discard, remote.FetchOptions{Progress: func(int64) { cancel() }})
	if !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled fetch: %v", err)
	}
	if err := c.Fetch(ctx, "/no/such.trc", io.Discard, remote.FetchOptions{}); err == nil {
		t.Errorf("fetch of a missing file")
	}

	// follow
	live := path.Join(dir, "live.trc")
	os.WriteFile(live, []byte("0123456789"), 0o644)
	r, err := c.Follow(ctx, live, 3)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]byte, 7)
	if _, err := io.ReadFull(r, got); err != nil || string(got) != "3456789" {
		t.Fatalf("follow %q %v", got, err)
	}
	f, _ := os.OpenFile(live, os.O_APPEND|os.O_WRONLY, 0)
	start := time.Now()
	f.WriteString("abc")
	f.Close()
	got = make([]byte, 3)
	if _, err := io.ReadFull(r, got); err != nil || string(got) != "abc" {
		t.Fatalf("follow append %q %v", got, err)
	}
	t.Logf("follow latency (sftp poll 50 ms): %s", time.Since(start).Round(time.Millisecond))
	r.Close()
	if _, err := r.Read(got); err == nil {
		t.Errorf("read after close")
	}
	// a truncated file ends the stream
	r, _ = c.Follow(ctx, live, 13)
	os.WriteFile(live, []byte("x"), 0o644)
	if _, err := io.ReadAll(r); err == nil || !strings.Contains(err.Error(), "shrank") {
		t.Errorf("truncated: %v", err)
	}
}

func TestThroughput(t *testing.T) {
	if testing.Short() {
		t.Skip("short")
	}
	srv := sshtest.Start(t, sshtest.Options{})
	c := client(t, srv, t.TempDir(), &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes"}})
	p := filepath.Join(t.TempDir(), "big.trc")
	line := []byte("WAIT #140055553: nam='db file sequential read' ela= 123 file#=7 block#=4711 blocks=1 obj#=73181 tim=12345678901234\n")
	if err := os.WriteFile(p, bytes.Repeat(line, (64<<20)/len(line)), 0o644); err != nil {
		t.Fatal(err)
	}
	fi, _ := os.Stat(p)
	start := time.Now()
	var n countWriter
	if err := c.Fetch(context.Background(), p, &n, remote.FetchOptions{}); err != nil {
		t.Fatal(err)
	}
	el := time.Since(start)
	if int64(n) != fi.Size() {
		t.Fatalf("fetched %d of %d", n, fi.Size())
	}
	t.Logf("fetch 64 MB, sshlib (x/crypto + pkg/sftp) over loopback: %s, %.0f MB/s", el.Round(time.Millisecond), float64(n)/1e6/el.Seconds())
}

type countWriter int64

func (c *countWriter) Write(p []byte) (int, error) { *c += countWriter(len(p)); return len(p), nil }

func TestReadConfig(t *testing.T) {
	cfg := `# comment
User global
Host dbmint
  HostName 192.168.56.10
  Port 2200
  IdentityFile ~/.ssh/lab_key
Host *.example.com !bad.example.com
  User ops
  IdentityFile "/keys/ex key"
Host *
  User fallback
  Port 2222
  IdentityFile %d/.ssh/id_%r
Match host foo
  User matched
`
	for alias, want := range map[string]hostConfig{
		"dbmint":          {HostName: "192.168.56.10", User: "global", Port: 2200, IdentityFile: []string{"~/.ssh/lab_key", "%d/.ssh/id_%r"}},
		"a.example.com":   {User: "global", Port: 2222, IdentityFile: []string{"/keys/ex key", "%d/.ssh/id_%r"}},
		"bad.example.com": {User: "global", Port: 2222, IdentityFile: []string{"%d/.ssh/id_%r"}},
	} {
		got := readConfig(strings.NewReader(cfg), alias)
		if got.HostName != want.HostName || got.User != want.User || got.Port != want.Port || !slices.Equal(got.IdentityFile, want.IdentityFile) {
			t.Errorf("%s: %+v, want %+v", alias, got, want)
		}
	}
	if got := readConfig(strings.NewReader("Host=x\nPort = 7\nUser=u\n"), "x"); got.Port != 7 || got.User != "u" {
		t.Errorf("= syntax: %+v", got)
	}
	home := "/home/me"
	if runtime.GOOS == "windows" {
		home = "C:/Users/me"
	}
	if p := expand("%d/.ssh/id_%r", home, "me", "h", "oracle", 22); p != home+"/.ssh/id_oracle" {
		t.Errorf("expand %q", p)
	}
	if p := expand("lab_key", home, "me", "h", "oracle", 22); p != filepath.Join(home, ".ssh", "lab_key") {
		t.Errorf("expand relative %q", p)
	}
}

func TestConfigApplied(t *testing.T) {
	srv := sshtest.Start(t, sshtest.Options{User: "cfguser", Password: "pw"})
	home := t.TempDir()
	os.MkdirAll(filepath.Join(home, ".ssh"), 0o700)
	os.WriteFile(filepath.Join(home, ".ssh", "config"), []byte("Host lab\n  HostName 127.0.0.1\n  Port "+itoa(srv.Port)+"\n  User cfguser\n"), 0o600)
	t.Setenv("SSH_AUTH_SOCK", "")
	fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"}}
	c := New(Options{Target: remote.Target{Host: "lab"}, Prompter: fp, Home: home})
	defer c.Close()
	if _, err := c.Test(context.Background()); err != nil {
		t.Fatal(err)
	}
	if p := fp.Prompts()[1].Text; p != "cfguser@127.0.0.1's password: " {
		t.Errorf("password prompt %q", p)
	}
}

// TestCloseDuringPrompt: Close does not wait for a prompt the user has not answered.
func TestCloseDuringPrompt(t *testing.T) {
	srv := sshtest.Start(t, sshtest.Options{Password: "pw"})
	block := &blockingPrompter{asked: make(chan struct{}, 1)}
	c := client(t, srv, t.TempDir(), block)
	done := make(chan error, 1)
	go func() { _, err := c.Test(context.Background()); done <- err }()
	<-block.asked
	start := time.Now()
	c.Close()
	if err := <-done; !errors.Is(err, context.Canceled) || time.Since(start) > time.Second {
		t.Errorf("Test after Close: %v (%s)", err, time.Since(start))
	}
}

type blockingPrompter struct{ asked chan struct{} }

func (b *blockingPrompter) Ask(ctx context.Context, p remote.Prompt) (string, error) {
	b.asked <- struct{}{}
	<-ctx.Done()
	return "", ctx.Err()
}

// freePort is a loopback port nothing listens on.
func freePort(t *testing.T) (string, int) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return "127.0.0.1", ln.Addr().(*net.TCPAddr).Port
}

// remote.Unreachable on the errors this transport really produces: the dial
// errors of a host that is away, and the errors of a host that answered.
func TestUnreachableErrors(t *testing.T) {
	home := t.TempDir()
	mk := func(t *testing.T, tg remote.Target, fp remote.Prompter) *Client {
		t.Helper()
		t.Setenv("SSH_AUTH_SOCK", "")
		c := New(Options{Target: tg, Prompter: fp, Conn: "c9", Home: home, Timeout: 2 * time.Second})
		t.Cleanup(func() { c.Close() })
		return c
	}
	ctx := context.Background()
	check := func(name string, err error, want bool) {
		t.Helper()
		if err == nil {
			t.Errorf("%s: no error", name)
			return
		}
		if got := remote.Unreachable(err); got != want {
			t.Errorf("%s: Unreachable(%q) = %v, want %v", name, err, got, want)
		}
	}

	host, port := freePort(t)
	_, err := mk(t, remote.Target{Host: host, Port: port, User: "u"}, nil).Test(ctx)
	check("connection refused", err, true)
	var nl error
	_, nl = mk(t, remote.Target{Host: "nosuchhost.invalid", Port: 22, User: "u"}, nil).Ls(ctx, "/")
	check("no such host", nl, true)
	_, err = remote.Stat(ctx, mk(t, remote.Target{Host: host, Port: port, User: "u"}, nil), "/u01/x.trc")
	check("through remote.Stat", remote.WithPath("/u01/x.trc", err), true)

	cctx, cancel := context.WithCancel(ctx)
	cancel()
	_, err = mk(t, remote.Target{Host: host, Port: port, User: "u"}, nil).Test(cctx)
	check("a cancelled job", err, false)

	// a host that answered
	srv := sshtest.Start(t, sshtest.Options{User: "oracle", Password: "pw"})
	tg := remote.Target{Host: srv.Host, Port: srv.Port, User: "oracle"}
	_, err = mk(t, tg, &remote.FakePrompter{Answers: []string{"yes", "wrong", "wrong", "wrong"}}).Test(ctx)
	check("a wrong password", err, false)
	_, err = mk(t, tg, &remote.FakePrompter{Answers: []string{"no"}}).Test(ctx)
	check("a host key that was not accepted", err, false)
	_, err = mk(t, tg, &remote.FakePrompter{Err: errors.New("cancelled")}).Test(ctx)
	check("a prompt that was cancelled", err, false)
	c := mk(t, tg, &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"}})
	_, err = remote.Stat(ctx, c, path.Join(sshtest.HostDir(t), "gone.trc"))
	check("a file that is gone", err, false)
	_, err = remote.Stat(ctx, c, sshtest.HostDir(t))
	check("a directory", err, false)
	if err := c.Fetch(ctx, path.Join(sshtest.HostDir(t), "gone.trc"), io.Discard, remote.FetchOptions{}); err == nil || remote.Unreachable(err) {
		t.Errorf("fetch of a missing file: %v", err)
	}
	// the host goes away after the connection was made: the next call redials, and the dial is refused
	if _, err := c.Test(ctx); err != nil {
		t.Fatal(err)
	}
	srv.Close()
	time.Sleep(50 * time.Millisecond)
	_, err = c.Test(ctx)
	check("the host went away", err, true)
}

// TestHostGoneAtOnce: the host goes away and the next call comes at once, before the client has
// noticed that its connection ended (TestUnreachableErrors waits 50 ms): the session it opens on the dead
// connection fails, and the call redials, so the error is the refused dial, not the dead
// connection's "unexpected packet in response to channel open".
func TestHostGoneAtOnce(t *testing.T) {
	ctx := context.Background()
	for i := 0; i < 20; i++ {
		srv := sshtest.Start(t, sshtest.Options{Password: "pw"})
		c := client(t, srv, t.TempDir(), &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"}})
		if _, err := c.Test(ctx); err != nil {
			t.Fatal(err)
		}
		srv.Close()
		if _, err := c.Test(ctx); err == nil || !remote.Unreachable(err) {
			t.Fatalf("try %d: %v, want the host unreachable", i, err)
		}
		c.Close()
	}
}

// Callers that wait for a dial that fails get its failure: a restored
// workspace with the host away must not wait for the connect timeout once per tab.
func TestDialFailureIsShared(t *testing.T) {
	t.Setenv("SSH_AUTH_SOCK", "")
	// 192.0.2.1 (TEST-NET-1) is not routed: the dial times out where packets are dropped
	const timeout = 600 * time.Millisecond
	c := New(Options{Target: remote.Target{Host: "192.0.2.1", Port: 22, User: "u"}, Home: t.TempDir(), Timeout: timeout})
	t.Cleanup(func() { c.Close() })
	start := time.Now()
	if _, err := c.Test(context.Background()); err == nil {
		t.Fatal("dialled 192.0.2.1")
	}
	if one := time.Since(start); one < timeout/2 {
		t.Skipf("this network answers %s at once (%v), so there is no slow dial to share", "192.0.2.1", one.Round(time.Millisecond))
	}
	var wg sync.WaitGroup
	errs := make([]error, 4)
	start = time.Now()
	for i := range errs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = c.Test(context.Background())
		}()
	}
	wg.Wait()
	el := time.Since(start)
	for i, err := range errs {
		if err == nil || !remote.Unreachable(err) {
			t.Errorf("call %d: %v", i, err)
		}
	}
	if el > timeout*2 {
		t.Errorf("4 callers took %s: each waited for its own %s dial", el.Round(time.Millisecond), timeout)
	}
	// the sharing is for callers that were waiting: a later call dials again
	start = time.Now()
	if _, err := c.Test(context.Background()); err == nil || time.Since(start) < timeout/2 {
		t.Errorf("a later call did not dial: %v after %s", err, time.Since(start).Round(time.Millisecond))
	}
}

// TestRangedFetchWire is the proof behind the peek of remote files: a read
// with a Length moves the range and not the file. It counts the bytes the
// server sends and receives (SSH packets, both directions) around reads of
// io_waits.trc and of a large file, at offsets that are not a multiple of
// anything, at the end of the file and past it, and checks the bytes read.
func TestRangedFetchWire(t *testing.T) {
	srv := sshtest.Start(t, sshtest.Options{})
	c := client(t, srv, t.TempDir(), &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes"}})
	for _, f := range []struct{ name, path string }{
		{"io_waits.trc", sshtest.Fixture("traces/19c/io_waits.trc")},
		{"large file", sshtest.BigTrace(t)},
	} {
		t.Run(f.name, func(t *testing.T) {
			rs := sshtest.ProveRanges(t, c, srv, f.path)
			t.Logf("lib, %s (%d bytes):\n%s", f.name, mustSize(t, f.path), sshtest.FormatRanges(rs))
		})
	}
	// the counter counts: a whole-file read of the same file moves the file
	p := sshtest.Fixture("traces/19c/io_waits.trc")
	in0, out0 := srv.Traffic()
	if err := c.Fetch(context.Background(), p, io.Discard, remote.FetchOptions{}); err != nil {
		t.Fatal(err)
	}
	in1, out1 := srv.Traffic()
	if moved := (in1 - in0) + (out1 - out0); moved < mustSize(t, p) {
		t.Errorf("a whole fetch of %d bytes moved %d on the wire: the counter is not counting", mustSize(t, p), moved)
	}
}

func mustSize(t *testing.T, p string) int64 {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Size()
}

// A ranged read that is cancelled stops, and a missing file is an error.
func TestRangedFetchErrors(t *testing.T) {
	srv := sshtest.Start(t, sshtest.Options{})
	c := client(t, srv, t.TempDir(), &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes"}})
	ctx := context.Background()
	if err := c.Fetch(ctx, "/no/such/file.trc", io.Discard, remote.FetchOptions{From: 10, Length: 100}); err == nil {
		t.Error("a ranged read of a missing file succeeded")
	}
	cctx, cancel := context.WithCancel(ctx)
	err := c.Fetch(cctx, sshtest.BigTrace(t), io.Discard, remote.FetchOptions{Length: 4 << 20, Progress: func(int64) { cancel() }})
	if !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled ranged fetch: %v", err)
	}
}
