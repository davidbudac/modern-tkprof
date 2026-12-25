package engine

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/peek"
	"github.com/davidbudac/modern-tkprof/internal/unpack/packtest"
)

// unpackDirs is what is in the engine's directory of unpacked archives.
func (e *env) unpackDirs() int {
	ents, _ := os.ReadDir(e.srv.unpackDir())
	return len(ents)
}

func (e *env) closeSession(id string) {
	e.t.Helper()
	if r := e.req("DELETE", "/engine/sessions/"+id, nil); r.code != http.StatusNoContent {
		e.t.Fatalf("close: %d %s", r.code, r.body)
	}
}

// plainAnswers are sessionAnswers with the shown paths replaced by the plain ones.
func plainAnswers(e *env, id string, repl ...string) [][]byte {
	out := e.sessionAnswers(id)
	for i := range out {
		for j := 0; j+1 < len(repl); j += 2 {
			from, _ := json.Marshal(repl[j])
			to, _ := json.Marshal(repl[j+1])
			out[i] = bytes.ReplaceAll(out[i], from, to)
		}
	}
	return out
}

// A gzip file opens as the trace in it: the same answers, identity and cache
// entry, its own path everywhere a path is shown; the unpacked copy goes with
// the session.
func TestSessionGzip(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	src, _ := filepath.Abs(traces + "io_waits.trc")
	gz := packtest.Gzip(t, dir, src)

	e := newEnv(t)
	id := e.openReady([]string{gz}, nil)
	si := e.wait(id)
	if si.Hit || len(si.Files) != 1 || si.Files[0].Path != gz || si.Files[0].Name != "io_waits.trc" || si.Paths[0] != gz {
		t.Fatalf("got %+v", si)
	}
	if fi, _ := os.Stat(src); si.Files[0].Size != fi.Size() || si.Bytes != fi.Size() {
		t.Errorf("sizes %d, %d, want those of the trace", si.Files[0].Size, si.Bytes)
	}
	if e.unpackDirs() != 1 {
		t.Errorf("%d unpacked sets while the session is open", e.unpackDirs())
	}
	got := plainAnswers(e, id, gz, src)
	for i, b := range got {
		if bytes.Contains(b, []byte("mtkprof-unpack")) {
			t.Errorf("answer %d shows the temporary path", i)
		}
	}
	// the routes that read the file: search, a cut, the text report
	for _, q := range []string{"/api/search?file=0&q=WAIT", "/api/cut?from=10810188000&to=10810608000", "/api/cut/check?from=10810188000&to=10810608000", "/api/report?format=text", "/api/report?format=json"} {
		if r := e.req("GET", "/s/"+id+q, nil); r.code != 200 {
			t.Errorf("%s: %d %s", q, r.code, r.body)
		} else if bytes.Contains(r.body, []byte("mtkprof-unpack")) {
			t.Errorf("%s shows the temporary path", q)
		}
	}
	for _, c := range e.srv.Cache().Entries() {
		if len(c.Sources) != 1 || c.Sources[0] != gz {
			t.Errorf("cache sources %v", c.Sources)
		}
	}
	e.closeSession(id)
	if e.unpackDirs() != 0 {
		t.Error("the unpacked copy outlived the session")
	}

	// the plain file: a hit on the same entry
	p := e.openReady([]string{src}, nil)
	pi := e.wait(p)
	if !pi.Hit || pi.Identity != si.Identity || pi.CacheIdentity != si.CacheIdentity || pi.Files[0].Path != src {
		t.Errorf("plain after gzip: %+v", pi)
	}
	sameAnswers(t, e.sessionAnswers(p), got)
	// and the archive again, now a hit
	id = e.openReady([]string{gz}, nil)
	if si = e.wait(id); !si.Hit || si.Files[0].Path != gz {
		t.Errorf("gzip after plain: %+v", si)
	}
	sameAnswers(t, plainAnswers(e, id, gz, src), got)
	e.srv.Close()
	if e.unpackDirs() != 0 {
		t.Error("the unpacked copy outlived the engine")
	}
}

// The files of a zip are one set, a chain in it is followed; a file in it can
// be opened on its own.
func TestSessionZip(t *testing.T) {
	t.Parallel()
	plain, dir := t.TempDir(), t.TempDir()
	var ms []packtest.Member
	names := []string{"midtrace_start.trc", "midtrace_start_part1.trc"}
	for _, n := range names {
		b, err := os.ReadFile(traces + n)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(plain, n), b, 0o644); err != nil {
			t.Fatal(err)
		}
		ms = append(ms, packtest.Member{Name: "adr/" + n, Data: b})
	}
	z := packtest.Zip(t, filepath.Join(dir, "case.zip"), ms...)
	e := newEnv(t)
	id, ref := e.openReady([]string{z}, nil), e.openReady([]string{plain}, nil)
	si, ri := e.wait(id), e.wait(ref)
	if len(si.Files) != 2 || si.Identity != ri.Identity || si.Lines != ri.Lines {
		t.Fatalf("got %+v\nwant %+v", si, ri)
	}
	var repl []string
	for i, f := range si.Files {
		if f.Path != filepath.Join(z, "adr", f.Name) || f.Name != ri.Files[i].Name {
			t.Errorf("file %d: %+v", i, f)
		}
		repl = append(repl, f.Path, filepath.Join(plain, f.Name))
	}
	sameAnswers(t, plainAnswers(e, id, repl...), e.sessionAnswers(ref))

	one := e.wait(e.openReady([]string{si.Files[0].Path}, nil))
	if len(one.Files) != 1 || one.Files[0].Path != si.Files[0].Path {
		t.Errorf("one member: %+v", one)
	}
}

// A 10053 file in an archive is left out of the set, with the note, and opens
// in its own view by its path in the archive.
func TestSessionZipOptimizer(t *testing.T) {
	t.Parallel()
	opt, err := filepath.Glob("../../testdata/opt/19c/opt_*.trc")
	if err != nil || len(opt) == 0 {
		t.Skip("no 10053 fixture")
	}
	z := packtest.Zip(t, filepath.Join(t.TempDir(), "mix.zip"),
		packtest.Member{Name: "io_waits.trc", Src: traces + "io_waits.trc"}, packtest.Member{Name: filepath.Base(opt[0]), Src: opt[0]})
	e := newEnv(t)
	id := e.openReady([]string{z}, nil)
	if si := e.wait(id); len(si.Files) != 1 || si.View != "10046" {
		t.Errorf("got %+v", si)
	}
	if r := e.req("GET", "/s/"+id+"/api/doc", nil); !bytes.Contains(r.body, []byte(filepath.Base(opt[0])+" is a 10053 file")) {
		t.Error("no note of the file left out")
	}
	id = e.openReady([]string{filepath.Join(z, filepath.Base(opt[0]))}, nil)
	if si := e.wait(id); si.View != "10053" {
		t.Errorf("view %q", si.View)
	}
	for _, q := range []string{"/api/opt/dump?i=0", "/api/report?format=text"} {
		if r := e.req("GET", "/s/"+id+q, nil); r.code != 200 {
			t.Errorf("%s: %d %s", q, r.code, r.body)
		}
	}
}

func TestSessionArchiveErrors(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	gz := packtest.Gzip(t, dir, traces+"io_waits.trc")
	b, _ := os.ReadFile(gz)
	cut := filepath.Join(dir, "cut.trc.gz")
	os.WriteFile(cut, b[:len(b)/2], 0o644)
	e := newEnv(t)
	o := e.open([]string{cut}, nil)
	if si := e.wait(o.Session.ID); si.State != SessionFailed || !strings.Contains(si.Error, "cut short") {
		t.Errorf("cut archive: %+v", si)
	}
	if e.unpackDirs() != 0 {
		t.Error("a failed open left its files")
	}
	z := packtest.Zip(t, filepath.Join(dir, "two.zip"), packtest.Member{Name: "a.trc", Src: traces + "io_waits.trc"}, packtest.Member{Name: "b.trc", Src: traces + "errors.trc"})
	o = e.open([]string{z}, map[string]any{"view": "diag"})
	if si := e.wait(o.Session.ID); si.State != SessionFailed || !strings.Contains(si.Error, "not a set of 2") {
		t.Errorf("a view on two files: %+v", si)
	}
	if e.unpackDirs() != 0 {
		t.Error("a refused open left its files")
	}
	for _, body := range []map[string]any{
		{"paths": []string{gz}, "options": map[string]any{"follow": true}},
		{"paths": []string{filepath.Join(gz, "x.trc")}},
	} {
		if r := e.req("POST", "/engine/sessions", body); r.code != http.StatusBadRequest {
			t.Errorf("%v: %d %s", body, r.code, r.body)
		}
	}
}

// The folder picker lists *.trc.gz, and a peek at an archive says what is in it.
func TestPeekArchives(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	src := traces + "multisession_a.trc"
	gz := packtest.Gzip(t, dir, src)
	z := packtest.Zip(t, filepath.Join(dir, "both.zip"), packtest.Member{Name: "a.trc", Src: src}, packtest.Member{Name: "b.trc", Src: traces + "multisession_b.trc"})
	e := newEnv(t)
	l := decode[FileList](t, e.req("POST", "/engine/files", map[string]any{"paths": []string{dir, z}}).body)
	if len(l.Files) != 2 || l.Files[0].Path != gz || l.Files[0].Dir != dir || l.Files[1].Path != z || l.Files[1].Dir != "" || len(l.Dirs) != 1 {
		t.Fatalf("list %+v", l)
	}
	src, _ = filepath.Abs(src)
	b, _ := filepath.Abs(traces + "multisession_b.trc")
	p := decode[struct{ Files []peek.Summary }](t, e.req("POST", "/engine/peek", map[string]any{"paths": []string{src, gz, z, b}}).body).Files
	for i, s := range p {
		if s.Error != "" || !s.SQLTrace {
			t.Fatalf("peek %d: %+v", i, s)
		}
	}
	if p[1].Path != gz || p[1].ElapsedUs != p[0].ElapsedUs || !p[1].Start.Equal(*p[0].Start) || p[1].SessionCount != p[0].SessionCount {
		t.Errorf("gzip %+v\nplain %+v", p[1], p[0])
	}
	if p[2].Path != z || p[2].SessionCount != p[0].SessionCount+p[3].SessionCount || p[2].Start.After(*p[0].Start) || p[2].End.Before(*p[3].End) {
		t.Errorf("zip %+v", p[2])
	}
	if e.unpackDirs() != 0 {
		t.Error("a peek left its files")
	}
}
