package engine

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
)

// A connection asks once however its first operations arrive (docs/REMOTE.md
// § Security stance, "One login per connection"): the engine of a freshly
// registered connection gets several requests at once (the picker's listing
// and its peeks, two tabs opening), and the user sees one host key question
// and one password prompt, not one per request.

type promptLab struct {
	*remoteLab
	asked *answerer
	ans   *answers
}

// answers are what the lab's user answers by kind; a kind missing is cancelled.
type answers struct {
	mu sync.Mutex
	m  map[string]string
}

func (a *answers) get(kind string) (string, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.m[kind]
	return s, ok
}

// privateSSH gives the test's engines an ssh that is the system's with its own configuration and known_hosts file: OpenSSH takes "~" from the
// password database, not from $HOME, so a test that runs the real ssh against a test server would add that server's key to the user's
// ~/.ssh/known_hosts (one line per run, per port) whatever isolate did. Skips where the system ssh cannot be wrapped.
func privateSSH(t *testing.T) {
	t.Helper()
	real, err := exec.LookPath("ssh")
	if err != nil || runtime.GOOS == "windows" {
		t.Skip("no system ssh that a shell script can wrap")
	}
	dir := t.TempDir()
	script := "#!/bin/sh\nexec " + shQuote(real) + " -F /dev/null -o UserKnownHostsFile=" + shQuote(filepath.Join(dir, "known_hosts")) + " -o GlobalKnownHostsFile=/dev/null -o IdentityAgent=none \"$@\"\n"
	if err := os.WriteFile(filepath.Join(dir, "ssh"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	s := setupOf(t)
	s.mu.Lock()
	s.ssh = filepath.Join(dir, "ssh")
	s.mu.Unlock()
}

func shQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func (a *answers) set(kind, s string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.m[kind] = s
}

// newPromptLab is a lab whose answers take a moment, so that concurrent
// requests overlap the prompt. answer maps a prompt kind to its answer; a
// kind missing from it is cancelled.
func newPromptLab(t *testing.T, transport string, o sshtest.Options, m map[string]string) *promptLab {
	t.Helper()
	isolate(t)
	if transport == "cli" {
		privateSSH(t)
	}
	srv := sshtest.Start(t, o)
	e, ts := newServed(t)
	ans := &answers{m: m}
	asked := autoAnswerFn(t, ts, func(pe PromptEvent) map[string]any {
		time.Sleep(150 * time.Millisecond)
		if a, ok := ans.get(pe.Kind); ok {
			return map[string]any{"answer": a}
		}
		return map[string]any{"cancel": true}
	})
	l := &remoteLab{t: t, e: e, ts: ts, host: t.TempDir(), jobs: watchJobs(t, ts), srv: srv}
	l.connect("lab", map[string]any{"host": srv.Host, "port": srv.Port, "user": "oracle", "transport": transport})
	return &promptLab{l, asked, ans}
}

func (l *promptLab) passwords() int {
	n := 0
	for _, k := range l.asked.kinds() {
		if k == remote.KindPassword {
			n++
		}
	}
	return n
}

// concurrently runs the requests at the same time and returns their answers.
func concurrently(t *testing.T, reqs ...func() resp) []resp {
	t.Helper()
	out := make([]resp, len(reqs))
	var wg sync.WaitGroup
	for i, r := range reqs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			out[i] = r()
		}()
	}
	wg.Wait()
	return out
}

var transports = []string{"lib", "cli"}

func skipNoSSH(t *testing.T, transport string) {
	t.Helper()
	if transport == "cli" {
		if _, err := exec.LookPath("ssh"); err != nil {
			t.Skip("no ssh on PATH")
		}
	}
}

// The first use is a peek of several files, the picker's own first request.
func TestFirstUsePeekAsksOnce(t *testing.T) {
	t.Parallel()
	for _, tr := range transports {
		t.Run(tr, func(t *testing.T) {
			skipNoSSH(t, tr)
			l := newPromptLab(t, tr, sshtest.Options{Password: "pw"}, map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"})
			var paths []string
			for _, n := range []string{"a.trc", "b.trc", "c.trc"} {
				paths = append(paths, l.copyTo("traces/19c/level_1.trc", "d", n))
			}
			a, r := l.peek("lab", paths...)
			if r.code != 200 || len(a.Files) != 3 || a.Files[0].Kind != "10046" {
				t.Fatalf("peek: %d %s", r.code, r.body)
			}
			if k := l.asked.kinds(); !slices.Equal(k, []string{"hostkey", "password"}) {
				t.Errorf("prompts %v: want one host key question and one password", k)
			}
		})
	}
}

// Requests that start together on a new connection share the login: a
// listing, a peek of another directory, a test and two opens.
func TestFirstUsesTogetherAskOnce(t *testing.T) {
	t.Parallel()
	for _, tr := range transports {
		t.Run(tr, func(t *testing.T) {
			skipNoSSH(t, tr)
			l := newPromptLab(t, tr, sshtest.Options{Password: "pw"}, map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"})
			a := l.copyTo("traces/19c/level_1.trc", "d", "a.trc")
			b := l.copyTo("traces/19c/level_1.trc", "e", "b.trc")
			c := l.copyTo("traces/19c/level_1.trc", "f", "c.trc")
			get := func(p string) func() resp {
				return func() resp { return call(t, l.ts, "GET", "/engine/connections/lab/ls?path="+p, nil) }
			}
			post := func(path string, body any) func() resp {
				return func() resp { return call(t, l.ts, "POST", path, body) }
			}
			open := func(p string) func() resp {
				return post("/engine/sessions", map[string]any{"paths": []string{p}, "remote": map[string]any{"connection": "lab"}})
			}
			rs := concurrently(t,
				get(filepath.Dir(a)), get(filepath.Dir(a)),
				post("/engine/connections/lab/peek", map[string]any{"paths": []string{b}}),
				post("/engine/connections/lab/test", nil),
				open(a), open(c))
			for i, r := range rs {
				if r.code != 200 && r.code != 202 {
					t.Errorf("request %d: %d %s", i, r.code, r.body)
				}
			}
			for _, r := range rs[4:] { // the opens run on to the end
				if r.code == 202 {
					id := decode[openResp](t, r.body).Session.ID
					if si := l.e.wait(id); si.State != SessionReady {
						t.Errorf("session %s: %s %s", id, si.State, si.Error)
					}
				}
			}
			if k := l.asked.kinds(); !slices.Equal(k, []string{"hostkey", "password"}) {
				t.Errorf("prompts %v: want one host key question and one password", k)
			}
		})
	}
}

// A prompt the user cancels is cancelled for every request that waited for
// it, once; the next request asks again.
func TestFirstUsesCancelledAskOnce(t *testing.T) {
	t.Parallel()
	for _, tr := range transports {
		t.Run(tr, func(t *testing.T) {
			skipNoSSH(t, tr)
			l := newPromptLab(t, tr, sshtest.Options{Password: "pw"}, map[string]string{remote.KindHostKey: "yes"}) // no password: cancelled
			a := l.copyTo("traces/19c/level_1.trc", "d", "a.trc")
			ls := func() resp { return call(t, l.ts, "GET", "/engine/connections/lab/ls?path="+filepath.Dir(a), nil) }
			rs := concurrently(t, ls, ls, ls)
			for i, r := range rs {
				if r.code != 409 && r.code != 502 { // the system ssh reports its failed login as remote, the library knows the prompt was cancelled
					t.Errorf("request %d: %d %s", i, r.code, r.body)
				}
				if tr == "lib" && (r.code != 409 || !strings.Contains(string(r.body), `"cancelled"`)) {
					t.Errorf("request %d: %d %s", i, r.code, r.body)
				}
				if !strings.Contains(string(r.body), "cancelled") {
					t.Errorf("request %d: %s: want the cancelled prompt in the message", i, r.body)
				}
			}
			if n := l.passwords(); n != 1 {
				t.Errorf("%d password prompts for 3 requests and one cancel: want 1 (%v)", n, l.asked.kinds())
			}
			// the connection is not poisoned: the next request asks again, and now the answer is given
			l.ans.set(remote.KindPassword, "pw")
			if r := ls(); r.code != 200 {
				t.Fatalf("after the cancel: %d %s", r.code, r.body)
			}
			if n := l.passwords(); n != 2 {
				t.Errorf("%d password prompts: want the request after the cancel to ask", n)
			}
		})
	}
}

// A wrong password is asked again as it always was (the login's own retries),
// once for the requests that wait for it, and a request after the failure
// asks again.
func TestFirstUsesWrongPassword(t *testing.T) {
	t.Parallel()
	for _, tr := range transports {
		t.Run(tr, func(t *testing.T) {
			skipNoSSH(t, tr)
			l := newPromptLab(t, tr, sshtest.Options{Password: "right"}, map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "wrong"})
			a := l.copyTo("traces/19c/level_1.trc", "d", "a.trc")
			ls := func() resp { return call(t, l.ts, "GET", "/engine/connections/lab/ls?path="+filepath.Dir(a), nil) }
			for i, r := range concurrently(t, ls, ls, ls) {
				if r.code != 502 {
					t.Errorf("request %d: %d %s", i, r.code, r.body)
				}
			}
			first := l.passwords()
			if first < 2 || first > 3 {
				t.Errorf("%d password prompts: want the login's own 2 or 3 tries, not one set per request", first)
			}
			if r := ls(); r.code != 502 || l.passwords() <= first {
				t.Errorf("the next request: %d, %d prompts: want it to ask again", r.code, l.passwords())
			}
		})
	}
}
