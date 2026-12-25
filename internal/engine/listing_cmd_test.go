package engine

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
)

// The listing route lists by a remote ls command (no SFTP traffic at all),
// falls back to SFTP when the server runs no listing command (an account
// whose command is forced, or one that may not run commands: the ssh client
// engine's own login test needs a command, so the second is the library's),
// and in all cases says a directory that is not there the way it always did:
// a 502 "remote".
func TestListingRouteByCommand(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name, transport string
		o               sshtest.Options
		bySFTP          bool
	}{
		{"lib/commands", "lib", sshtest.Options{}, false},
		{"cli/commands", "cli", sshtest.Options{}, false},
		{"lib/forced command", "lib", sshtest.Options{ForceCommand: "true"}, true},
		{"cli/forced command", "cli", sshtest.Options{ForceCommand: "true"}, true},
		{"lib/exec refused", "lib", sshtest.Options{NoExec: true}, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tr := c.transport
			skipNoSSH(t, tr)
			c.o.Password = "pw"
			l := newPromptLab(t, tr, c.o, map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"})
			dir := filepath.Join(l.host, "traces")
			if err := os.MkdirAll(filepath.Join(dir, "sub dir"), 0o755); err != nil {
				t.Fatal(err)
			}
			for _, n := range []string{"a b.trc", "c.trc", ".hidden"} {
				if err := os.WriteFile(filepath.Join(dir, n), []byte("0123456789"), 0o640); err != nil {
					t.Fatal(err)
				}
			}
			list := func(p string) resp {
				return call(t, l.ts, "GET", "/engine/connections/lab/ls?path="+strings.ReplaceAll(p, " ", "%20"), nil)
			}
			r := list(dir)
			if r.code != 200 {
				t.Fatalf("ls: %d %s", r.code, r.body)
			}
			got := map[string]remote.Entry{}
			for _, e := range decode[RemoteListing](t, r.body).Entries {
				got[e.Name] = e
			}
			if len(got) != 3 || got["a b.trc"].Size != 10 || got["c.trc"].Path != filepath.Join(dir, "c.trc") || !got["sub dir"].Dir {
				t.Errorf("entries %+v", got)
			}
			if _, ok := got[".hidden"]; ok {
				t.Errorf("a dot file is listed: %+v", got)
			}
			if n := l.srv.SFTPRequests(); (n == 0) == c.bySFTP {
				t.Errorf("%d SFTP requests; listing by SFTP expected: %v", n, c.bySFTP)
			}
			if c.o.NoExec && len(l.srv.Refused()) == 0 {
				t.Errorf("the listing command was not tried first")
			}

			for _, p := range []string{filepath.Join(dir, "no such"), filepath.Join(dir, "c.trc", "x")} {
				r = list(p)
				if r.code != 502 || !strings.Contains(string(r.body), `"remote"`) {
					t.Errorf("ls of %s: %d %s", p, r.code, r.body)
				}
			}
			if !c.bySFTP {
				if n := l.srv.SFTPRequests(); n != 0 {
					t.Errorf("a missing directory went on to SFTP (%d requests)", n)
				}
			}
		})
	}
}
