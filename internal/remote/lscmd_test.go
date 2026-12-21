package remote

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

var lsNow = time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

// lsOut wraps the lines of a listing as the script prints them.
func lsOut(kind, style string, status, count int, body ...string) string {
	s := "Welcome to the lab\nmtkprof-ls " + kind + " " + style + "\n"
	for _, l := range body {
		s += l + "\n"
	}
	return s + "mtkprof-ls-end " + strconv.Itoa(status) + " " + strconv.Itoa(count) + "\nbye\n"
}

func TestParseLsOutputGNU(t *testing.T) {
	// the lab host's output (11-character modes: the SELinux dot), a banner before and after
	out := lsOut("dir", LsGNU, 0, 9,
		"total 3871040",
		"-rw-r-----. 1 54321 54321   39385024 1797876003 alert_cdb1.log",
		"-rw-r-----. 1 54321 54321       1183 1797487233 cdb1_aqpc_3100.trc",
		"-rw-r--r--+ 1 54321 54321          2 1797487233 with space.trc",
		"-rw-r--r--@ 1 0 0 5 1797487233 a -> b.trc",
		"lrwxrwxrwx. 1 0 0 11 1797487233 current -> /u01/x.trc",
		"lrwxrwxrwx. 1 0 0 1 1797487233 a -> b -> c",
		"drwxr-x---. 2 54321 54321 4096 1797487233 cdump",
		"crw-rw-rw-. 1 0 0 1, 3 1797487233 null",
		"-????????? ? ? ? ? ? gone.trc")
	res, err := ParseLsOutput(out, "/u01/trace", lsNow)
	if err != nil {
		t.Fatal(err)
	}
	if res.Kind != "dir" || res.Style != LsGNU {
		t.Fatalf("kind %q style %q", res.Kind, res.Style)
	}
	type want struct {
		name, mode string
		size       int64
		dir, link  bool
	}
	for i, w := range []want{
		{"alert_cdb1.log", "-rw-r-----", 39385024, false, false},
		{"cdb1_aqpc_3100.trc", "-rw-r-----", 1183, false, false},
		{"with space.trc", "-rw-r--r--", 2, false, false},
		{"a -> b.trc", "-rw-r--r--", 5, false, false}, // not a link: the name stays whole
		{"current", "lrwxrwxrwx", 11, false, true},
		{"a -> b", "lrwxrwxrwx", 1, false, true}, // the size is the target's length: the target is "c"
		{"cdump", "drwxr-x---", 4096, true, false},
		{"null", "crw-rw-rw-", 0, false, false},
	} {
		e := res.Entries[i]
		if e.Name != w.name || e.Path != "/u01/trace/"+w.name || e.Mode != w.mode || e.Size != w.size || e.Dir != w.dir || e.Link != w.link {
			t.Errorf("entry %d: %+v, want %+v", i, e, w)
		}
	}
	if len(res.Entries) != 8 {
		t.Errorf("%d entries, want 8 (the hole of a vanished file is not one)", len(res.Entries))
	}
	if e := res.Entries[0]; !e.ModTime.Equal(time.Unix(1797876003, 0)) || e.ModTime.Location() != time.UTC {
		t.Errorf("mtime %v (%v)", e.ModTime, e.ModTime.Location())
	}
}

func TestParseLsOutputPOSIX(t *testing.T) {
	out := lsOut("dir", LsPOSIX, 0, 5,
		"total 24",
		"-rw-r-----    1 54321    54321       123456 Oct 25 09:11 cdb1_ora_123.trc",
		"-rw-r--r--  1 501  20  1 Mar  5  2023 old file.trc",
		"-rw-r--r--  1 501  20  1 Dec 31 23:59 future.trc",
		"drwxr-xr-x    2 54321    54321        4096 Jan  2 08:00 cdump",
		"lrwxr-xr-x  1 501  20  5 Jan  2 08:00 link.trc -> a.trc")
	res, err := ParseLsOutput(out, "trace", lsNow)
	if err != nil {
		t.Fatal(err)
	}
	for i, w := range []struct {
		name string
		mod  time.Time
	}{
		{"cdb1_ora_123.trc", time.Date(2026, 10, 25, 9, 11, 0, 0, time.UTC)},
		{"old file.trc", time.Date(2023, 3, 5, 0, 0, 0, 0, time.UTC)},
		{"future.trc", time.Date(2025, 12, 31, 23, 59, 0, 0, time.UTC)}, // beyond tomorrow: last year
		{"cdump", time.Date(2026, 1, 2, 8, 0, 0, 0, time.UTC)},
		{"link.trc", time.Date(2026, 1, 2, 8, 0, 0, 0, time.UTC)},
	} {
		e := res.Entries[i]
		if e.Name != w.name || e.Path != "trace/"+w.name || !e.ModTime.Equal(w.mod) {
			t.Errorf("entry %d: %+v, want %s %v", i, e, w.name, w.mod)
		}
	}
	if !res.Entries[3].Dir || !res.Entries[4].Link || res.Entries[4].Mode != "lrwxr-xr-x" {
		t.Errorf("dir/link flags: %+v %+v", res.Entries[3], res.Entries[4])
	}
}

func TestParseLsOutputKinds(t *testing.T) {
	// an empty directory is a listing (BSD prints no total, GNU "total 0")
	for _, body := range [][]string{nil, {"total 0"}} {
		res, err := ParseLsOutput(lsOut("dir", LsGNU, 0, 0, body...), "/d", lsNow)
		if err != nil || res.Entries == nil || len(res.Entries) != 0 {
			t.Errorf("empty directory %q: %+v, %v", body, res, err)
		}
	}
	// one file: Path is the path as given, Name its base
	res, err := ParseLsOutput(lsOut("file", LsGNU, 0, 1, "-rw-r-----. 1 0 0 7 1797876003 /d//x.trc"), "/d//x.trc", lsNow)
	if err != nil || len(res.Entries) != 1 || res.Entries[0].Path != "/d//x.trc" || res.Entries[0].Name != "x.trc" || res.Entries[0].Size != 7 {
		t.Errorf("file: %+v, %v", res, err)
	}
	for _, kind := range []string{"missing", "denied"} {
		res, err := ParseLsOutput(lsOut(kind, LsPOSIX, 0, 0), "/d", lsNow)
		if err != nil || res.Kind != kind || len(res.Entries) != 0 {
			t.Errorf("%s: %+v, %v", kind, res, err)
		}
	}
}

func TestParseLsOutputRejects(t *testing.T) {
	good := "-rw-r-----. 1 0 0 7 1797876003 a.trc"
	for name, tc := range map[string]struct {
		out     string
		noCmd   bool // ErrNoListingCommand rather than a format error
		contain string
	}{
		"no script output at all":      {out: "", noCmd: true},
		"sftp-only account":            {out: "This service allows sftp connections only.\n", noCmd: true},
		"ls not found":                 {out: lsOut("dir", LsPOSIX, 127, 0), noCmd: true},
		"ls cannot run":                {out: lsOut("dir", LsPOSIX, 126, 0), noCmd: true},
		"cut short":                    {out: "mtkprof-ls dir gnu\n" + good + "\n", contain: "ends early"},
		"ls failed":                    {out: lsOut("dir", LsGNU, 2, 1, good), contain: "exited 2"},
		"garbage line":                 {out: lsOut("dir", LsGNU, 0, 2, good, "this is not a listing line"), contain: "mode"},
		"short line":                   {out: lsOut("dir", LsGNU, 0, 1, "-rw-r--r-- 1 0 0"), contain: "short"},
		"bad size":                     {out: lsOut("dir", LsGNU, 0, 1, "-rw-r--r--. 1 0 0 x 1797876003 a.trc"), contain: "size"},
		"posix date under gnu":         {out: lsOut("dir", LsGNU, 0, 1, "-rw-r--r--. 1 0 0 7 Oct 25 09:11 a.trc"), contain: "time"},
		"epoch under posix":            {out: lsOut("dir", LsPOSIX, 0, 1, "-rw-r--r--. 1 0 0 7 1797876003 a.trc"), contain: "short"},
		"a link that leads nowhere":    {out: lsOut("file", LsPOSIX, 0, 1, "lrwxr-xr-x 1 0 0 7 Oct 25 09:11 /d"), contain: "leads nowhere"},
		"bad month":                    {out: lsOut("dir", LsPOSIX, 0, 1, "-rw-r--r-- 1 0 0 7 Foo 25 09:11 a.trc"), contain: "date"},
		"no name":                      {out: lsOut("dir", LsGNU, 0, 1, "-rw-r--r--. 1 0 0 7 1797876003"), contain: "no name"},
		"a name with a newline":        {out: lsOut("dir", LsGNU, 0, 1, "-rw-r--r--. 1 0 0 7 1797876003 a", "b.trc"), contain: "short"},
		"a newline that fakes a line":  {out: lsOut("dir", LsGNU, 0, 1, "-rw-r--r--. 1 0 0 7 1797876003 a", "-rw-r--r--. 1 0 0 7 1797876003 b.trc"), contain: "2 lines for 1 entries"},
		"unknown style":                {out: "mtkprof-ls dir klingon\nmtkprof-ls-end 0 0\n", contain: "style"},
		"unknown kind":                 {out: "mtkprof-ls maybe gnu\nmtkprof-ls-end 0 0\n", contain: "kind"},
		"a name with a slash":          {out: lsOut("dir", LsGNU, 0, 1, "-rw-r--r--. 1 0 0 7 1797876003 a/b.trc"), contain: "bad name"},
		"two lines for one file":       {out: lsOut("file", LsGNU, 0, 1, good, good), contain: "2 lines for one file"},
		"a file that could not be got": {out: lsOut("file", LsGNU, 1, 1), contain: "0 lines for one file"},
	} {
		_, err := ParseLsOutput(tc.out, "/d", lsNow)
		var fe *LsFormatError
		switch {
		case err == nil:
			t.Errorf("%s: accepted", name)
		case tc.noCmd && !errors.Is(err, ErrNoListingCommand):
			t.Errorf("%s: %v, want ErrNoListingCommand", name, err)
		case !tc.noCmd && !errors.As(err, &fe):
			t.Errorf("%s: %v, want a format error", name, err)
		case tc.contain != "" && !strings.Contains(err.Error(), tc.contain):
			t.Errorf("%s: %q lacks %q", name, err, tc.contain)
		}
	}
	// 1 is GNU ls's "minor problem" (an entry that vanished): the listing stands, the hole is skipped, the count is not held to
	res, err := ParseLsOutput(lsOut("dir", LsGNU, 1, 1, good, "-????????? ? ? ? ? ? b.trc"), "/d", lsNow)
	if err != nil || len(res.Entries) != 1 {
		t.Errorf("a vanished entry: %+v, %v", res, err)
	}
}

func TestLsScriptShape(t *testing.T) {
	for _, p := range []string{"/u01/app/oracle/diag/rdbms/cdb1/cdb1/trace", "/with space", "/it's", "/a\"b$c`d", "rel/dir", "-x", "/"} {
		for _, style := range []string{"", LsGNU, LsPOSIX} {
			s := LsScript(p, style)
			if strings.ContainsAny(s, "\n\r!") || strings.Contains(s, "$(") {
				t.Errorf("script for %q is not one line of Bourne shell: %s", p, s)
			}
			if runtime.GOOS != "windows" {
				if out, err := exec.Command("sh", "-n", "-c", ShCommand(s)).CombinedOutput(); err != nil {
					t.Errorf("sh -n %q (%s): %v %s", p, style, err, out)
				}
			}
		}
	}
	if !strings.Contains(LsScript("/d", ""), "ls -dn $f / >/dev/null 2>&1 || f=") {
		t.Errorf("the first script does not try GNU's flags")
	}
	if s := LsScript("/d", LsGNU); strings.Contains(s, "ls -dn") || !strings.Contains(s, "--time-style=+%s") {
		t.Errorf("a host known to be GNU: %s", s)
	}
	if s := LsScript("/d", LsPOSIX); strings.Contains(s, "ls -dn") || !strings.Contains(s, "f=; ") {
		t.Errorf("a host known to be POSIX: %s", s)
	}
}

// TestLsScriptLocal runs the script with this machine's sh and ls (BSD or GNU: POSIX or GNU style) and reads the
// output: the entries must be what the directory holds, for the shapes of path the callers use.
func TestLsScriptLocal(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs sh and ls")
	}
	dir := t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(dir, "a.trc"), []byte("hello"), 0o640))
	must(os.WriteFile(filepath.Join(dir, "with space.trc"), []byte("hi"), 0o640))
	must(os.WriteFile(filepath.Join(dir, "it's.trc"), []byte("h"), 0o640))
	must(os.WriteFile(filepath.Join(dir, "star*.trc"), []byte("h"), 0o640))
	must(os.WriteFile(filepath.Join(dir, "-dash.trc"), []byte("h"), 0o640))
	must(os.WriteFile(filepath.Join(dir, "caf\u00e9.trc"), []byte("h"), 0o640))
	must(os.WriteFile(filepath.Join(dir, ".hidden"), []byte("h"), 0o640))
	must(os.Mkdir(filepath.Join(dir, "sub"), 0o755))
	must(os.WriteFile(filepath.Join(dir, "sub", "in.trc"), []byte("12345"), 0o640))
	must(os.Symlink("a.trc", filepath.Join(dir, "link.trc")))
	must(os.Symlink("sub", filepath.Join(dir, "linkdir")))
	run := func(p string) (*LsResult, error) {
		out, err := exec.Command("sh", "-c", ShCommand(LsScript(p, ""))).Output()
		if err != nil {
			t.Fatalf("%s: %v %s", p, err, out)
		}
		return ParseLsOutput(string(out), p, time.Now().UTC())
	}
	res, err := run(dir)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]Entry{}
	for _, e := range res.Entries {
		got[e.Name] = e
	}
	for _, n := range []string{"a.trc", "with space.trc", "it's.trc", "star*.trc", "-dash.trc", "caf\u00e9.trc", "sub", "link.trc", "linkdir"} {
		e, ok := got[n]
		if !ok || e.Path != filepath.Join(dir, n) {
			t.Errorf("%q missing or misplaced: %+v", n, e)
		}
	}
	if len(got) != 9 || got[".hidden"].Name != "" {
		t.Errorf("%d entries: dotfiles are hidden and nothing else is missing: %v", len(got), got)
	}
	if !got["sub"].Dir || !got["link.trc"].Link || !got["linkdir"].Link || got["linkdir"].Dir || got["a.trc"].Size != 5 || got["a.trc"].Mode != "-rw-r-----" {
		t.Errorf("flags: %+v %+v %+v %+v", got["sub"], got["link.trc"], got["linkdir"], got["a.trc"])
	}
	if d := time.Since(got["a.trc"].ModTime); d < -2*time.Minute || d > 2*time.Minute {
		t.Errorf("mtime %v is not now", got["a.trc"].ModTime)
	}
	// the same with a trailing slash, through a link to a directory (followed, as SFTP does), a relative path
	for _, p := range []string{dir + "/", filepath.Join(dir, "linkdir"), filepath.Join(dir, "sub") + "/"} {
		r, err := run(p)
		if err != nil || r.Kind != "dir" {
			t.Fatalf("%s: %+v %v", p, r, err)
		}
		if p != dir+"/" && (len(r.Entries) != 1 || r.Entries[0].Name != "in.trc" || r.Entries[0].Size != 5 || r.Entries[0].Path != filepath.Join(p, "in.trc")) {
			t.Errorf("%s: %+v", p, r.Entries)
		}
	}
	// a file, a link to a file (its target's own facts), a dotfile named directly
	for p, size := range map[string]int64{filepath.Join(dir, "a.trc"): 5, filepath.Join(dir, "link.trc"): 5, filepath.Join(dir, ".hidden"): 1, filepath.Join(dir, "it's.trc"): 1} {
		r, err := run(p)
		if err != nil || r.Kind != "file" || len(r.Entries) != 1 || r.Entries[0].Path != p || r.Entries[0].Size != size || r.Entries[0].Link || r.Entries[0].Dir {
			t.Errorf("%s: %+v %v", p, r, err)
		}
	}
	// not there, below a file, a dangling link; a directory that cannot be read
	must(os.Symlink("nowhere", filepath.Join(dir, "dangling")))
	for _, p := range []string{filepath.Join(dir, "nope"), filepath.Join(dir, "a.trc", "x"), filepath.Join(dir, "nope") + "/"} {
		if r, err := run(p); err != nil || r.Kind != "missing" {
			t.Errorf("%s: %+v %v, want missing", p, r, err)
		}
	}
	if r, err := run(filepath.Join(dir, "dangling")); err == nil {
		t.Errorf("a dangling link: %+v, want an error for SFTP to explain", r)
	}
	if os.Getuid() != 0 {
		must(os.Mkdir(filepath.Join(dir, "noread"), 0o000))
		defer os.Chmod(filepath.Join(dir, "noread"), 0o755)
		if r, err := run(filepath.Join(dir, "noread")); err != nil || r.Kind != "denied" {
			t.Errorf("noread: %+v %v", r, err)
		}
	}
	// a relative path, one that starts with a dash, "/"
	wd, _ := os.Getwd()
	defer os.Chdir(wd)
	must(os.Chdir(dir))
	must(os.Mkdir("-opt", 0o755))
	must(os.WriteFile(filepath.Join("-opt", "z.trc"), []byte("z"), 0o640))
	for _, p := range []string{"sub", "-opt"} {
		if r, err := run(p); err != nil || r.Kind != "dir" || len(r.Entries) != 1 || r.Entries[0].Path != filepath.Join(p, r.Entries[0].Name) {
			t.Errorf("relative %q: %+v %v", p, r, err)
		}
	}
	if r, err := run("/"); err != nil || r.Kind != "dir" || len(r.Entries) == 0 {
		t.Errorf("/: %+v %v", r, err)
	}
	// a name with a newline is the one thing ls cannot say: the count catches it (the caller then uses SFTP)
	if err := os.WriteFile(filepath.Join(dir, "two\nlines.trc"), []byte("h"), 0o640); err == nil {
		if _, err := run(dir); err == nil {
			t.Errorf("a name with a newline was accepted")
		} else if fe := new(LsFormatError); !errors.As(err, &fe) {
			t.Errorf("a name with a newline: %v", err)
		}
	}
}

// fakeHost is an LsHost whose command and SFTP answers are set by the test.
type fakeHost struct {
	scripts []string
	run     func(script string) (CmdOutput, error)
	sftp    int
	ents    []Entry
}

func (f *fakeHost) host() *LsHost {
	return &LsHost{
		Run: func(ctx context.Context, script string) (CmdOutput, error) {
			f.scripts = append(f.scripts, script)
			return f.run(script)
		},
		SFTP:    func(ctx context.Context, p string) ([]Entry, error) { f.sftp++; return f.ents, nil },
		Missing: func(p string) error { return errors.New("missing " + p) },
		Denied:  func(p string) error { return errors.New("denied " + p) },
	}
}

func TestListerOrderAndMemory(t *testing.T) {
	t.Setenv(EnvListing, "")
	ctx := context.Background()
	line := "-rw-r-----. 1 0 0 7 1797876003 a.trc"
	listing := func(script string) (CmdOutput, error) {
		return CmdOutput{Stdout: lsOut("dir", LsGNU, 0, 1, line)}, nil
	}

	// a host that speaks GNU: one script, which tries the flags itself; the style is then known and the probe is left out
	var l Lister
	f := &fakeHost{run: listing}
	for i := 0; i < 2; i++ {
		ents, err := l.Ls(ctx, "/d", f.host())
		if err != nil || len(ents) != 1 || ents[0].Path != "/d/a.trc" {
			t.Fatalf("listing %d: %+v %v", i, ents, err)
		}
	}
	if len(f.scripts) != 2 || !strings.Contains(f.scripts[0], "ls -dn $f / >") || strings.Contains(f.scripts[1], "ls -dn $f / >") || !strings.Contains(f.scripts[1], "f='--time-style") || f.sftp != 0 {
		t.Errorf("scripts %q, sftp %d", f.scripts, f.sftp)
	}
	if st, cmds := l.Style(); st != LsGNU || !cmds {
		t.Errorf("remembered %q %v", st, cmds)
	}

	// a host that refuses the exec request: SFTP, and the command is not tried again
	l = Lister{}
	f = &fakeHost{ents: []Entry{{Name: "s"}}, run: func(string) (CmdOutput, error) { return CmdOutput{}, ErrExecRefused }}
	for i := 0; i < 3; i++ {
		if ents, err := l.Ls(ctx, "/d", f.host()); err != nil || len(ents) != 1 || ents[0].Name != "s" {
			t.Fatalf("refused %d: %+v %v", i, ents, err)
		}
	}
	if len(f.scripts) != 1 || f.sftp != 3 {
		t.Errorf("after a refused exec: %d scripts, %d sftp", len(f.scripts), f.sftp)
	}

	// a host that answers but does not run the script (sftp-only account, Windows): the same
	l = Lister{}
	f = &fakeHost{ents: []Entry{{Name: "s"}}, run: func(string) (CmdOutput, error) {
		return CmdOutput{Stdout: "This service allows sftp connections only.\n", Status: 1}, nil
	}}
	for i := 0; i < 2; i++ {
		if _, err := l.Ls(ctx, "/d", f.host()); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.scripts) != 1 || f.sftp != 2 {
		t.Errorf("sftp-only account: %d scripts, %d sftp", len(f.scripts), f.sftp)
	}

	// one directory ls cannot say (a name with a newline) goes through SFTP, and nothing is remembered
	l = Lister{}
	bad := true
	f = &fakeHost{ents: []Entry{{Name: "s"}}, run: func(string) (CmdOutput, error) {
		if bad {
			return CmdOutput{Stdout: lsOut("dir", LsGNU, 0, 1, line, line)}, nil
		}
		return CmdOutput{Stdout: lsOut("dir", LsGNU, 0, 1, line)}, nil
	}}
	if ents, err := l.Ls(ctx, "/odd", f.host()); err != nil || ents[0].Name != "s" || f.sftp != 1 || len(f.scripts) != 2 {
		t.Fatalf("odd directory: %+v %v, sftp %d, %d scripts (one retry, then SFTP)", ents, err, f.sftp, len(f.scripts))
	}
	bad = false
	if ents, err := l.Ls(ctx, "/d", f.host()); err != nil || ents[0].Name != "a.trc" || f.sftp != 1 || len(f.scripts) != 3 {
		t.Fatalf("next directory: %+v %v, sftp %d, %d scripts", ents, err, f.sftp, len(f.scripts))
	}
	if _, cmds := l.Style(); !cmds {
		t.Errorf("the odd directory turned the commands off")
	}
}

// A directory that changes while the script runs (a busy trace directory)
// makes the script's two passes disagree once; that must not send the listing
// to SFTP, which is the slow way this exists to avoid.
func TestListerRetriesAChangedDirectory(t *testing.T) {
	t.Setenv(EnvListing, "")
	line := "-rw-r-----. 1 0 0 7 1797876003 a.trc"
	runs := 0
	f := &fakeHost{ents: []Entry{{Name: "s"}}, run: func(string) (CmdOutput, error) {
		runs++
		if runs == 1 { // a file was created after ls read the directory: the count is one more
			return CmdOutput{Stdout: lsOut("dir", LsGNU, 0, 2, line)}, nil
		}
		return CmdOutput{Stdout: lsOut("dir", LsGNU, 0, 1, line)}, nil
	}}
	var l Lister
	ents, err := l.Ls(context.Background(), "/busy", f.host())
	if err != nil || len(ents) != 1 || ents[0].Name != "a.trc" || f.sftp != 0 || runs != 2 {
		t.Fatalf("%+v %v, %d runs, sftp %d", ents, err, runs, f.sftp)
	}
	var fe *LsFormatError
	_, perr := ParseLsOutput(lsOut("dir", LsGNU, 0, 2, line), "/busy", time.Now())
	if !errors.As(perr, &fe) || !fe.Count {
		t.Errorf("a count that disagrees: %v", perr)
	}
	_, perr = ParseLsOutput(lsOut("dir", LsGNU, 0, 1, "nonsense"), "/busy", time.Now())
	if !errors.As(perr, &fe) || fe.Count {
		t.Errorf("garbage is not a count problem: %v", perr)
	}
}

// TestListerDoesNotHideErrors: what the host says about the path is the answer; a failure of the connection is the
// caller's as it is. Neither is followed by an SFTP listing or a second command.
func TestListerDoesNotHideErrors(t *testing.T) {
	t.Setenv(EnvListing, "")
	ctx := context.Background()
	for kind, want := range map[string]string{"missing": "missing /d", "denied": "denied /d"} {
		var l Lister
		f := &fakeHost{run: func(string) (CmdOutput, error) { return CmdOutput{Stdout: lsOut(kind, LsPOSIX, 0, 0)}, nil }}
		if _, err := l.Ls(ctx, "/d", f.host()); err == nil || err.Error() != want || f.sftp != 0 || len(f.scripts) != 1 {
			t.Errorf("%s: %v, %d sftp, %d scripts", kind, err, f.sftp, len(f.scripts))
		}
	}
	closed, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := closed.Addr().String()
	closed.Close()
	_, dialErr := (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "tcp", addr)
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	for name, err := range map[string]error{
		"unreachable": dialErr,
		"cancelled":   context.Canceled,
		"ssh's 255":   &stderrErr{255, "oracle@db1: Permission denied (publickey)."},
		"dropped":     errors.New("wait: remote command exited without exit status or exit signal"),
	} {
		var l Lister
		f := &fakeHost{run: func(string) (CmdOutput, error) { return CmdOutput{}, err }}
		_, got := l.Ls(cancelled, "/d", f.host())
		if got != err || f.sftp != 0 || len(f.scripts) != 1 {
			t.Errorf("%s: %v, %d sftp, %d scripts", name, got, f.sftp, len(f.scripts))
		}
		if name == "unreachable" && !Unreachable(got) {
			t.Errorf("an unreachable host stopped being one: %v", got)
		}
		if st, cmds := l.Style(); st != "" || !cmds {
			t.Errorf("%s was remembered: %q %v", name, st, cmds)
		}
	}
}

func TestListerEnv(t *testing.T) {
	ctx := context.Background()
	t.Setenv(EnvListing, "sftp")
	var l Lister
	f := &fakeHost{ents: []Entry{{Name: "s"}}, run: func(string) (CmdOutput, error) { return CmdOutput{}, errors.New("must not run") }}
	if ents, err := l.Ls(ctx, "/d", f.host()); err != nil || ents[0].Name != "s" || len(f.scripts) != 0 {
		t.Errorf("sftp: %+v %v, %d scripts", ents, err, len(f.scripts))
	}
	t.Setenv(EnvListing, "posix")
	l = Lister{}
	f = &fakeHost{run: func(string) (CmdOutput, error) {
		return CmdOutput{Stdout: lsOut("dir", LsPOSIX, 0, 1, "-rw-r--r-- 1 0 0 7 Oct 25 09:11 a.trc")}, nil
	}}
	if ents, err := l.Ls(ctx, "/d", f.host()); err != nil || len(ents) != 1 || strings.Contains(f.scripts[0], "ls -dn") || strings.Contains(f.scripts[0], "f='--time-style") {
		t.Errorf("posix: %+v %v, %q", ents, err, f.scripts)
	}
}
