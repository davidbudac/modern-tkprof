package unpack_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/unpack"
	"github.com/davidbudac/modern-tkprof/internal/unpack/packtest"
)

const traces = "../../testdata/traces/19c/"

func read(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func write(t *testing.T, p string, b []byte) string {
	t.Helper()
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func inputs(t *testing.T, base string, paths ...string) *unpack.Set {
	t.Helper()
	s, err := unpack.Inputs(context.Background(), base, paths, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func empty(t *testing.T, dir string) {
	t.Helper()
	ents, err := os.ReadDir(dir)
	if err != nil || len(ents) != 0 {
		t.Errorf("%s: %v %v, want it empty", dir, ents, err)
	}
}

func TestPlainPathsStay(t *testing.T) {
	base := t.TempDir()
	in := []string{traces + "io_waits.trc", traces, "nope.trc"}
	s := inputs(t, base, in...)
	if !slices.Equal(s.Files, in) || len(s.Labels) != 0 {
		t.Errorf("got %+v", s)
	}
	if need, err := unpack.Needed(in); need || err != nil {
		t.Errorf("Needed = %v, %v", need, err)
	}
	empty(t, base)
}

func TestGzip(t *testing.T) {
	base, dir := t.TempDir(), t.TempDir()
	src := traces + "io_waits.trc"
	p := packtest.Gzip(t, dir, src)
	// told by the content, whatever the name
	q := write(t, filepath.Join(dir, "renamed.trc"), read(t, p))
	var last, total int64
	s, err := unpack.Inputs(context.Background(), base, []string{p, q}, func(d, n int64) { last, total = d, n })
	if err != nil {
		t.Fatal(err)
	}
	if last != total || total != 2*int64(len(read(t, p))) {
		t.Errorf("progress ended at %d of %d", last, total)
	}
	for i, name := range []string{"io_waits.trc", "renamed.trc"} {
		if filepath.Base(s.Files[i]) != name || !bytes.Equal(read(t, s.Files[i]), read(t, src)) {
			t.Errorf("file %d: %s differs from the source", i, s.Files[i])
		}
	}
	if s.Labels[s.Files[0]] != p || s.Labels[s.Files[1]] != q {
		t.Errorf("labels %v", s.Labels)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	empty(t, base)
}

// A name that says compressed over a plain trace is read as the trace.
func TestPlainNamedGz(t *testing.T) {
	p := write(t, filepath.Join(t.TempDir(), "x.trc.gz"), read(t, traces+"io_waits.trc"))
	if s := inputs(t, t.TempDir(), p); !slices.Equal(s.Files, []string{p}) {
		t.Errorf("got %v", s.Files)
	}
}

func TestZip(t *testing.T) {
	dir := t.TempDir()
	a, b := traces+"multisession_a.trc", traces+"multisession_b.trc"
	gz := packtest.Gzip(t, dir, a)
	z := packtest.Zip(t, filepath.Join(dir, "case.zip"),
		packtest.Member{Name: "trace/two.trc", Src: b},
		packtest.Member{Name: "trace/one.TRC", Src: a},
		packtest.Member{Name: "trace/one.trm", Data: []byte("index")},
		packtest.Member{Name: "other/two.trc", Src: a},
		packtest.Member{Name: "other/packed.trc.gz", Src: gz},
		packtest.Member{Name: `win\back.trc`, Src: b},
		packtest.Member{Name: "../../evil.trc", Src: a},
		packtest.Member{Name: "__MACOSX/trace/._two.trc", Data: []byte("mac")},
		packtest.Member{Name: "readme.txt", Data: []byte("x")})
	base := t.TempDir()
	s := inputs(t, base, z)
	want := map[string]string{"../../evil.trc": a, "other/packed.trc.gz": a, "other/two.trc": a, "trace/one.TRC": a, "trace/two.trc": b, "win/back.trc": b}
	if len(s.Files) != len(want) {
		t.Fatalf("got %v", s.Labels)
	}
	for _, f := range s.Files {
		if rel, err := filepath.Rel(base, f); err != nil || strings.HasPrefix(rel, "..") {
			t.Errorf("%s is outside %s", f, base)
		}
		found := false
		for name, src := range want {
			if s.Labels[f] == filepath.Join(z, filepath.FromSlash(name)) {
				found = bytes.Equal(read(t, f), read(t, src))
			}
		}
		if !found {
			t.Errorf("%s (%s): not the member's content", f, s.Labels[f])
		}
	}
	// the files of one folder stay together: a chain is looked for there
	byLabel := map[string]string{}
	for f, l := range s.Labels {
		byLabel[filepath.ToSlash(strings.TrimPrefix(l, z+string(filepath.Separator)))] = f
	}
	if filepath.Dir(byLabel["trace/two.trc"]) != filepath.Dir(byLabel["trace/one.TRC"]) || filepath.Dir(byLabel["trace/two.trc"]) == filepath.Dir(byLabel["other/two.trc"]) {
		t.Errorf("folders: %v", byLabel)
	}

	// one member, by its label and by its file name alone
	for _, m := range []string{"trace/two.trc", "back.trc", "packed.trc"} {
		p := filepath.Join(z, filepath.FromSlash(m))
		if _, err := unpack.Stat(p); err != nil {
			t.Errorf("Stat %s: %v", p, err)
		}
		if s := inputs(t, base, p); len(s.Files) != 1 || !strings.HasSuffix(filepath.ToSlash(trimGz(s.Labels[s.Files[0]])), trimGz(m)) {
			t.Errorf("%s: %v", m, s.Labels)
		}
	}
	for m, want := range map[string]string{"two.trc": "2 files named two.trc", "none.trc": "no trace file none.trc"} {
		if _, err := unpack.Inputs(context.Background(), base, []string{filepath.Join(z, m)}, nil); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", m, err, want)
		}
	}
}

func trimGz(s string) string { return strings.TrimSuffix(s, ".gz") }

// A directory gives its *.trc.gz too; the one whose *.trc is there counts once.
func TestDirectory(t *testing.T) {
	dir := t.TempDir()
	src := traces + "io_waits.trc"
	b := read(t, src)
	write(t, filepath.Join(dir, "b.trc"), b)
	write(t, filepath.Join(dir, "io_waits.trc"), b)
	write(t, filepath.Join(dir, "note.gz"), []byte("no trace"))
	both := packtest.Gzip(t, dir, src)
	if s := inputs(t, t.TempDir(), dir); !slices.Equal(s.Files, []string{dir}) || len(s.Notes) != 1 {
		t.Errorf("only shadowed archives: %+v", s)
	}
	if s := inputs(t, t.TempDir(), both, filepath.Join(dir, "io_waits.trc")); len(s.Files) != 1 || len(s.Labels) != 0 || len(s.Notes) != 1 {
		t.Errorf("both named: %+v", s)
	}
	only := packtest.Gzip(t, dir, traces+"errors.trc")
	s := inputs(t, t.TempDir(), dir, only)
	if len(s.Files) != 3 || s.Files[0] != filepath.Join(dir, "b.trc") || s.Labels[s.Files[1]] != only || s.Files[2] != filepath.Join(dir, "io_waits.trc") {
		t.Errorf("got %v %v", s.Files, s.Labels)
	}
	if len(s.Notes) != 1 || s.Notes[0] != "io_waits.trc.gz left out: io_waits.trc is there too" {
		t.Errorf("notes %q", s.Notes)
	}
}

func TestErrors(t *testing.T) {
	dir := t.TempDir()
	src := traces + "io_waits.trc"
	gz := read(t, packtest.Gzip(t, dir, src))
	z := read(t, packtest.Zip(t, filepath.Join(dir, "ok.zip"), packtest.Member{Name: "a.trc", Src: src}))

	var tgz bytes.Buffer
	gw := gzip.NewWriter(&tgz)
	tw := tar.NewWriter(gw)
	tw.WriteHeader(&tar.Header{Name: "a.trc", Size: 3, Mode: 0o644, Format: tar.FormatUSTAR})
	tw.Write([]byte("abc"))
	tw.Close()
	gw.Close()

	// patch sets the two bytes at off of the entry in the central directory and in its local header
	patch := func(central, local int, lo byte) []byte {
		b := bytes.Clone(z)
		b[bytes.Index(b, []byte("PK\x01\x02"))+central] = lo
		b[local] = lo
		return b
	}
	flipped := bytes.Clone(gz)
	flipped[len(flipped)-6] ^= 0xff // the CRC
	base := t.TempDir()
	for _, c := range []struct {
		name string
		data []byte
		want string
	}{
		{"cut.trc.gz", gz[:len(gz)/2], "cut short"},
		{"crc.trc.gz", flipped, "damaged"},
		{"x.tar.gz", tgz.Bytes(), "a tar archive; unpack it first"},
		{"empty.gz", nil, "not a .gz file"},
		{"binary.zip", []byte{1, 0, 2, 0}, "not a .zip file"},
		{"cut.zip", z[:len(z)/2], "damaged"},
		{"locked.zip", patch(8, 6, 1), "a.trc is protected by a password"},
		{"deflate64.zip", patch(10, 8, 9), "Deflate64"},
	} {
		p := write(t, filepath.Join(dir, c.name), c.data)
		if _, err := unpack.Inputs(context.Background(), base, []string{p}, nil); err == nil || !strings.Contains(err.Error(), c.want) || !strings.Contains(err.Error(), p) {
			t.Errorf("%s: %v, want %q", c.name, err, c.want)
		}
	}
	none := packtest.Zip(t, filepath.Join(dir, "none.zip"), packtest.Member{Name: "a.txt", Data: []byte("x")})
	if _, err := unpack.Inputs(context.Background(), base, []string{none}, nil); err == nil || !strings.Contains(err.Error(), "no *.trc files") {
		t.Errorf("none.zip: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for _, n := range []string{"io_waits.trc.gz", "ok.zip"} {
		if _, err := unpack.Inputs(ctx, base, []string{filepath.Join(dir, n)}, nil); !errors.Is(err, context.Canceled) {
			t.Errorf("%s cancelled: %v", n, err)
		}
	}
	empty(t, base) // nothing is left of any of them
}

func TestSweep(t *testing.T) {
	base := t.TempDir()
	for _, d := range []string{"mtkprof-unpack-999999999-1", "mtkprof-unpack-x", "other"} {
		os.Mkdir(filepath.Join(base, d), 0o755)
	}
	unpack.Sweep(base)
	var left []string
	ents, _ := os.ReadDir(base)
	for _, e := range ents {
		left = append(left, e.Name())
	}
	if !slices.Equal(left, []string{"mtkprof-unpack-x", "other"}) {
		t.Errorf("left %v", left)
	}
}

func TestNames(t *testing.T) {
	for p, want := range map[string]string{"/a/x.trc": "/a/x", "/a/x.trc.gz": "/a/x", "/a/x.zip": "/a/x", "/a/dir/": "/a/dir", "x.log": "x.log"} {
		if got := unpack.Stem(p); got != want {
			t.Errorf("Stem(%s) = %s, want %s", p, got, want)
		}
	}
	dir := t.TempDir()
	z := packtest.Zip(t, filepath.Join(dir, "c.zip"), packtest.Member{Name: "d/a.trc", Data: []byte("x")})
	if got := unpack.Beside(filepath.Join(z, "d", "a.trc")); got != filepath.Join(dir, "a.trc") {
		t.Errorf("Beside = %s", got)
	}
	if got := unpack.Beside(z); got != z {
		t.Errorf("Beside = %s", got)
	}
}
