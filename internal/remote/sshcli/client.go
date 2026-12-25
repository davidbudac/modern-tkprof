// Package sshcli reaches a host with the system's OpenSSH binaries (ssh,
// sftp) run as subprocesses: ~/.ssh/config, bastions, agents and MFA work as
// in the user's terminal. Credentials go through SSH_ASKPASS (this mtkprof
// binary, RunAskpass) to the engine's prompts (docs/PLAN-DESKTOP.md § 6,
// docs/REMOTE.md).
//
// Remote commands are POSIX sh run through `sh -c '...'` (the login shell
// may be csh), single-quoted (remote.ShQuote), and limited to what AIX,
// Solaris and Linux all have:
//
//   - tail -c +N -- FILE (byte offset, 1-based, no size suffixes) and
//     tail -c +N -f -- FILE; never GNU's --follow, --bytes or -F.
//   - gzip -1 -c only (no --fast, no -k); its presence is probed with
//     `command -v gzip`, which a pre-POSIX Bourne shell (Solaris 10's
//     /bin/sh) lacks: the probe then fails and the fetch is uncompressed.
//   - [ -r FILE ], [ -d DIR ], for/do/done, backquotes instead of $(...).
//
// Listing runs one `ls` on the host (remote.LsScript, read by
// remote.ParseLsOutput; the SFTP server's listing of a big directory is slow)
// and falls back to sftp's own `ls -ln` (formatted by the client, the same on
// every server OS) when the host does not run commands for us.
package sshcli

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
)

// ErrAskpassIgnored: ssh failed asking for a credential without running
// SSH_ASKPASS (Windows 11's ssh.exe is reported to ignore it,
// Win32-OpenSSH #2115). The caller switches the connection to the library
// transport (sshlib).
var ErrAskpassIgnored = errors.New("ssh did not use SSH_ASKPASS")

// Locate finds ssh and sftp on PATH (Windows: also
// %SystemRoot%\System32\OpenSSH).
func Locate() (sshPath, sftpPath string, err error) {
	find := func(name string) (string, error) {
		p, err := exec.LookPath(name)
		if err == nil {
			return p, nil
		}
		if runtime.GOOS == "windows" {
			if root := os.Getenv("SystemRoot"); root != "" {
				p := filepath.Join(root, "System32", "OpenSSH", name+".exe")
				if _, serr := os.Stat(p); serr == nil {
					return p, nil
				}
			}
		}
		return "", err
	}
	if sshPath, err = find("ssh"); err != nil {
		return "", "", err
	}
	if sftpPath, err = find("sftp"); err != nil {
		return "", "", err
	}
	return sshPath, sftpPath, nil
}

// AskpassEnv is how the spawned ssh reaches the prompts.
type AskpassEnv struct {
	Program string // SSH_ASKPASS: the mtkprof binary ("" = os.Executable())
	Engine  string // host:port serving POST /engine/askpass (the engine or a Bridge)
	Token   string // its bearer token
	Conn    string // the connection id prompts carry
}

// Client runs ssh and sftp for one target. Safe for concurrent use.
type Client struct {
	Target  remote.Target
	SSH     string // ssh binary ("" = Locate)
	SFTP    string // sftp binary ("" = Locate)
	Askpass AskpassEnv
	// Args are extra options put before the destination (tests: -F
	// /dev/null, -o UserKnownHostsFile=...).
	Args []string
	// NoMultiplex disables ControlMaster connection sharing (default on
	// where OpenSSH has it: one authentication, so one password or OTP
	// prompt, per connection instead of per command).
	NoMultiplex bool
	// ControlDir holds the ControlMaster sockets ("" = /tmp/mtkprof-ssh-<uid>).
	ControlDir string
	// ConnectTimeout is ssh's ConnectTimeout: how long an unreachable host takes to
	// be found so. 0 = DefaultConnectTimeout, unless ssh's own configuration for the
	// host sets one or goes through a proxy (ProxyJump, ProxyCommand: see
	// connectTimeoutOpts), then ssh's own; negative = ssh's own always (the
	// system's TCP connect timeout).
	ConnectTimeout time.Duration
	// Env, when set, adds KEY=value entries to the environment of every ssh and
	// sftp the client runs, over the process's own; it is asked at each run
	// (tests: the fakes' switches, which a test may change while it runs).
	Env func() []string

	mu      sync.Mutex
	gzip    int  // 0 unknown, 1 the host has gzip, -1 it has not
	spawned bool // a master may be running

	ls remote.Lister // what listing the host has: the style of its ls, or none

	ctOnce sync.Once
	ctOpts []string // the ConnectTimeout option to add, once known
}

// DefaultConnectTimeout is the ConnectTimeout the cli transport gives ssh and
// sftp when the configuration of the host does not say (the -o option is the
// first of its kind, so it would win over ~/.ssh/config, which is why it is
// left out when the configuration has one). Without it ssh waits for the
// system's TCP connect timeout: an unreachable address kept ssh waiting for
// more than 25 s when measured on macOS (its default is 75 s, Linux's about 130 s).
// OpenSSH applies it to the TCP connection and the banner exchange, not to the
// questions asked after (TestConnectTimeoutLeavesPrompts); through a proxy the
// banner wait includes whatever the proxy's own ssh is asking, which is why a
// proxied host is left alone (TestProxyCommandVsConnectTimeout).
const DefaultConnectTimeout = 10 * time.Second

// connectTimeoutOpts is the -o ConnectTimeout option of every run: the one set
// in the Client; else DefaultConnectTimeout when `ssh -G` (the configuration
// ssh resolves for the host, nothing is connected) shows no ConnectTimeout and
// no ProxyJump or ProxyCommand; none when it does, or when ssh cannot say
// (OpenSSH before 6.8 has no -G).
func (c *Client) connectTimeoutOpts() []string {
	opt := func(d time.Duration) []string {
		return []string{"-o", "ConnectTimeout=" + strconv.Itoa(max(int(d.Round(time.Second)/time.Second), 1))}
	}
	switch {
	case c.ConnectTimeout < 0:
		return nil
	case c.ConnectTimeout > 0:
		return opt(c.ConnectTimeout)
	}
	c.ctOnce.Do(func() {
		sshBin, _, err := c.binaries()
		if err != nil || c.Target.Check() != nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		args := []string{"-o", "BatchMode=no"}
		if c.Target.User != "" {
			args = append(args, "-o", "User="+c.Target.User)
		}
		if c.Target.Port > 0 {
			args = append(args, "-o", "Port="+strconv.Itoa(c.Target.Port))
		}
		args = append(append(args, c.Args...), "-G", "-T", "--", c.Target.Host)
		cmd := exec.CommandContext(ctx, sshBin, args...)
		cmd.Env = c.environ(nil)
		cmd.SysProcAttr = sysProcAttr()
		cmd.WaitDelay = time.Second
		out, err := cmd.Output()
		if err != nil {
			return
		}
		if !ownTimeout(string(out)) {
			c.ctOpts = opt(DefaultConnectTimeout)
		}
	})
	return c.ctOpts
}

// ownTimeout reports whether the output of `ssh -G` shows that ssh should
// keep its own connect timeout: one is configured, or the host is reached
// through a proxy.
func ownTimeout(g string) bool {
	for _, l := range strings.Split(g, "\n") {
		k, v, _ := strings.Cut(strings.TrimSpace(l), " ")
		v = strings.TrimSpace(v)
		switch strings.ToLower(k) {
		case "connecttimeout":
			if v != "none" && v != "0" {
				return true
			}
		case "proxyjump", "proxycommand":
			if v != "none" && v != "" {
				return true
			}
		}
	}
	return false
}

// Transport implements remote.SSH.
func (c *Client) Transport() string { return "cli" }

// Error is a failed ssh or sftp run.
type Error struct {
	Op     string
	Code   int    // exit status (-1: killed)
	Stderr string // the last lines of its stderr
}

func (e *Error) Error() string {
	msg := fmt.Sprintf("ssh %s: exit %d", e.Op, e.Code)
	if e.Stderr != "" {
		msg += ": " + e.Stderr
	}
	return msg
}

// ExitStatus and StderrText implement remote.StderrError: remote.Unreachable
// reads ssh's own words from them.
func (e *Error) ExitStatus() int { return e.Code }

// StderrText is the stderr of the run, its lines joined by " | ".
func (e *Error) StderrText() string { return e.Stderr }

func (c *Client) binaries() (string, string, error) {
	s, f := c.SSH, c.SFTP
	if s == "" || f == "" {
		ls, lf, err := Locate()
		if err != nil {
			return "", "", err
		}
		if s == "" {
			s = ls
		}
		if f == "" {
			f = lf
		}
	}
	return s, f, nil
}

// options are the -o options of every ssh and sftp run.
func (c *Client) options() []string {
	o := []string{"-o", "BatchMode=no", "-o", "StrictHostKeyChecking=ask"}
	if c.Target.User != "" {
		o = append(o, "-o", "User="+c.Target.User)
	}
	if c.Target.Port > 0 {
		o = append(o, "-o", "Port="+strconv.Itoa(c.Target.Port))
	}
	o = append(o, c.connectTimeoutOpts()...)
	if dir := c.controlDir(); dir != "" {
		o = append(o, "-o", "ControlMaster=auto", "-o", "ControlPath="+filepath.Join(dir, "%C"), "-o", "ControlPersist=60")
	}
	return append(o, c.Args...)
}

// controlDir is the ControlMaster socket directory ("" = no multiplexing).
func (c *Client) controlDir() string {
	if c.NoMultiplex || !multiplexDefault {
		return ""
	}
	dir := c.ControlDir
	if dir == "" {
		// /tmp rather than os.TempDir: macOS's is too long for a socket path
		dir = filepath.Join("/tmp", "mtkprof-ssh-"+strconv.Itoa(os.Getuid()))
	}
	// ssh binds <dir>/<40 hex>.<16 random> first; a Unix socket path has
	// at most 104 bytes on macOS (108 on Linux)
	if len(dir) > 104-1-40-17 {
		return ""
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ""
	}
	if fi, err := os.Stat(dir); err != nil || fi.Mode().Perm()&0o077 != 0 {
		return "" // someone else's or too open: no sharing
	}
	return dir
}

// spawn is one ssh or sftp process.
type spawn struct {
	op     string
	cmd    *exec.Cmd
	stderr *tailBuffer
	mark   string
}

// start starts ssh (sftp false: remoteCmd on the host) or sftp (batch from stdin).
func (c *Client) start(ctx context.Context, op string, sftp bool, remoteCmd string, stdin io.Reader, stdout io.Writer) (*spawn, io.ReadCloser, error) {
	if err := c.Target.Check(); err != nil {
		return nil, nil, err
	}
	sshBin, sftpBin, err := c.binaries()
	if err != nil {
		return nil, nil, err
	}
	var cmd *exec.Cmd
	if sftp {
		host := c.Target.Host
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
		args := append(c.options(), "-b", "-", host)
		cmd = exec.CommandContext(ctx, sftpBin, args...)
	} else {
		args := append(c.options(), "-x", "-T", "--", c.Target.Host, remoteCmd)
		cmd = exec.CommandContext(ctx, sshBin, args...)
	}
	sp := &spawn{op: op, cmd: cmd, stderr: &tailBuffer{max: 4 << 10}}
	env, err := c.env(sp)
	if err != nil {
		return nil, nil, err
	}
	cmd.Env = env
	cmd.SysProcAttr = sysProcAttr()
	cmd.Cancel = func() error { return kill(cmd) }
	cmd.Stdin = stdin
	cmd.Stderr = sp.stderr
	cmd.WaitDelay = 2 * time.Second // a ControlPersist master may hold our pipes
	var out io.ReadCloser
	if stdout != nil {
		cmd.Stdout = stdout
	} else if out, err = cmd.StdoutPipe(); err != nil {
		os.Remove(sp.mark)
		return nil, nil, err
	}
	if err := cmd.Start(); err != nil {
		os.Remove(sp.mark)
		return nil, nil, err
	}
	c.mu.Lock()
	c.spawned = true
	c.mu.Unlock()
	return sp, out, nil
}

// env is the spawn environment: the askpass bridge (see AskpassEnv).
func (c *Client) env(sp *spawn) ([]string, error) {
	prog := c.Askpass.Program
	if prog == "" {
		var err error
		if prog, err = os.Executable(); err != nil {
			return nil, err
		}
	}
	f, err := os.CreateTemp("", "mtkprof-askpass-*")
	if err != nil {
		return nil, err
	}
	f.Close()
	sp.mark = f.Name()
	var id [6]byte
	rand.Read(id[:])
	set := map[string]string{
		"SSH_ASKPASS":         prog,
		"SSH_ASKPASS_REQUIRE": "force",
		EnvAskpassMode:        "1",
		EnvEngine:             c.Askpass.Engine,
		EnvToken:              c.Askpass.Token,
		EnvConn:               c.Askpass.Conn,
		EnvSpawn:              hex.EncodeToString(id[:]),
		EnvMark:               sp.mark,
	}
	if runtime.GOOS != "windows" && os.Getenv("DISPLAY") == "" {
		set["DISPLAY"] = "mtkprof:0" // OpenSSH before 8.4 uses SSH_ASKPASS only with DISPLAY set (no X11: -x)
	}
	return c.environ(set), nil
}

// environ is the environment of a run: the process's, then Env's entries, then set's, each
// replacing an entry of the same name. nil when there is nothing to add (exec: the process's).
func (c *Client) environ(set map[string]string) []string {
	var extra []string
	if c.Env != nil {
		extra = c.Env()
	}
	if len(extra) == 0 && len(set) == 0 {
		return nil
	}
	over := map[string]string{}
	var order []string
	for _, kv := range extra {
		k, v, _ := strings.Cut(kv, "=")
		if _, ok := over[k]; !ok {
			order = append(order, k)
		}
		over[k] = v
	}
	for k, v := range set {
		if _, ok := over[k]; !ok {
			order = append(order, k)
		}
		over[k] = v
	}
	var env []string
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if _, ok := over[k]; !ok {
			env = append(env, kv)
		}
	}
	for _, k := range order {
		env = append(env, k+"="+over[k])
	}
	return env
}

// askpassIgnoredRe: ssh printed a prompt itself or gave up on a method that
// needs one.
var askpassIgnoredRe = regexp.MustCompile(`(?i)(password:|passphrase for|verification code|permission denied \([^)]*(password|keyboard-interactive))`)

// wait waits for the process and turns a failure into an error.
func (sp *spawn) wait(ctx context.Context) error {
	err := sp.cmd.Wait()
	defer os.Remove(sp.mark)
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	msg := sp.stderr.clean()
	code := -1
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code = ee.ExitCode()
	} else if !errors.Is(err, exec.ErrWaitDelay) {
		return fmt.Errorf("ssh %s: %w", sp.op, err)
	} else {
		return nil // exited 0; a background master kept the pipes open
	}
	// a host that could not be reached never asked for anything: whatever the text mentions, it is not the askpass failure
	if fi, serr := os.Stat(sp.mark); serr == nil && fi.Size() == 0 && askpassIgnoredRe.MatchString(msg) && !remote.UnreachableText(msg) {
		return fmt.Errorf("%w: %s", ErrAskpassIgnored, msg)
	}
	return &Error{Op: sp.op, Code: code, Stderr: msg}
}

// output runs a remote command and returns its stdout (at most 4 MB).
func (c *Client) output(ctx context.Context, op, cmd string) (string, error) {
	var out limitBuffer
	out.max = 4 << 20
	sp, _, err := c.start(ctx, op, false, cmd, nil, &out)
	if err != nil {
		return "", err
	}
	if err := sp.wait(ctx); err != nil {
		return out.String(), err
	}
	return out.String(), nil
}

// Test implements remote.SSH: the host's uname -sr.
func (c *Client) Test(ctx context.Context) (string, error) {
	out, err := c.output(ctx, "test", remote.ShCommand("uname -sr"))
	return strings.TrimSpace(out), err
}

// Diag implements remote.SSH (remote.DiagScript).
func (c *Client) Diag(ctx context.Context) ([]string, error) {
	out, err := c.output(ctx, "diag", remote.ShCommand(remote.DiagScript))
	if err != nil {
		return nil, err
	}
	return remote.ParseDiag(out), nil
}

// Ls implements remote.SSH: one `ls` on the host (remote.Lister), else sftp -b - and
// `ls -ln path`.
func (c *Client) Ls(ctx context.Context, path string) ([]remote.Entry, error) {
	if strings.ContainsAny(path, "\r\n") {
		return nil, fmt.Errorf("ls: bad path %q", path)
	}
	return c.ls.Ls(ctx, path, &remote.LsHost{
		Run:  c.runListing,
		SFTP: c.sftpLs,
		// the words of sftp's own failures (OpenSSH's sftp.c), which callers see when the host is asked by SFTP
		Missing: func(p string) error {
			return &Error{Op: "ls", Code: 1, Stderr: fmt.Sprintf("Can't ls: %q not found", p)}
		},
		Denied: func(p string) error {
			return &Error{Op: "ls", Code: 1, Stderr: fmt.Sprintf("remote readdir(%q): Permission denied", strings.TrimSuffix(p, "/")+"/")}
		},
	})
}

// execRefusedRe: ssh's report that the server did not accept the command
// ("exec request failed on channel N"). Through a ControlMaster (the default)
// ssh says nothing at all and exits 255 (OpenSSH 10.6 against the test server,
// whose exec requests fail), so 255 with no text is read the same way:
// whatever else goes wrong with ssh (no route, a refused login, a lost
// connection, a stale socket) it says why, and those are not turned into a
// listing by sftp (which would wait for the same failure again).
var execRefusedRe = regexp.MustCompile(`(?i)(exec request failed|session request failed)`)

// runListing runs a listing script (the output of at most remote.MaxListing
// bytes) and returns what it printed and its exit status. ssh's own failures
// (exit 255: no route, a refused login, a host key) and a killed ssh are
// errors, so that they reach the caller as they are; 255 with the words of a
// refused exec request is remote.ErrExecRefused.
func (c *Client) runListing(ctx context.Context, script string) (remote.CmdOutput, error) {
	var out limitBuffer
	out.max = remote.MaxListing
	sp, _, err := c.start(ctx, "ls", false, remote.ShCommand(script), nil, &out)
	if err != nil {
		return remote.CmdOutput{}, err
	}
	err = sp.wait(ctx)
	if out.over && ctx.Err() == nil { // ssh was killed by the closed pipe: say why, not "exit -1"
		return remote.CmdOutput{}, remote.ListingTooLarge()
	}
	var e *Error
	switch {
	case err == nil:
		return remote.CmdOutput{Stdout: out.String()}, nil
	case errors.As(err, &e) && e.Code >= 0 && e.Code < 255:
		return remote.CmdOutput{Stdout: out.String(), Status: e.Code}, nil
	case errors.As(err, &e) && e.Code == 255 && (e.Stderr == "" || execRefusedRe.MatchString(e.Stderr)) && !remote.UnreachableText(e.Stderr):
		return remote.CmdOutput{}, fmt.Errorf("%w: ssh exit 255 %s", remote.ErrExecRefused, e.Stderr)
	}
	return remote.CmdOutput{}, err
}

// sftpLs lists path with sftp -b - and `ls -ln path` (sftp's client formats
// the lines, the same whatever the host).
func (c *Client) sftpLs(ctx context.Context, path string) ([]remote.Entry, error) {
	var out limitBuffer
	out.max = 64 << 20
	sp, _, err := c.start(ctx, "ls", true, "", strings.NewReader("ls -ln "+sftpQuote(path)+"\n"), &out)
	if err != nil {
		return nil, err
	}
	if err := sp.wait(ctx); err != nil {
		return nil, err
	}
	return ParseLs(out.String(), time.Now())
}

// sftpQuote quotes an argument of an sftp batch command (double quotes;
// quoted glob characters are literal).
func sftpQuote(s string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

// hasGzip probes the host for gzip once per client.
func (c *Client) hasGzip(ctx context.Context) (bool, error) {
	c.mu.Lock()
	g := c.gzip
	c.mu.Unlock()
	if g != 0 {
		return g > 0, nil
	}
	out, err := c.output(ctx, "probe", remote.ShCommand("command -v gzip >/dev/null 2>&1 && echo yes"))
	var e *Error
	switch {
	case err == nil && strings.TrimSpace(out) == "yes":
		g = 1
	case err == nil || (errors.As(err, &e) && e.Code == 1 && e.Stderr == ""):
		g = -1
	default:
		return false, err
	}
	c.mu.Lock()
	c.gzip = g
	c.mu.Unlock()
	return g > 0, nil
}

// readScript is the script streaming path from byte from (0-based) on.
// follow: tail -f runs in the background while cat waits for the end of
// stdin (ssh closes it when we stop or the connection drops), then kills
// it; otherwise an idle tail -f would stay on the host until the file grows
// (sshd only closes its pipes).
func readScript(path string, from int64, follow, gz bool) string {
	q := remote.ShQuote(path)
	s := "[ -r " + q + " ] || { echo 'mtkprof: cannot read the file' >&2; exit 3; }; "
	t := "tail -c +" + strconv.FormatInt(from+1, 10)
	switch {
	case follow:
		return s + t + " -f -- " + q + " & t=$!; cat >/dev/null; kill $t 2>/dev/null; exit 0"
	case gz:
		return s + t + " -- " + q + " | gzip -1 -c"
	}
	return s + "exec " + t + " -- " + q
}

// Fetch implements remote.SSH: ssh host 'tail -c +N -- path' (| gzip -1 -c
// when the host has gzip), gunzipped here. With o.Length it is a ranged read
// instead: one command that stops by itself (rangeScript), never compressed.
func (c *Client) Fetch(ctx context.Context, path string, w io.Writer, o remote.FetchOptions) error {
	gz := false
	script := ""
	var rw *rangeWriter
	pw := &progressWriter{w: w, pos: o.From, fn: o.Progress}
	var dst io.Writer = pw
	if o.Length > 0 {
		var drop int64
		script, drop = rangeScript(path, o.From, o.Length)
		rw = &rangeWriter{w: pw, drop: drop, left: o.Length}
		dst = rw
	} else {
		if !o.NoGzip {
			var err error
			if gz, err = c.hasGzip(ctx); err != nil {
				return err
			}
		}
		script = readScript(path, o.From, false, gz)
	}
	parent := ctx
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pw.ctx = ctx
	sp, out, err := c.start(ctx, "fetch", false, remote.ShCommand(script), nil, nil)
	if err != nil {
		return err
	}
	var cerr error
	if gz {
		var zr *gzip.Reader
		if zr, cerr = gzip.NewReader(out); cerr == nil {
			_, cerr = io.Copy(dst, zr)
		} else if errors.Is(cerr, io.EOF) {
			cerr = nil // no gzip stream at all: the script failed (wait says why)
		}
	} else {
		_, cerr = io.Copy(dst, out)
	}
	if cerr != nil {
		cancel() // stop ssh
	}
	io.Copy(io.Discard, out)
	werr := sp.wait(ctx)
	switch {
	case parent.Err() != nil:
		return parent.Err()
	case pw.werr != nil:
		return pw.werr
	case werr != nil && !errors.Is(werr, context.Canceled):
		return wrapRead(werr, path)
	case cerr != nil:
		return fmt.Errorf("fetch %s: %w", path, cerr)
	}
	return nil
}

// rangeBlock is the block size dd reads a range of the given length in: the
// blocks that hold the range are all that crosses the wire, so a short range
// is read in short blocks (a 1 KiB peek does not ship 8 KiB), a long one in
// long blocks (fewer reads on the host).
func rangeBlock(length int64) int64 {
	switch {
	case length < 16<<10:
		return 512
	case length < 8<<20:
		return 4096
	}
	return 64 << 10
}

// rangeScript is the script that prints the bytes [from, from+length) of
// path, and the number of bytes at its start that are not wanted (the range
// starts inside its first block; rangeWriter drops them, and what follows
// the range in its last block). POSIX only: dd with bs, skip and count, which
// stops by itself after count blocks, so nothing past the range is read
// on the host or sent (tail -c +N | head -c N would need head -c, which
// Solaris 10 and AIX do not have). A file that is shorter just ends early.
// Solaris dd reads and discards the blocks skip= names unless the file is
// seekable, and says that can be incredibly slow for a disk file: its
// iseek= seeks. dd's own statistics go to stderr, which is hidden; a dd that
// fails (a directory, a read error) is answered like an unreadable file.
func rangeScript(path string, from, length int64) (script string, drop int64) {
	q := remote.ShQuote(path)
	bs := rangeBlock(length)
	skip := from / bs
	drop = from - skip*bs
	count := (drop + length + bs - 1) / bs
	s := "[ -r " + q + " ] || { echo 'mtkprof: cannot read the file' >&2; exit 3; }; "
	seek := ""
	if skip > 0 {
		s += "case `uname -s` in SunOS) o=iseek;; *) o=skip;; esac; "
		seek = " $o=" + strconv.FormatInt(skip, 10)
	}
	return s + "dd if=" + q + " bs=" + strconv.FormatInt(bs, 10) + seek + " count=" + strconv.FormatInt(count, 10) +
		" 2>/dev/null || { echo 'mtkprof: cannot read the file' >&2; exit 3; }", drop
}

// rangeWriter passes on the wanted part of what rangeScript printed: it
// drops the first `drop` bytes and stops after `left` more. It always
// reports the whole write as consumed, so the copy goes on to the end of the
// output (a few blocks at most) and ssh exits by itself.
type rangeWriter struct {
	w    io.Writer
	drop int64
	left int64
}

func (r *rangeWriter) Write(b []byte) (int, error) {
	n := len(b)
	if r.drop > 0 {
		k := min(r.drop, int64(len(b)))
		b, r.drop = b[k:], r.drop-k
	}
	if r.left < int64(len(b)) {
		b = b[:r.left]
	}
	if len(b) > 0 {
		if _, err := r.w.Write(b); err != nil {
			return 0, err
		}
		r.left -= int64(len(b))
	}
	return n, nil
}

// wrapRead names the file in a "cannot read" failure.
func wrapRead(err error, path string) error {
	var e *Error
	if errors.As(err, &e) && e.Code == 3 && strings.Contains(e.Stderr, "mtkprof: cannot read") {
		return fmt.Errorf("%s: cannot read the file", path)
	}
	return err
}

// Follow implements remote.SSH: ssh host 'tail -c +N -f -- path' (see
// readScript). Close ends ssh's stdin, which stops the remote tail, and
// kills ssh if it has not exited 2 s later.
func (c *Client) Follow(ctx context.Context, path string, from int64) (io.ReadCloser, error) {
	ctx, cancel := context.WithCancel(ctx)
	inR, inW, err := os.Pipe()
	if err != nil {
		cancel()
		return nil, err
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		inR.Close()
		inW.Close()
		cancel()
		return nil, err
	}
	// our own pipes, not StdoutPipe: wait runs while the stream is read
	sp, _, err := c.start(ctx, "follow", false, remote.ShCommand(readScript(path, from, true, false)), inR, outW)
	inR.Close() // ssh has its copies
	outW.Close()
	if err != nil {
		inW.Close()
		outR.Close()
		cancel()
		return nil, err
	}
	r := &followReader{cancel: cancel, stdin: inW, out: outR, done: make(chan struct{})}
	go func() {
		r.err = wrapRead(sp.wait(ctx), path)
		close(r.done)
	}()
	return r, nil
}

type followReader struct {
	cancel context.CancelFunc
	stdin  io.Closer
	out    io.ReadCloser
	done   chan struct{} // ssh has exited; err is set
	err    error
	once   sync.Once
}

func (r *followReader) Read(p []byte) (int, error) {
	n, err := r.out.Read(p)
	if err == io.EOF {
		<-r.done
		if r.err != nil {
			return n, r.err
		}
		return n, io.EOF
	}
	return n, err
}

func (r *followReader) Close() error {
	r.once.Do(func() {
		r.stdin.Close()
		select {
		case <-r.done:
		case <-time.After(2 * time.Second):
			r.cancel()
			<-r.done
		}
		r.cancel()
		r.out.Close()
	})
	return nil
}

// Close implements remote.SSH: stops the ControlMaster of this target.
func (c *Client) Close() error {
	c.mu.Lock()
	spawned := c.spawned
	c.spawned = false
	c.mu.Unlock()
	if !spawned || c.controlDir() == "" {
		return nil
	}
	sshBin, _, err := c.binaries()
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sshBin, append(c.options(), "-O", "exit", "--", c.Target.Host)...)
	cmd.Env = c.environ(nil)
	cmd.SysProcAttr = sysProcAttr()
	cmd.WaitDelay = time.Second
	cmd.Run() // no master running is fine
	return nil
}

// progressWriter counts, reports and stops at the end of ctx.
type progressWriter struct {
	ctx  context.Context
	w    io.Writer
	pos  int64
	fn   func(int64)
	werr error // the destination's error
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

// tailBuffer keeps the last max bytes written.
type tailBuffer struct {
	mu  sync.Mutex
	max int
	b   []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.b = append(t.b, p...)
	if len(t.b) > t.max {
		t.b = t.b[len(t.b)-t.max:]
	}
	return len(p), nil
}

// clean is the stderr without OpenSSH's chatter, on one line.
func (t *tailBuffer) clean() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	var keep []string
	for _, l := range strings.Split(string(t.b), "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "Warning: Permanently added") {
			continue
		}
		keep = append(keep, l)
	}
	return strings.Join(keep, " | ")
}

// limitBuffer is a buffer that fails a write that would take it past max bytes.
// It does not embed bytes.Buffer: exec copies a command's output with io.Copy,
// which would use the embedded ReadFrom and never call Write, and the limit
// would not apply.
type limitBuffer struct {
	b    bytes.Buffer
	max  int
	over bool // a write went past max (and failed)
}

func (l *limitBuffer) Write(p []byte) (int, error) {
	if l.b.Len()+len(p) > l.max {
		l.over = true
		return 0, errors.New("output too large")
	}
	return l.b.Write(p)
}

func (l *limitBuffer) String() string { return l.b.String() }
