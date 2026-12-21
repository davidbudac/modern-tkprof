package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
	"github.com/davidbudac/modern-tkprof/internal/unpack/packtest"
)

// remoteInputs is a host (the in-process ssh server serves the test's own file
// system), the cache of the copies, and the lines resolveInputs wrote.
type remoteInputs struct {
	t     *testing.T
	srv   *sshtest.Server
	fp    *remote.FakePrompter
	cache string
	log   *bytes.Buffer
	host  string // a directory standing for the host's trace directory
}

func newRemoteInputs(t *testing.T) *remoteInputs {
	t.Helper()
	srv, fp := sshFixture(t)
	r := &remoteInputs{t: t, srv: srv, fp: fp, cache: t.TempDir(), log: &bytes.Buffer{}, host: t.TempDir()}
	t.Setenv("MTKPROF_CACHE", r.cache)
	oldTransport := remoteTransport // the tests that call resolveInputs themselves do not register the flag
	remoteTransport = "lib"
	t.Cleanup(func() { remoteTransport = oldTransport })
	oldLog := resolveLog
	resolveLog = r.log
	oldOrigins := remoteOrigins
	remoteOrigins = map[string]string{}
	t.Cleanup(func() { resolveLog, remoteOrigins = oldLog, oldOrigins })
	return r
}

// spec is the remote name of the file at path on the host.
func (r *remoteInputs) spec(path string) string {
	return "oracle@" + r.srv.Host + ":" + strconv.Itoa(r.srv.Port) + ":" + path
}

// put copies a fixture of testdata/traces/19c to <host>/<dir>/<name>.
func (r *remoteInputs) put(fixture, dir, name string) string {
	r.t.Helper()
	b, err := os.ReadFile(filepath.Join("../../testdata/traces/19c", fixture))
	if err != nil {
		r.t.Fatal(err)
	}
	p := filepath.Join(r.host, dir, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		r.t.Fatal(err)
	}
	if err := os.WriteFile(p, b, 0o644); err != nil {
		r.t.Fatal(err)
	}
	return p
}

// copyDir is the folder of the copies of this host.
func (r *remoteInputs) copyDir() string {
	return filepath.Join(r.cache, "remote", remote.Target{User: "oracle", Host: r.srv.Host, Port: r.srv.Port}.DirName())
}

// copyOf is where the copy of the host's file p goes.
func (r *remoteInputs) copyOf(p string) string {
	r.t.Helper()
	c, err := remote.CopyPath(r.copyDir(), p)
	if err != nil {
		r.t.Fatal(err)
	}
	return c
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// TestRemoteInputReport: `report user@host:/path` reads a copy made in the
// cache and prints what `report` of the file itself prints; the copy is
// 0600 in a 0700 folder named for the target and the directory; a second run
// copies nothing, a partial copy is resumed; one stderr line says where the
// copy went.
func TestRemoteInputReport(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "u01/trace", "basic_binds.trc")
	out := filepath.Join(t.TempDir(), "remote.txt")
	if err := cmdReport([]string{r.spec(host), "-transport", "lib", "-o", out}); err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(t.TempDir(), "local.txt")
	if err := cmdReport([]string{host, "-o", local}); err != nil {
		t.Fatal(err)
	}
	if a, b := readFile(t, out), readFile(t, local); a != b {
		t.Errorf("the report of the remote file differs from that of the file itself (%d and %d bytes)", len(a), len(b))
	}
	cp := r.copyOf(host)
	if want := filepath.Join(r.cache, "remote", "oracle@"+r.srv.Host+"@"+strconv.Itoa(r.srv.Port), remote.DirHash(host), "basic_binds.trc"); cp != want {
		t.Errorf("copy path %s, want %s", cp, want)
	}
	if readFile(t, cp) != readFile(t, host) {
		t.Errorf("the copy differs from the file")
	}
	if runtime.GOOS != "windows" {
		for p, want := range map[string]os.FileMode{cp: 0o600, filepath.Dir(cp): 0o700, r.copyDir(): 0o700} {
			if fi, err := os.Stat(p); err != nil || fi.Mode().Perm() != want {
				t.Errorf("%s: %v %v, want %v", p, fi, err, want)
			}
		}
	}
	if want := "mtkprof: " + r.spec(host) + " -> " + cp + "\n"; r.log.String() != want {
		t.Errorf("stderr lines %q, want %q", r.log.String(), want)
	}

	// the second run copies nothing: the copy is not written (its time stays)
	old := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
	if err := os.Chtimes(cp, old, old); err != nil {
		t.Fatal(err)
	}
	r.log.Reset()
	if err := cmdReport([]string{r.spec(host), "-transport", "lib", "-o", out}); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(cp); !fi.ModTime().Equal(old) {
		t.Errorf("the second run wrote the copy (mtime %v)", fi.ModTime())
	}
	if a, b := readFile(t, out), readFile(t, local); a != b {
		t.Errorf("the second report differs")
	}
	// a copy that stopped halfway is resumed
	if err := os.Truncate(cp, 1234); err != nil {
		t.Fatal(err)
	}
	if err := cmdReport([]string{r.spec(host), "-transport", "lib", "-o", out}); err != nil {
		t.Fatal(err)
	}
	if readFile(t, cp) != readFile(t, host) || readFile(t, out) != readFile(t, local) {
		t.Errorf("the partial copy was not completed")
	}
}

// TestRemoteInputSchemes: the ssh:// form names the same file as the scp form
// (the same copy, the same report).
func TestRemoteInputSchemes(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "d", "basic_binds.trc")
	url := "ssh://oracle@" + r.srv.Host + ":" + strconv.Itoa(r.srv.Port) + host
	got, err := resolveInputs([]string{url}, false)
	if err != nil {
		t.Fatal(err)
	}
	if want := r.copyOf(host); !slices.Equal(got, []string{want}) {
		t.Errorf("resolved %v, want %s", got, want)
	}
	if remoteOrigins[got[0]] != r.spec(host) {
		t.Errorf("origin %q, want the scp form %q", remoteOrigins[got[0]], r.spec(host))
	}
}

// TestRemoteInputsLocalUntouched: a local argument is returned as it is, with
// no connection; a local file wins over a remote-looking name.
func TestRemoteInputsLocalUntouched(t *testing.T) {
	r := newRemoteInputs(t)
	args := []string{"a.trc", "dir/b.trc", `C:/x.trc`, "oracle@dbhost:2200", "dir/a@b:c"}
	got, err := resolveInputs(args, false)
	if err != nil || !slices.Equal(got, args) || len(r.fp.Prompts()) != 0 {
		t.Errorf("got %v, %v, prompts %v", got, err, r.fp.Prompts())
	}
	dir := t.TempDir()
	t.Chdir(dir)
	name := "oracle@" + r.srv.Host + ":" + strconv.Itoa(r.srv.Port) + ":" // a directory of this name: the argument below is a relative local path
	if runtime.GOOS == "windows" {
		t.Skip("a colon in a file name")
	}
	if err := os.MkdirAll(filepath.Join(dir, name, "tmp"), 0o755); err != nil {
		t.Fatal(err)
	}
	p := name + "/tmp/x.trc"
	if err := os.WriteFile(p, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err = resolveInputs([]string{p}, false)
	if err != nil || got[0] != p || len(r.fp.Prompts()) != 0 {
		t.Errorf("an existing local file %q was taken for a remote one: %v %v", p, got, err)
	}
	// an argument of the form that cannot be used says so
	if _, err := resolveInputs([]string{"ssh://oracle:secret@h/x.trc"}, false); err == nil || !strings.Contains(err.Error(), "password") {
		t.Errorf("password in the URL: %v", err)
	}
}

// TestRemoteInputSameName: two files of one name in two directories of the
// host are two copies and two different reports.
func TestRemoteInputSameName(t *testing.T) {
	r := newRemoteInputs(t)
	a := r.put("basic_binds.trc", "one", "x.trc")
	b := r.put("bind_types.trc", "two", "x.trc")
	outs := map[string]string{}
	for name, p := range map[string]string{"a": a, "b": b} {
		out := filepath.Join(t.TempDir(), name+".txt")
		if err := cmdReport([]string{r.spec(p), "-transport", "lib", "-o", out}); err != nil {
			t.Fatal(err)
		}
		local := filepath.Join(t.TempDir(), name+"-local.txt")
		if err := cmdReport([]string{p, "-o", local}); err != nil {
			t.Fatal(err)
		}
		if readFile(t, out) != readFile(t, local) {
			t.Errorf("%s: the report of the remote file differs from that of the file itself", name)
		}
		outs[name] = readFile(t, out)
	}
	if outs["a"] == outs["b"] {
		t.Errorf("two different traces gave one report")
	}
	ca, cb := r.copyOf(a), r.copyOf(b)
	if ca == cb || filepath.Dir(ca) == filepath.Dir(cb) {
		t.Errorf("the copies share a folder: %s %s", ca, cb)
	}
	if readFile(t, ca) != readFile(t, a) || readFile(t, cb) != readFile(t, b) {
		t.Errorf("a copy holds the other file")
	}
}

// TestRemoteInputOutputNames: the outputs of a remote input take its base
// name and land in the current directory, never in the cache.
func TestRemoteInputOutputNames(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "u01/trace", "basic_binds.trc")
	spec := r.spec(host)
	cwd := t.TempDir()
	t.Chdir(cwd)

	if err := cmdDefault([]string{spec, "-transport", "lib", "-top", "3"}); err != nil {
		t.Fatal(err)
	}
	if err := cmdHTML([]string{spec, "-transport", "lib"}); err != nil {
		t.Fatal(err)
	}
	if err := cmdExport([]string{spec, "-transport", "lib"}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"basic_binds.trc.txt", "basic_binds.trc.html", "basic_binds.html", "basic_binds.csv"} {
		if _, err := os.Stat(filepath.Join(cwd, p)); err != nil {
			t.Errorf("%s not written in the current directory: %v", p, err)
		}
	}
	// nothing the commands write names the cache
	if err := cmdBrief([]string{spec, "-transport", "lib", "-o", "brief.md"}); err != nil {
		t.Fatal(err)
	}
	if err := cmdRefScript([]string{spec, "-transport", "lib", "-o", "ref.sql"}); err != nil {
		t.Fatal(err)
	}
	filepath.WalkDir(cwd, func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() && strings.Contains(readFile(t, p), r.cache) {
			t.Errorf("%s names the cache directory %s", p, r.cache)
		}
		return nil
	})
	if es := copiesIn(filepath.Dir(r.copyOf(host))); len(es) != 1 || es[0] != "basic_binds.trc" {
		t.Errorf("the folder of the copy holds %v, want the copy only", es)
	}
	if outBase([]string{spec}) != "basic_binds" || defaultOut([]string{spec}) != "basic_binds.trc" {
		t.Errorf("outBase %q, defaultOut %q", outBase([]string{spec}), defaultOut([]string{spec}))
	}
	c, err := parseRefArgs([]string{"-db", "scott@dbhost/orcl", spec})
	if err != nil || c.out != "basic_binds.ref" || !slices.Equal(c.files, []string{spec}) {
		t.Errorf("ref: out %q files %v %v", c.out, c.files, err)
	}
	// the copy is not where the outputs are, and the file is named in what reads it again
	if filepath.Dir(r.copyOf(host)) == cwd {
		t.Errorf("the copy is in the current directory")
	}
}

// TestRemoteInputDocumentNames: the document shows the remote name of the
// file, not the path of the copy.
func TestRemoteInputDocumentNames(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "u01/trace", "basic_binds.trc")
	out := filepath.Join(t.TempDir(), "doc.json")
	if err := cmdJSON([]string{r.spec(host), "-transport", "lib", "-facts=false", "-o", out}); err != nil {
		t.Fatal(err)
	}
	var d struct {
		File struct {
			Path  string
			Files []struct{ Path, Name string }
		}
	}
	if err := json.Unmarshal([]byte(readFile(t, out)), &d); err != nil {
		t.Fatal(err)
	}
	if d.File.Path != r.spec(host) || len(d.File.Files) != 1 || d.File.Files[0].Path != r.spec(host) || d.File.Files[0].Name != "basic_binds.trc" {
		t.Errorf("file %+v, want the path %s", d.File, r.spec(host))
	}
	if strings.Contains(readFile(t, out), r.cache) {
		t.Errorf("the document names the cache %s", r.cache)
	}
}

// TestRemoteInputSeveral: files of one host are copied over one connection;
// compare takes two.
func TestRemoteInputSeveral(t *testing.T) {
	r := newRemoteInputs(t)
	a := r.put("basic_binds.trc", "one", "a.trc")
	b := r.put("bind_types.trc", "two", "b.trc")
	got, err := resolveInputs([]string{r.spec(a), "local.trc", r.spec(b)}, false)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{r.copyOf(a), "local.trc", r.copyOf(b)}; !slices.Equal(got, want) {
		t.Errorf("resolved %v, want %v", got, want)
	}
	if k := r.fp.Kinds(); !slices.Equal(k, []string{"hostkey", "password"}) {
		t.Errorf("prompts %v: want one connection for the host", k)
	}
	if n := strings.Count(r.log.String(), "\n"); n != 2 {
		t.Errorf("%d lines %q, want one per file", n, r.log.String())
	}

	out := filepath.Join(t.TempDir(), "cmp.txt")
	if err := cmdCompare([]string{r.spec(a), r.spec(b), "-transport", "lib", "-o", out}); err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(t.TempDir(), "cmp-local.txt")
	if err := cmdCompare([]string{a, b, "-o", local}); err != nil {
		t.Fatal(err)
	}
	if readFile(t, out) != readFile(t, local) {
		t.Errorf("the comparison of remote files differs from that of the files")
	}
	if k := r.fp.Kinds(); !slices.Equal(k, []string{"hostkey", "password", "password"}) {
		t.Errorf("prompts %v: want one more connection for compare", k)
	}
	t.Chdir(t.TempDir())
	if err := cmdCompareDoc("html", []string{r.spec(a), r.spec(b), "-transport", "lib"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat("a-vs-b.html"); err != nil {
		t.Errorf("the comparison page is not named for the base names: %v", err)
	}
	if err := cmdCompareDoc("json", []string{r.spec(a), r.spec(b), "-transport", "lib", "-facts=false", "-o", "cmp.json"}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"a-vs-b.html", "cmp.json"} {
		if strings.Contains(readFile(t, p), r.cache) {
			t.Errorf("%s names the cache directory", p)
		}
	}
	var cd struct {
		Compare struct {
			A, B struct{ File struct{ Path string } }
			Diff struct{ A, B struct{ Path string } }
		}
	}
	if err := json.Unmarshal([]byte(readFile(t, "cmp.json")), &cd); err != nil {
		t.Fatal(err)
	}
	if c := cd.Compare; c.A.File.Path != r.spec(a) || c.B.File.Path != r.spec(b) || c.Diff.A.Path != r.spec(a) || c.Diff.B.Path != r.spec(b) {
		t.Errorf("comparison paths %+v, want the remote names", c)
	}
}

// TestRemoteInputRefused: a remote directory is refused with the way out, a
// missing file names its path, a command that cannot ask for a password
// says to fetch first.
func TestRemoteInputRefused(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "dir", "x.trc")
	dir := filepath.Dir(host)
	err := cmdReport([]string{r.spec(dir), "-transport", "lib", "-o", filepath.Join(t.TempDir(), "o.txt")})
	if err == nil || !strings.Contains(err.Error(), "name the trace files") || !strings.Contains(err.Error(), dir) {
		t.Errorf("remote directory: %v", err)
	}
	if _, serr := os.Stat(r.copyDir()); serr == nil {
		if es, _ := os.ReadDir(r.copyDir()); len(es) != 0 {
			t.Errorf("a directory left %v in the cache", es)
		}
	}
	missing := filepath.Join(dir, "missing.trc")
	err = cmdReport([]string{r.spec(missing), "-transport", "lib", "-o", filepath.Join(t.TempDir(), "o.txt")})
	if err == nil || !strings.Contains(err.Error(), missing) {
		t.Errorf("missing file: %v", err)
	}
	if err := cmdOpen([]string{r.spec(host)}); err == nil || !strings.Contains(err.Error(), "remote file") {
		t.Errorf("open: %v", err)
	}
	if err := cmdMCP([]string{r.spec(host)}); err == nil || !strings.Contains(err.Error(), "remote file") || !strings.Contains(err.Error(), "mtkprof fetch oracle@") {
		t.Errorf("mcp: %v", err)
	}
	// fetch and follow take the target and the path apart
	for cmd, f := range map[string]func([]string, *bytes.Buffer, *bytes.Buffer) error{
		"fetch":  func(a []string, o, e *bytes.Buffer) error { return fetchMain(a, o, e) },
		"follow": func(a []string, o, e *bytes.Buffer) error { return followMain(a, o, e) },
	} {
		err := f([]string{r.spec(host)}, &bytes.Buffer{}, &bytes.Buffer{})
		if err == nil || !strings.Contains(err.Error(), "mtkprof "+cmd+" oracle@"+r.srv.Host+":"+strconv.Itoa(r.srv.Port)+" "+host) {
			t.Errorf("%s with the file form: %v", cmd, err)
		}
	}
}

// TestRemoteInputInterrupted: Ctrl-C ends the copy with a message that says to
// run again.
func TestRemoteInputInterrupted(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "d", "x.trc")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	old := cliContext
	cliContext = func() (context.Context, context.CancelFunc) { return ctx, cancel }
	t.Cleanup(func() { cliContext = old })
	_, err := resolveInputs([]string{r.spec(host)}, false)
	if err == nil || !strings.Contains(err.Error(), "interrupted") || !strings.Contains(err.Error(), "run again") {
		t.Errorf("interrupted: %v", err)
	}
}

// TestRemoteInputChain: the file a trace continues in is copied next to the
// copy of the first, unless -no-follow; a part the host does not have is a
// note.
func TestRemoteInputChain(t *testing.T) {
	r := newRemoteInputs(t)
	part1 := r.put("midtrace_start_part1.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start_part1.trc")
	part2 := r.put("midtrace_start.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start.trc")
	spec := r.spec(part1)

	out := filepath.Join(t.TempDir(), "doc.json")
	if err := cmdJSON([]string{spec, "-transport", "lib", "-facts=false", "-o", out}); err != nil {
		t.Fatal(err)
	}
	var d struct {
		File struct {
			Files []struct {
				Path     string
				Followed bool
			}
		}
	}
	if err := json.Unmarshal([]byte(readFile(t, out)), &d); err != nil {
		t.Fatal(err)
	}
	if len(d.File.Files) != 2 || d.File.Files[0].Path != spec || d.File.Files[1].Path != r.spec(part2) || !d.File.Files[1].Followed {
		t.Errorf("files %+v, want the first file and the part it continues in", d.File.Files)
	}
	if readFile(t, r.copyOf(part2)) != readFile(t, part2) {
		t.Errorf("the part is not copied next to the first file: %v", d.File.Files)
	}
	if strings.Contains(readFile(t, out), r.cache) {
		t.Errorf("the document of the chain names the cache directory")
	}
	if want := "mtkprof: " + r.spec(part2) + " -> " + r.copyOf(part2) + "\n"; !strings.Contains(r.log.String(), want) {
		t.Errorf("stderr lines %q, want %q among them", r.log.String(), want)
	}

	// both parts named: each is copied once, as an input
	both := newRemoteInputs(t)
	b1 := both.put("midtrace_start_part1.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start_part1.trc")
	b2 := both.put("midtrace_start.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start.trc")
	if err := cmdJSON([]string{both.spec(b1), both.spec(b2), "-transport", "lib", "-facts=false", "-o", out}); err != nil {
		t.Fatal(err)
	}
	d.File.Files = nil
	if err := json.Unmarshal([]byte(readFile(t, out)), &d); err != nil {
		t.Fatal(err)
	}
	if len(d.File.Files) != 2 || d.File.Files[1].Followed || strings.Count(both.log.String(), " -> ") != 2 {
		t.Errorf("files %+v, lines %q: want the two named files, copied once each", d.File.Files, both.log.String())
	}

	// -no-follow reads the first file alone and copies nothing else
	other := newRemoteInputs(t)
	p1 := other.put("midtrace_start_part1.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start_part1.trc")
	other.put("midtrace_start.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start.trc")
	if err := cmdJSON([]string{other.spec(p1), "-transport", "lib", "-facts=false", "-no-follow", "-o", out}); err != nil {
		t.Fatal(err)
	}
	if es := copiesIn(filepath.Dir(other.copyOf(p1))); len(es) != 1 {
		t.Errorf("-no-follow copied %v", es)
	}

	// the second file alone on a host that lacks the first: a note, and the report still reads
	lone := newRemoteInputs(t)
	l2 := lone.put("midtrace_start.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start.trc")
	loneDoc := filepath.Join(t.TempDir(), "lone.json")
	if err := cmdJSON([]string{lone.spec(l2), "-transport", "lib", "-facts=false", "-o", loneDoc}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(readFile(t, loneDoc), lone.cache) {
		t.Errorf("the document of the lone part names the cache directory")
	}
	if want := "mtkprof: note: cdb1_ora_134416_mtk_midtrace_start.trc continues cdb1_ora_134416_mtk_midtrace_start_part1.trc: not found on the host\n"; !strings.Contains(lone.log.String(), want) {
		t.Errorf("stderr lines %q, want %q among them", lone.log.String(), want)
	}
}

// TestIsTraceArgRemote: a remote file starts the default command; the target
// alone (what fetch and follow take) does not.
func TestIsTraceArgRemote(t *testing.T) {
	for a, want := range map[string]bool{
		"oracle@dbhost:/u01/x.trc": true, "oracle@dbhost:2200:/u01/x.trc": true, "ssh://oracle@dbhost/u01/x.trc": true,
		"ssh://dbhost/x.trc": true, // meant to be remote: the error says what is missing
		"oracle@dbhost:2200": false, "oracle@dbhost": false,
	} {
		if got := isTraceArg(a); got != want {
			t.Errorf("isTraceArg(%q) = %v", a, got)
		}
	}
}

// TestRemoteInputProcess runs the binary: stdout holds the report and
// nothing else, stderr the one line, the prompts are answered from stdin.
func TestRemoteInputProcess(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "u01/trace", "basic_binds.trc")
	run := func(args ...string) (string, string) {
		t.Helper()
		cmd := mtkprof(t, nil, args...)
		cmd.Stdin = strings.NewReader("yes\npw\n")
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			t.Fatalf("%v: %s", err, stderr.String())
		}
		return stdout.String(), stderr.String()
	}
	stdout, stderr := run("report", r.spec(host), "-transport", "lib")
	want, _ := run("report", host)
	if stdout != want {
		t.Errorf("stdout of the report of the remote file differs from that of the file (%d and %d bytes)", len(stdout), len(want))
	}
	// (the password prompt of a pipe has no newline, so the line is not anchored at a line start)
	line := regexp.MustCompile(`mtkprof: ` + regexp.QuoteMeta(r.spec(host)) + ` -> ` + regexp.QuoteMeta(r.copyOf(host)) + `\n`)
	if !line.MatchString(stderr) || strings.Count(stderr, " -> ") != 1 || strings.Contains(stdout, "mtkprof: ") || strings.Contains(stderr, "\r") {
		t.Errorf("stderr %q", stderr)
	}
	// lint names the remote file, and reads it alone
	lintOut, _ := run("lint", r.spec(host), "-transport", "lib")
	if !strings.HasPrefix(lintOut, "file: "+r.spec(host)+"\n") {
		t.Errorf("lint: %q", lintOut)
	}
	// a file the host does not have: exit 1
	cmd := mtkprof(t, nil, "report", "oracle@"+r.srv.Host+":"+strconv.Itoa(r.srv.Port)+":/nonexistent/x.trc", "-transport", "lib")
	cmd.Stdin = strings.NewReader("yes\npw\n")
	err := cmd.Run()
	if ee, ok := err.(*exec.ExitError); !ok || ee.ExitCode() != 1 {
		t.Errorf("missing remote file: %v", err)
	}
}

// TestRemoteInputServe: `serve user@host:/path` serves the report of the copy
// (also with -slice and -spill), the line endpoints read the copy, and the
// document names the remote file.
func TestRemoteInputServe(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "u01/trace", "basic_binds.trc")
	for name, flags := range map[string][]string{
		"plain": nil, "slice": {"-slice"}, "spill": {"-spill=" + t.TempDir()},
	} {
		t.Run(name, func(t *testing.T) {
			cmd := mtkprof(t, nil, append([]string{"serve", r.spec(host), "-transport", "lib", "-addr", "127.0.0.1:0"}, flags...)...)
			cmd.Stdin = strings.NewReader("yes\npw\n")
			var stderr syncBuf
			cmd.Stderr = &stderr
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
			re := regexp.MustCompile(`serving (\S+) at (http://\S+/)\n`)
			var base string
			for deadline := time.Now().Add(10 * time.Second); base == ""; time.Sleep(20 * time.Millisecond) {
				if m := re.FindStringSubmatch(stderr.String()); m != nil {
					base = m[2]
					if m[1] != r.spec(host) {
						t.Errorf("serving %q, want the remote name %q", m[1], r.spec(host))
					}
				}
				if time.Now().After(deadline) {
					t.Fatalf("no serving line: %s", stderr.String())
				}
			}
			get := func(path string) []byte {
				t.Helper()
				resp, err := http.Get(base + path)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				b, _ := io.ReadAll(resp.Body)
				if resp.StatusCode != 200 {
					t.Fatalf("%s: %d %s", path, resp.StatusCode, b)
				}
				return b
			}
			var d struct {
				File struct{ Path string }
			}
			if err := json.Unmarshal(get("api/doc"), &d); err != nil || d.File.Path != r.spec(host) {
				t.Errorf("document file path %q (%v), want %q", d.File.Path, err, r.spec(host))
			}
			if b := get("api/lines?file=0&from=1&n=3"); !bytes.Contains(b, []byte("Trace file")) {
				t.Errorf("lines of the copy: %s", b)
			}
		})
	}
}

// TestRemoteInputOtherCommands: pivot, plan and lint take a remote file and
// answer what they answer for the file itself.
func TestRemoteInputOtherCommands(t *testing.T) {
	r := newRemoteInputs(t)
	host := r.put("basic_binds.trc", "u01/trace", "basic_binds.trc")
	for name, args := range map[string][]string{
		"pivot": {"-by", "stmt", "-top", "3"},
		"plan":  {"-list"},
	} {
		run := func(cmd func([]string) error, in string) string {
			out := filepath.Join(t.TempDir(), name+".txt")
			if err := cmd([]string{in, "-o", out, "-transport", "lib"}); err != nil {
				t.Fatalf("%s %s: %v", name, in, err)
			}
			return readFile(t, out)
		}
		cmd := map[string]func([]string) error{
			"pivot": func(a []string) error { return cmdPivot(append(a, args...)) },
			"plan":  func(a []string) error { return cmdPlan(append(a, args...)) },
		}[name]
		got, want := run(cmd, r.spec(host)), run(cmd, host)
		if got != want || got == "" {
			t.Errorf("%s of the remote file: %d bytes, of the file %d", name, len(got), len(want))
		}
	}
}

// copiesIn are the names of the copies in dir: its files without their completeness markers.
func copiesIn(dir string) []string {
	var out []string
	es, _ := os.ReadDir(dir)
	for _, e := range es {
		if !strings.HasSuffix(e.Name(), remote.MarkSuffix) {
			out = append(out, e.Name())
		}
	}
	return out
}

// TestRemoteInputOffline: with the host away and a complete copy from an
// earlier run, the command reads the copy: one stderr line says so, stdout and
// the exit status are those of a run that copied it. A set with a file that has
// no complete copy fails with the connection error and names the file.
func TestRemoteInputOffline(t *testing.T) {
	r := newRemoteInputs(t)
	a := r.put("basic_binds.trc", "u01/trace", "a.trc")
	b := r.put("io_waits.trc", "u01/trace", "b.trc")
	c := r.put("level_1.trc", "u01/trace", "c.trc") // never copied
	run := func(args ...string) (string, string, error) {
		t.Helper()
		cmd := mtkprof(t, nil, append(args, "-transport", "lib")...)
		cmd.Stdin = strings.NewReader("yes\npw\n")
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		return stdout.String(), stderr.String(), err
	}
	online, onlineErr, err := run("report", r.spec(a), r.spec(b))
	if err != nil {
		t.Fatalf("online: %v %s", err, onlineErr)
	}
	for _, p := range []string{a, b} {
		if mk, ok := remote.ReadMark(r.copyOf(p)); !ok || mk.Size != int64(len(readFile(t, p))) {
			t.Fatalf("no marker on the copy of %s: %+v", p, mk)
		}
	}
	r.srv.Close()

	stdout, stderr, err := run("report", r.spec(a), r.spec(b))
	if err != nil {
		t.Fatalf("offline: %v\n%s", err, stderr)
	}
	// the report reads the same bytes: same stdout; the only change is the stderr
	if stdout != online || stdout == "" {
		t.Errorf("stdout differs from the online run (%d and %d bytes)", len(stdout), len(online))
	}
	if strings.Contains(stderr, " -> ") {
		t.Errorf("a copy was said to be made: %q", stderr)
	}
	for _, p := range []string{a, b} {
		mk, _ := remote.ReadMark(r.copyOf(p))
		re := regexp.MustCompile(`(?m)^mtkprof: ` + regexp.QuoteMeta(remote.Target{User: "oracle", Host: r.srv.Host, Port: r.srv.Port}.String()) +
			` is unreachable \([^)\n]*(refused|dial)[^\n]*\); reading the copy of ` + regexp.QuoteMeta(mk.CopiedAt.Local().Format("2006-01-02 15:04")) + `: ` + regexp.QuoteMeta(r.copyOf(p)) + `$`)
		if !re.MatchString(stderr) {
			t.Errorf("stderr %q lacks the line of %s", stderr, p)
		}
	}
	if n := strings.Count(stderr, "mtkprof: "); n != 2 {
		t.Errorf("%d lines on stderr, want one per file: %q", n, stderr)
	}
	// the same in process, with the document showing the remote names
	out := filepath.Join(t.TempDir(), "o.json")
	r.log.Reset()
	if err := cmdJSON([]string{r.spec(a), "-transport", "lib", "-facts=false", "-o", out}); err != nil {
		t.Fatal(err)
	}
	var d struct {
		File struct{ Path string }
	}
	if err := json.Unmarshal([]byte(readFile(t, out)), &d); err != nil || d.File.Path != r.spec(a) {
		t.Errorf("document path %q (%v), want %s", d.File.Path, err, r.spec(a))
	}

	// a set with a file that was never copied: the connection error and the file's name, exit 1
	_, stderr, err = run("report", r.spec(a), r.spec(c))
	var ee *exec.ExitError
	if !errors.As(err, &ee) || ee.ExitCode() != 1 || !strings.Contains(stderr, "no complete copy") || !strings.Contains(stderr, c) || strings.Contains(stderr, "reading the copy") {
		t.Errorf("a set with a file never copied: %v %q", err, stderr)
	}
	if !strings.Contains(stderr, "refused") && !strings.Contains(stderr, "dial") {
		t.Errorf("the connection error is missing: %q", stderr)
	}
	// a copy cancelled halfway
	os.Truncate(r.copyOf(b), 5000)
	os.Remove(remote.MarkPath(r.copyOf(b)))
	_, stderr, err = run("report", r.spec(b))
	if !errors.As(err, &ee) || !strings.Contains(stderr, "no complete copy") || !strings.Contains(stderr, b) {
		t.Errorf("a partial copy: %v %q", err, stderr)
	}
}

// TestRemoteInputOfflineChain: the chain parts an earlier run copied are read
// when the host is away.
func TestRemoteInputOfflineChain(t *testing.T) {
	r := newRemoteInputs(t)
	part1 := r.put("midtrace_start_part1.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start_part1.trc")
	r.put("midtrace_start.trc", "u01/trace", "cdb1_ora_134416_mtk_midtrace_start.trc")
	onlineOut := filepath.Join(t.TempDir(), "on.json")
	if err := cmdJSON([]string{r.spec(part1), "-transport", "lib", "-facts=false", "-o", onlineOut}); err != nil {
		t.Fatal(err)
	}
	r.srv.Close()
	r.log.Reset()
	out := filepath.Join(t.TempDir(), "off.json")
	if err := cmdJSON([]string{r.spec(part1), "-transport", "lib", "-facts=false", "-o", out}); err != nil {
		t.Fatal(err)
	}
	var on, off struct {
		File struct {
			Files []struct{ Name, Path string }
		}
	}
	json.Unmarshal([]byte(readFile(t, onlineOut)), &on)
	json.Unmarshal([]byte(readFile(t, out)), &off)
	if len(off.File.Files) != 2 || !slices.Equal(namesOf(on.File.Files), namesOf(off.File.Files)) {
		t.Errorf("offline files %+v, online %+v", off.File.Files, on.File.Files)
	}
	if !strings.Contains(r.log.String(), "is unreachable") || strings.Contains(r.log.String(), "note:") {
		t.Errorf("stderr %q", r.log.String())
	}
	if want := r.spec(filepath.Join(filepath.Dir(part1), "cdb1_ora_134416_mtk_midtrace_start.trc")); off.File.Files[1].Path != want {
		t.Errorf("the part is shown as %q, want %q", off.File.Files[1].Path, want)
	}
}

func namesOf(fs []struct{ Name, Path string }) []string {
	var out []string
	for _, f := range fs {
		out = append(out, f.Name)
	}
	return out
}

// TestRemoteInputInsideArchive: x.zip/a.trc, the local form of one file of a
// zip, names a file inside an archive when the host has x.zip as a file. The
// refusal names the archive and gives the two commands that work (fetch the
// archive, read the member in the copy), and they are run here as printed; a
// real directory called x.zip is no archive (the host says so), and a
// missing file below one is a missing file; a compressed file named as such
// gets the same commands.
func TestRemoteInputInsideArchive(t *testing.T) {
	r := newRemoteInputs(t)
	plain := r.put("basic_binds.trc", "src", "a.trc")
	arch := filepath.Join(r.host, "arch", "x.zip")
	os.MkdirAll(filepath.Dir(arch), 0o755)
	packtest.Zip(t, arch, packtest.Member{Name: "a.trc", Src: plain}, packtest.Member{Name: "sub/b.trc", Src: plain})
	out := filepath.Join(t.TempDir(), "o.txt")
	target := "oracle@" + r.srv.Host + ":" + strconv.Itoa(r.srv.Port)

	for _, member := range []string{"a.trc", "sub/b.trc"} {
		r.log.Reset()
		err := cmdReport([]string{r.spec(arch + "/" + member), "-transport", "lib", "-o", out})
		want := []string{r.spec(arch + "/" + member), "is inside the archive " + r.spec(arch), "an archive is not opened from a host",
			"mtkprof fetch " + target + " " + arch + " -o dir, then mtkprof report dir/x.zip/" + member}
		for _, w := range want {
			if err == nil || !strings.Contains(err.Error(), w) {
				t.Errorf("%s: %v\nwant it to hold %q", member, err, w)
			}
		}
		if es, _ := os.ReadDir(r.copyDir()); len(es) != 0 {
			t.Errorf("the refusal left %v in the cache", es)
		}
	}

	// the commands the message gives work as printed: fetch the archive, report the member in the copy
	dir := t.TempDir()
	if err := fetchMain([]string{target, arch, "-o", dir, "-transport", "lib"}, &bytes.Buffer{}, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	local, direct := filepath.Join(t.TempDir(), "local.txt"), filepath.Join(t.TempDir(), "direct.txt")
	if err := cmdReport([]string{filepath.Join(dir, "x.zip", "a.trc"), "-o", local}); err != nil {
		t.Fatal(err)
	}
	if err := cmdReport([]string{plain, "-o", direct}); err != nil {
		t.Fatal(err)
	}
	if a, b := readFile(t, local), readFile(t, direct); a != b {
		t.Errorf("the member read in the fetched copy differs from the file it was made of (%d and %d bytes)", len(a), len(b))
	}

	// a real directory called x.zip: the file in it opens like any other
	real := r.put("basic_binds.trc", "real/x.zip", "c.trc")
	if err := cmdReport([]string{r.spec(real), "-transport", "lib", "-o", out}); err != nil {
		t.Errorf("a file in a directory named x.zip: %v", err)
	}
	if _, err := os.Stat(r.copyOf(real)); err != nil {
		t.Errorf("no copy of the file in the directory x.zip: %v", err)
	}
	// a file that is not there, below a real directory x.zip and below a name that does not exist
	for _, p := range []string{filepath.Join(r.host, "real", "x.zip", "gone.trc"), filepath.Join(r.host, "real", "none.zip", "a.trc")} {
		err := cmdReport([]string{r.spec(p), "-transport", "lib", "-o", out})
		if err == nil || !strings.Contains(err.Error(), p) || strings.Contains(err.Error(), "is inside the archive") {
			t.Errorf("%s: %v: want a missing file", p, err)
		}
	}

	// a compressed file named as the input: the same two commands
	gz := packtest.Gzip(t, filepath.Dir(plain), plain)
	err := cmdReport([]string{r.spec(gz), "-transport", "lib", "-o", out})
	if err == nil || !strings.Contains(err.Error(), "a compressed file is not opened from a host") ||
		!strings.Contains(err.Error(), "mtkprof fetch "+target+" "+gz+" -o dir, then mtkprof report dir/a.trc.gz") {
		t.Errorf("a.trc.gz: %v", err)
	}
}
