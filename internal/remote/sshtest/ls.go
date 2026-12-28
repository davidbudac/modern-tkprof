package sshtest

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

// The ls that exec'd commands find (Options.Ls). Tests of listing by command
// need a host whose ls is GNU's, one whose ls is POSIX only (the AIX, Solaris
// and BSD case), and one with no ls; this machine's is whatever it is (macOS:
// BSD).

// gnuLsWrapper takes GNU's long options and runs this machine's BSD ls:
// `-D %s` prints the time in epoch seconds, as `--time-style=+%s` does.
const gnuLsWrapper = `#!/bin/sh
fmt=
for a in "$@"; do
  shift
  case "$a" in
    --time-style=+%s) fmt=1 ;;
    --time-style=*|--quoting-style=*) ;;
    *) set -- "$@" "$a" ;;
  esac
done
if [ -n "$fmt" ]; then exec /bin/ls -D %s "$@"; fi
exec /bin/ls "$@"
`

// posixLsWrapper refuses a long option as BSD's ls does ("illegal option") and
// otherwise runs the real ls.
const posixLsWrapper = `#!/bin/sh
for a in "$@"; do
  case "$a" in
    --*) echo "ls: illegal option -- -" >&2; echo "usage: ls [-ABCFGHILPRSTUWabcdefghiklmnopqrstuwxy1,] [file ...]" >&2; exit 1 ;;
  esac
done
exec /bin/ls "$@"
`

var (
	gnuOnce   sync.Once
	nativeGNU bool
)

// localLsIsGNU reports whether the ls on this machine takes GNU's options.
func localLsIsGNU() bool {
	if windowsSh != "" {
		return true // Git for Windows has GNU's
	}
	gnuOnce.Do(func() {
		nativeGNU = exec.Command("/bin/ls", "-dn", "--time-style=+%s", "--quoting-style=literal", "/").Run() == nil
	})
	return nativeGNU
}

// pathOf is the value of PATH in env (the last one set).
func pathOf(env []string) string {
	p := ""
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, "PATH="); ok {
			p = v
		}
	}
	return p
}

// setupLs makes the directory with the ls wrapper Options.Ls asks for.
func (s *Server) setupLs() error {
	var body string
	switch s.o.Ls {
	case "":
		return nil
	case LsGNU:
		if localLsIsGNU() {
			return nil
		}
		body = gnuLsWrapper
	case LsPOSIX:
		body = posixLsWrapper
	case LsNone:
	default:
		return os.ErrInvalid
	}
	dir, err := os.MkdirTemp("", "sshtest-ls-")
	if err != nil {
		return err
	}
	s.lsDir = dir
	if body != "" {
		if err := os.WriteFile(filepath.Join(dir, "ls"), []byte(body), 0o755); err != nil {
			return err
		}
	}
	return nil
}
