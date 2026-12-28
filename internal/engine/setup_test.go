package engine

import (
	"encoding/json"
	"path/filepath"
	"sync"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/remote/sshcli"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshlib"
)

// setup is what a test's engines take from the test instead of from the process environment
// (HOME, PATH, the fakes' FAKE_* switches) or a package variable (the db driver), so that the
// tests that use ssh and db connections can run in parallel. isolate, fakeSSH, privateSSH,
// fakeEnv and useOra fill it; newEnv gives it to the engine through Options.SSHClients and
// Options.DBDriver. It belongs to one *testing.T: call them and newEnv with the same t.
type setup struct {
	mu     sync.Mutex
	home   string // the lib transport's ~ (its .ssh); "" = a temporary one
	ssh    string // the ssh and sftp binaries ("" = found on PATH)
	sftp   string
	env    map[string]string // added to the environment of every ssh and sftp run
	driver *oraDriver
}

var setups sync.Map // *testing.T -> *setup

func setupOf(t *testing.T) *setup {
	if s, ok := setups.Load(t); ok {
		return s.(*setup)
	}
	s, loaded := setups.LoadOrStore(t, &setup{env: map[string]string{}})
	if !loaded {
		t.Cleanup(func() { setups.Delete(t) })
	}
	return s.(*setup)
}

// fakeEnv sets a FAKE_* switch of the fake ssh and sftp for the rest of the test ("" unsets it).
func fakeEnv(t *testing.T, k, v string) {
	s := setupOf(t)
	s.mu.Lock()
	defer s.mu.Unlock()
	if v == "" {
		delete(s.env, k)
	} else {
		s.env[k] = v
	}
}

// options installs the setup in o. The clients are made when a connection is first used, so
// what the test sets after newEnv still counts.
func (s *setup) options(t *testing.T, o *Options) {
	fallbackHome := t.TempDir()
	o.SSHClients = func() (*sshcli.Client, *sshlib.Options) {
		s.mu.Lock()
		defer s.mu.Unlock()
		home := s.home
		if home == "" {
			home = fallbackHome
		}
		lib := &sshlib.Options{Home: home, NoAgent: true}
		if s.ssh == "" && s.sftp == "" && len(s.env) == 0 && s.home == "" {
			return nil, lib // the system ssh as it is (no isolate)
		}
		return &sshcli.Client{SSH: s.ssh, SFTP: s.sftp, Env: s.environ}, lib
	}
	if s.driver != nil {
		o.DBDriver = s.driver
	}
}

func (s *setup) environ() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []string{"SSH_AUTH_SOCK="} // no agent for the ssh either (sshlib: NoAgent)
	for k, v := range s.env {
		out = append(out, k+"="+v)
	}
	return out
}

func (s *setup) useFakes(bin string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ssh, s.sftp = filepath.Join(bin, "ssh"), filepath.Join(bin, "sftp")
}

// jsonPath is the path p as a JSON document has it (Windows: the backslashes doubled).
func jsonPath(p string) []byte {
	b, _ := json.Marshal(p)
	return b[1 : len(b)-1]
}
