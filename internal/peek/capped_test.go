package peek

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// fixtures are every trace file the peek is tested on: the 10046 traces, the optimizer traces, the diagnostic dumps.
func fixtures(t testing.TB) []string {
	t.Helper()
	var files []string
	for _, g := range []string{"traces/*/*.trc", "opt/*/*.trc", "opt/*/*/*.trc", "diag/19c/*.trc"} {
		fs, _ := filepath.Glob(filepath.Join("..", "..", "testdata", g))
		files = append(files, fs...)
	}
	if len(files) < 100 {
		t.Fatalf("only %d fixtures", len(files))
	}
	return files
}

// logReader records the reads it serves.
type logReader struct {
	r     io.ReaderAt
	mu    sync.Mutex
	reads [][2]int64 // offset, length asked
}

func (l *logReader) ReadAt(b []byte, off int64) (int, error) {
	l.mu.Lock()
	l.reads = append(l.reads, [2]int64{off, int64(len(b))})
	l.mu.Unlock()
	return l.r.ReadAt(b, off)
}

func sameSession(a, b Session) bool {
	return a.ID == b.ID && a.Module == b.Module && a.Action == b.Action && a.Client == b.Client && a.Service == b.Service && (a.At == nil) == (b.At == nil) && (a.At == nil || a.At.Equal(*b.At))
}

// A file of at most Head+Tail bytes is read whole, in one read, and summarised exactly as File does: not Partial, every field the same.
// This is what the peek of a small remote file shows, so it is tested on every fixture, at the default caps and at the caps that make every fixture whole.
func TestCappedWholeFileEqualsFile(t *testing.T) {
	whole := 0
	for _, f := range fixtures(t) {
		want, err := File(context.Background(), f)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(f)
		for _, c := range []Caps{DefaultCaps, {Head: want.Size, Tail: 0}, {Head: want.Size / 2, Tail: want.Size - want.Size/2}, {Head: 4 << 20, Tail: 4 << 20}} {
			if want.Size > c.Head+c.Tail {
				continue
			}
			whole++
			lr := &logReader{r: bytes.NewReader(b)}
			got := Summary{Path: f, Size: want.Size, Modified: want.Modified}
			if err := Capped(context.Background(), lr, int64(len(b)), c, &got); err != nil {
				t.Fatalf("%s: %v", f, err)
			}
			if got.Partial {
				t.Errorf("%s: partial for %d bytes with caps %+v", f, want.Size, c)
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("%s (caps %+v): capped\n%+v\nFile\n%+v", f, c, got, want)
			}
			if len(lr.reads) != 1 || lr.reads[0] != [2]int64{0, want.Size} {
				t.Errorf("%s: reads %v, want the one of %d bytes", f, lr.reads, want.Size)
			}
		}
	}
	if whole < 200 {
		t.Errorf("only %d whole-file cases", whole)
	}
}

// A larger file is partial and costs exactly two reads, the first Head bytes and the last Tail bytes; what they show of it agrees with a read of the whole file: the kind,
// the prologue, the first session, the start (the first tim= anchored to the wall clock), and, for a 10046 trace, the end and the elapsed time. The caps here are small
// (4 KiB each) so that most fixtures are partial; the numbers are in docs/REMOTE.md.
func TestCappedPartialAgreesWithFile(t *testing.T) {
	caps := Caps{Head: 4 << 10, Tail: 4 << 10}
	const slack = int64(5 * time.Millisecond / time.Microsecond) // the end is anchored at the last timestamp inside the tail, the full read at the last in the file: a few µs apart
	partial := map[string]int{}
	for _, f := range fixtures(t) {
		want, err := File(context.Background(), f)
		if err != nil {
			t.Fatal(err)
		}
		if want.Size <= caps.Head+caps.Tail {
			continue
		}
		b, _ := os.ReadFile(f)
		lr := &logReader{r: bytes.NewReader(b)}
		var got Summary
		if err := Capped(context.Background(), lr, int64(len(b)), caps, &got); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
		if !got.Partial {
			t.Errorf("%s: %d bytes with caps %+v is not partial", f, want.Size, caps)
		}
		partial[want.Kind]++
		if want := [][2]int64{{0, caps.Head}, {want.Size - caps.Tail, caps.Tail}}; !reflect.DeepEqual(lr.reads, want) {
			t.Errorf("%s: reads %v, want %v", f, lr.reads, want)
		}
		if got.Kind != want.Kind || got.SQLTrace != want.SQLTrace {
			t.Errorf("%s: kind %q sqlTrace %v, whole read %q %v", f, got.Kind, got.SQLTrace, want.Kind, want.SQLTrace)
		}
		if got.TraceFile != want.TraceFile || got.Version != want.Version || got.Instance != want.Instance || got.Node != want.Node || got.Process != want.Process {
			t.Errorf("%s: prologue %q %q %q %q %q, whole read %q %q %q %q %q", f, got.TraceFile, got.Version, got.Instance, got.Node, got.Process, want.TraceFile, want.Version, want.Instance, want.Node, want.Process)
		}
		if len(got.Sessions) == 0 != (len(want.Sessions) == 0) || len(got.Sessions) > 0 && !sameSession(got.Sessions[0], want.Sessions[0]) {
			t.Errorf("%s: first session %+v, whole read %+v", f, got.Sessions, want.Sessions)
		}
		if got.SessionCount > want.SessionCount || got.OptDumps > want.OptDumps || len(got.Sections) > len(want.Sections) {
			t.Errorf("%s: counts %d %d %d exceed the whole read's %d %d %d", f, got.SessionCount, got.OptDumps, len(got.Sections), want.SessionCount, want.OptDumps, len(want.Sections))
		}
		if (got.Start == nil) != (want.Start == nil) || got.Start != nil && !got.Start.Equal(*want.Start) {
			t.Errorf("%s: start %v, whole read %v", f, got.Start, want.Start)
		}
		if want.Kind == "10046" { // a trace without tim= (10053, dumps) has its end at its last timestamp marker, which a tail may not hold
			if got.End == nil || want.End == nil || got.End.UnixMicro()-want.End.UnixMicro() > slack || want.End.UnixMicro()-got.End.UnixMicro() > slack {
				t.Errorf("%s: end %v, whole read %v", f, got.End, want.End)
			}
			if d := got.ElapsedUs - want.ElapsedUs; d > slack || d < -slack {
				t.Errorf("%s: elapsed %d, whole read %d", f, got.ElapsedUs, want.ElapsedUs)
			}
		}
	}
	min10053 := 20
	if fs, _ := filepath.Glob(filepath.Join("..", "..", "testdata", "opt", "*", "antognini_*.trc")); len(fs) == 0 {
		min10053 = 10 // a clone without the licensed traces (.gitignore)
	}
	if partial["10046"] < 40 || partial["10053"] < min10053 || partial["both"] < 5 || partial["diag"] < 10 {
		t.Errorf("partial cases by kind %v: the caps are too big to test the kinds", partial)
	}
}

// The caps the peek of a remote file uses read the first 64 KiB and the last 64 KiB, and no fixture needs more than that of its start to show its kind,
// its prologue and its first session (measured: a 2 KiB head did, for all of them, and 4 KiB for the files that hold both a 10046 and a 10053 trace).
func TestCappedDefaultCaps(t *testing.T) {
	if DefaultCaps != (Caps{Head: 64 << 10, Tail: 64 << 10}) {
		t.Errorf("default caps %+v: docs/REMOTE.md says 64 KiB each", DefaultCaps)
	}
	b, err := os.ReadFile(filepath.Join("..", "..", "testdata", "traces", "19c", "io_waits.trc")) // 1.6 MB
	if err != nil {
		t.Fatal(err)
	}
	var s Summary
	if err := Capped(context.Background(), bytes.NewReader(b), int64(len(b)), DefaultCaps, &s); err != nil {
		t.Fatal(err)
	}
	var w Summary
	Read(context.Background(), bytes.NewReader(b), int64(len(b)), &w)
	if !s.Partial || s.Kind != "10046" || s.Start == nil || w.Start == nil || !s.Start.Equal(*w.Start) || s.ElapsedUs != w.ElapsedUs {
		t.Errorf("io_waits.trc: %+v, whole %+v", s, w)
	}
}

// A trace with no tim= and no marker with a time is not a SQL trace, whole or partial; a partial one says it is Partial and has no kind: "not seen".
func TestCappedBackgroundTrace(t *testing.T) {
	text := "Trace file /u01/diag/trace/cdb1_mmon_1234.trc\nOracle Database 19c Enterprise Edition Release 19.0.0.0.0 - Production\nVersion 19.27.0.0.0\nInstance name: cdb1\n\n" +
		"*** 2026-10-22T11:35:29.191626+00:00\n" + strings.Repeat("some dump text\n", 5000) + "*** 2026-10-22T11:45:29.191626+00:00\nmore dump text tim=x\n"
	var s Summary
	if err := Capped(context.Background(), strings.NewReader(text), int64(len(text)), Caps{Head: 4 << 10, Tail: 4 << 10}, &s); err != nil {
		t.Fatal(err)
	}
	if !s.Partial || s.SQLTrace || s.Kind != "" || s.Instance != "cdb1" || s.Start == nil || s.End == nil || s.End.Sub(*s.Start) != 10*time.Minute {
		t.Errorf("got %+v", s)
	}
}

// A line cut by the end of the head is not read as a shorter line: a head that ends inside a SESSION ID marker does not report a session with half its id.
func TestCappedCutLines(t *testing.T) {
	var b bytes.Buffer
	b.WriteString("*** 2026-10-22T11:35:29.000000+00:00\n*** SESSION ID:(51.1) 2026-10-22T11:35:29.000000+00:00\nWAIT #1: nam='x' ela= 1 p1=0 p2=0 p3=0 obj#=-1 tim=1000000\n")
	for b.Len() < 4000 {
		b.WriteString("WAIT #1: nam='SQL*Net message from client' ela= 1 driver id=1 #bytes=1 p3=0 obj#=-1 tim=1000001\n")
	}
	for cut := 0; cut < 3; cut++ { // the head ends inside the marker line, at its newline, and one byte on
		head := b.Len() - 0
		b.WriteString("*** SESSION ID:(52.7) 2026-10-22T11:36:29.000000+00:00\n")
		b.WriteString(strings.Repeat("WAIT #1: nam='x' ela= 1 p1=0 p2=0 p3=0 obj#=-1 tim=1000001\n", 100))
		var s Summary
		at := int64(head + 20 + cut*37)
		if err := Capped(context.Background(), bytes.NewReader(b.Bytes()), int64(b.Len()), Caps{Head: at, Tail: 500}, &s); err != nil {
			t.Fatal(err)
		}
		for _, ss := range s.Sessions {
			if ss.ID != "51.1" && ss.ID != "52.7" {
				t.Errorf("cut at %d: a session %q that is neither", at, ss.ID)
			}
		}
	}
}

func TestCappedErrors(t *testing.T) {
	b, _ := os.ReadFile(filepath.Join("..", "..", "testdata", "traces", "19c", "io_waits.trc"))
	size := int64(len(b))
	// cancelled before it starts
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var s Summary
	if err := Capped(ctx, bytes.NewReader(b), size, Caps{Head: 4 << 10, Tail: 4 << 10}, &s); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
	// a read that fails
	boom := errors.New("connection reset")
	for _, c := range []Caps{{Head: 4 << 10, Tail: 4 << 10}, {Head: size, Tail: 0}} {
		var s Summary
		if err := Capped(context.Background(), failAt{bytes.NewReader(b), 0, boom}, size, c, &s); !errors.Is(err, boom) {
			t.Errorf("failing head, caps %+v: %v", c, err)
		}
	}
	var s2 Summary
	if err := Capped(context.Background(), failAt{bytes.NewReader(b), size - 4<<10, boom}, size, Caps{Head: 4 << 10, Tail: 4 << 10}, &s2); !errors.Is(err, boom) {
		t.Errorf("failing tail: %v", err)
	}
	// the file shrank: the size asked for is not there
	var s3 Summary
	if err := Capped(context.Background(), bytes.NewReader(b[:1000]), size, Caps{Head: 4 << 10, Tail: 4 << 10}, &s3); err == nil {
		t.Errorf("a short file: no error")
	}
}

// failAt fails the reads at off.
type failAt struct {
	r   io.ReaderAt
	off int64
	err error
}

func (f failAt) ReadAt(b []byte, off int64) (int, error) {
	if off == f.off {
		return 0, f.err
	}
	return f.r.ReadAt(b, off)
}

// On a large file: a 10046 trace of 118 MB (testdata/big, not in the repository) or a repeated fixture, the capped peek is the peek of the whole file in what it shows,
// while it reads 128 KiB.
func TestCappedLargeFile(t *testing.T) {
	path := filepath.Join("..", "..", "testdata", "big", "big_loop.trc")
	if fi, err := os.Stat(path); err != nil || fi.Size() < 32<<20 {
		one, _ := os.ReadFile(filepath.Join("..", "..", "testdata", "traces", "19c", "io_waits.trc"))
		path = filepath.Join(t.TempDir(), "big.trc")
		var big bytes.Buffer
		for big.Len() < 32<<20 {
			big.Write(one)
		}
		os.WriteFile(path, big.Bytes(), 0o644)
	}
	want, err := File(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	f, _ := os.Open(path)
	defer f.Close()
	lr := &logReader{r: f}
	got := Summary{Path: path}
	if err := Capped(context.Background(), lr, want.Size, DefaultCaps, &got); err != nil {
		t.Fatal(err)
	}
	var total int64
	for _, r := range lr.reads {
		total += r[1]
	}
	if total != DefaultCaps.Head+DefaultCaps.Tail || len(lr.reads) != 2 {
		t.Errorf("%d reads of %d bytes in all, want 2 of %d", len(lr.reads), total, DefaultCaps.Head+DefaultCaps.Tail)
	}
	const slack = int64(5 * time.Millisecond / time.Microsecond)
	if !got.Partial || got.Kind != want.Kind || !got.Start.Equal(*want.Start) || got.End.UnixMicro()-want.End.UnixMicro() > slack || want.End.UnixMicro()-got.End.UnixMicro() > slack {
		t.Errorf("capped %v %v..%v, whole %v %v..%v", got.Kind, got.Start, got.End, want.Kind, want.Start, want.End)
	}
}

// jsonOf is a summary without the fields that depend on where it was read (the path, the time of the file).
func jsonOf(t testing.TB, s Summary) string {
	t.Helper()
	s.Path, s.Modified = "", time.Time{}
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func gzipped(t testing.TB, b []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	w := gzip.NewWriter(&out)
	if _, err := w.Write(b); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// The peek of an x.trc.gz reads the first Head bytes of the compressed file, once, and nothing else. A file whose compressed bytes fit in the head and unpack to at most
// Head bytes is summarised whole, exactly as the unpacked file is; any other is partial and has no end (the end of a gzip stream is not reachable without reading it),
// and what it shows of the start is what the unpacked file's head shows.
func TestCappedGzip(t *testing.T) {
	whole, partial := 0, 0
	for _, f := range fixtures(t) {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		gz := gzipped(t, raw)
		want, err := File(context.Background(), f)
		if err != nil {
			t.Fatal(err)
		}
		lr := &logReader{r: bytes.NewReader(gz)}
		got := Summary{Path: f, Size: int64(len(gz)), Modified: want.Modified}
		if err := CappedGzip(context.Background(), lr, int64(len(gz)), DefaultCaps, &got); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
		if len(lr.reads) != 1 || lr.reads[0][0] != 0 || lr.reads[0][1] != min(int64(len(gz)), DefaultCaps.Head) {
			t.Errorf("%s: reads %v for %d compressed bytes", f, lr.reads, len(gz))
		}
		if int64(len(gz)) <= DefaultCaps.Head && int64(len(raw)) <= DefaultCaps.Head {
			whole++
			want.Size = got.Size
			if got.Partial || jsonOf(t, got) != jsonOf(t, want) {
				t.Errorf("%s: read whole (partial %v)\n%s\nthe file\n%s", f, got.Partial, jsonOf(t, got), jsonOf(t, want))
			}
			continue
		}
		partial++
		if !got.Partial || got.End != nil || got.ElapsedUs != 0 {
			t.Errorf("%s: partial %v end %v elapsed %d, want a partial summary without an end", f, got.Partial, got.End, got.ElapsedUs)
		}
		if got.TraceFile != want.TraceFile || got.Version != want.Version || got.Instance != want.Instance || got.Node != want.Node || got.Process != want.Process {
			t.Errorf("%s: prologue %q %q %q, the file's %q %q %q", f, got.TraceFile, got.Version, got.Instance, want.TraceFile, want.Version, want.Instance)
		}
		if (got.Start == nil) != (want.Start == nil) || got.Start != nil && !got.Start.Equal(*want.Start) {
			t.Errorf("%s: start %v, the file's %v", f, got.Start, want.Start)
		}
		if len(got.Sessions) == 0 != (len(want.Sessions) == 0) || len(got.Sessions) > 0 && !sameSession(got.Sessions[0], want.Sessions[0]) {
			t.Errorf("%s: first session %+v, the file's %+v", f, got.Sessions, want.Sessions)
		}
		if len(raw) > int(2*DefaultCaps.Head) { // the head of the unpacked file is the head Capped reads: the same kind
			var c Summary
			if err := Capped(context.Background(), bytes.NewReader(raw), int64(len(raw)), DefaultCaps, &c); err != nil {
				t.Fatal(err)
			}
			if got.Kind != c.Kind || got.SQLTrace != c.SQLTrace {
				t.Errorf("%s: kind %q %v, the head's %q %v", f, got.Kind, got.SQLTrace, c.Kind, c.SQLTrace)
			}
		}
	}
	if whole < 20 || partial < 20 {
		t.Errorf("%d whole and %d partial cases: too few to say", whole, partial)
	}
}

// A trace of megabytes that compresses to less than the head (a repeated one) is still partial, and a trace that does not (compressed far past the head) costs the one read
// of the head too.
func TestCappedGzipLarge(t *testing.T) {
	one, _ := os.ReadFile(filepath.Join("..", "..", "testdata", "traces", "19c", "level_1.trc"))
	repeated := bytes.Repeat(one, 400) // about 3 MB that packs into a few KiB
	gz := gzipped(t, repeated)
	if len(gz) >= int(DefaultCaps.Head) {
		t.Fatalf("the repeated trace packs to %d bytes: the case does not test what it says", len(gz))
	}
	var s Summary
	if err := CappedGzip(context.Background(), bytes.NewReader(gz), int64(len(gz)), DefaultCaps, &s); err != nil {
		t.Fatal(err)
	}
	if !s.Partial || s.End != nil || s.Kind != "10046" || s.Start == nil {
		t.Errorf("repeated trace: partial %v end %v kind %q start %v", s.Partial, s.End, s.Kind, s.Start)
	}
	big, _ := os.ReadFile(filepath.Join("..", "..", "testdata", "traces", "19c", "io_waits.trc"))
	gz = gzipped(t, big)
	if len(gz) <= int(DefaultCaps.Head) {
		t.Fatalf("io_waits packs to %d bytes: the case does not test what it says", len(gz))
	}
	lr := &logReader{r: bytes.NewReader(gz)}
	var b Summary
	if err := CappedGzip(context.Background(), lr, int64(len(gz)), DefaultCaps, &b); err != nil {
		t.Fatal(err)
	}
	if !b.Partial || b.End != nil || b.Kind != "10046" || len(lr.reads) != 1 || lr.reads[0][1] != DefaultCaps.Head {
		t.Errorf("io_waits: partial %v end %v kind %q reads %v", b.Partial, b.End, b.Kind, lr.reads)
	}
}

func TestCappedGzipErrors(t *testing.T) {
	raw, _ := os.ReadFile(filepath.Join("..", "..", "testdata", "traces", "19c", "level_1.trc"))
	gz := gzipped(t, raw)
	// not a gzip file at all
	var s Summary
	if err := CappedGzip(context.Background(), bytes.NewReader(raw), int64(len(raw)), DefaultCaps, &s); err == nil || !strings.Contains(err.Error(), "gzip") {
		t.Errorf("a plain file: %v", err)
	}
	// a gzip file cut short: what it holds so far is shown, as a partial summary
	cut := gz[:len(gz)/2]
	var c Summary
	if err := CappedGzip(context.Background(), bytes.NewReader(cut), int64(len(cut)), DefaultCaps, &c); err != nil {
		t.Errorf("a cut file: %v", err)
	} else if !c.Partial || c.End != nil {
		t.Errorf("a cut file: partial %v end %v", c.Partial, c.End)
	}
	// a read that fails, and a cancelled request
	boom := errors.New("connection reset")
	var f Summary
	if err := CappedGzip(context.Background(), failAt{bytes.NewReader(gz), 0, boom}, int64(len(gz)), DefaultCaps, &f); !errors.Is(err, boom) {
		t.Errorf("failing read: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var k Summary
	if err := CappedGzip(ctx, bytes.NewReader(gz), int64(len(gz)), DefaultCaps, &k); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
}
