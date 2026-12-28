// Package lstest has what the tests of the two transports' listings share: a
// directory with the shapes of name and file a listing has to get right, a big
// one, and the comparison of two listings of it.
package lstest

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
)

// Windows: the host is a Windows machine (see Tree and Equal).
const Windows = runtime.GOOS == "windows"

// Tree makes a directory holding, with times that have seconds and one that is
// older than six months:
//
//	a.trc, with space.trc, it's.trc, star*.trc, -dash.trc, café.trc, "a -> b.trc"
//	  (names a listing must keep), .hidden (not listed), sub/ (with in.trc),
//	link.trc (a link to a.trc), linkdir (a link to sub), old.trc (2023)
//
// and returns it (its name on the host, sshtest.HostDir). noread/ is added
// unless the tests run as root. Windows has no star*.trc and "a -> b.trc" (not
// names there), no links (they need a privilege) and no noread/ (no such mode).
func Tree(t testing.TB) string {
	t.Helper()
	dir := sshtest.HostDir(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	recent := time.Now().Add(-3 * time.Hour).Truncate(time.Minute).Add(37 * time.Second)
	for name, size := range map[string]int{"a.trc": 5, "with space.trc": 2, "it's.trc": 1, "star*.trc": 1, "-dash.trc": 1,
		"caf\u00e9.trc": 3, "a -> b.trc": 4, ".hidden": 1, "old.trc": 6} {
		if Windows && strings.ContainsAny(name, "*>") {
			continue
		}
		p := path.Join(dir, name)
		must(os.WriteFile(p, make([]byte, size), 0o640))
		mt := recent
		if name == "old.trc" {
			mt = time.Date(2023, 3, 5, 14, 22, 51, 0, time.UTC)
		}
		must(os.Chtimes(p, mt, mt))
	}
	must(os.Mkdir(filepath.Join(dir, "sub"), 0o755))
	must(os.WriteFile(filepath.Join(dir, "sub", "in.trc"), []byte("12345"), 0o640))
	if Windows {
		return dir
	}
	must(os.Symlink("a.trc", filepath.Join(dir, "link.trc")))
	must(os.Symlink("sub", filepath.Join(dir, "linkdir")))
	if os.Getuid() != 0 {
		must(os.Mkdir(filepath.Join(dir, "noread"), 0o755))
		must(os.Chmod(filepath.Join(dir, "noread"), 0o000))
		t.Cleanup(func() { os.Chmod(filepath.Join(dir, "noread"), 0o755) })
	}
	return dir
}

// Big makes a directory of n files with the names of a trace directory.
func Big(t testing.TB, n int) string {
	t.Helper()
	dir := sshtest.HostDir(t)
	for i := 0; i < n; i++ {
		name := fmt.Sprintf("cdb1_ora_%06d.trc", 100000+i)
		if i%2 == 1 {
			name = fmt.Sprintf("cdb1_ora_%06d.trm", 100000+i)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// POSIX is the precision of a POSIX ls (see Equal).
const POSIX time.Duration = -1

// Equal fails the test unless the two listings hold the same entries (in any
// order): names, paths, sizes, modes, the directory and link flags, and times
// that are equal once both are cut to precision: 0 for exactly, a minute for
// a listing that has no seconds, POSIX for the precision of a POSIX ls (a
// minute, a day for a file that is older than six months). On Windows only the
// type of the mode counts: ls and Go make up different permissions there.
func Equal(t testing.TB, got, want []remote.Entry, precision time.Duration) {
	t.Helper()
	sorted := func(es []remote.Entry) []remote.Entry {
		es = slices.Clone(es)
		slices.SortFunc(es, func(a, b remote.Entry) int {
			switch {
			case a.Path < b.Path:
				return -1
			case a.Path > b.Path:
				return 1
			}
			return 0
		})
		return es
	}
	got, want = sorted(got), sorted(want)
	mode := func(e remote.Entry) string {
		if Windows && e.Mode != "" {
			return e.Mode[:1]
		}
		return e.Mode
	}
	cut := func(tm time.Time) time.Time {
		switch {
		case precision == POSIX && time.Since(tm) > 200*24*time.Hour:
			y, m, d := tm.Date() // the day, in the zone the listing shows it in
			return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
		case precision == POSIX:
			return tm.Truncate(time.Minute)
		case precision > 0:
			return tm.Truncate(precision)
		}
		return tm
	}
	if len(got) != len(want) {
		t.Errorf("%d entries, want %d\n got: %v\nwant: %v", len(got), len(want), names(got), names(want))
	}
	for i := 0; i < min(len(got), len(want)); i++ {
		g, w := got[i], want[i]
		if g.Name != w.Name || g.Path != w.Path || g.Size != w.Size || mode(g) != mode(w) || g.Dir != w.Dir || g.Link != w.Link || !cut(g.ModTime).Equal(cut(w.ModTime)) {
			t.Errorf("entry %d:\n got %+v\nwant %+v", i, g, w)
		}
	}
}

func names(es []remote.Entry) []string {
	var out []string
	for _, e := range es {
		out = append(out, e.Name)
	}
	return out
}
