package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/peek"
	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
	"github.com/davidbudac/modern-tkprof/internal/unpack/packtest"
)

type peekAnswer struct {
	Files []peek.Summary `json:"files"`
}

func (l *remoteLab) peek(conn string, paths ...string) (peekAnswer, resp) {
	l.t.Helper()
	r := call(l.t, l.ts, "POST", "/engine/connections/"+conn+"/peek", map[string]any{"paths": paths})
	var a peekAnswer
	if r.code == 200 {
		a = decode[peekAnswer](l.t, r.body)
	}
	return a, r
}

// copyTo writes a copy of testdata file rel (under testdata/) into the host's directory.
func (l *remoteLab) copyTo(rel, subdir, name string) string {
	l.t.Helper()
	b, err := os.ReadFile(sshtest.Fixture(rel))
	if err != nil {
		l.t.Fatal(err)
	}
	dir := path.Join(l.host, subdir)
	os.MkdirAll(dir, 0o755)
	p := path.Join(dir, name)
	if err := os.WriteFile(p, b, 0o640); err != nil {
		l.t.Fatal(err)
	}
	return p
}

// counted puts a counting wrapper on the ssh client of connection id (dialled first, so it has one) and returns it.
func (l *remoteLab) counted(id string, hold time.Duration) *countSSH {
	l.t.Helper()
	if r := call(l.t, l.ts, "POST", "/engine/connections/"+id+"/test", nil); r.code != 200 {
		l.t.Fatalf("test %s: %d %s", id, r.code, r.body)
	}
	l.e.srv.conns.mu.Lock()
	c := l.e.srv.conns.m[id]
	l.e.srv.conns.mu.Unlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	cs := &countSSH{SSH: c.ssh, hold: hold}
	c.ssh = cs
	return cs
}

// countSSH counts the calls through a connection, how many reads run at once, and holds each read for hold (a slow host).
type countSSH struct {
	remote.SSH
	ls, fetches   atomic.Int32
	inFlight, max atomic.Int32
	cancelled     atomic.Int32 // reads that ended because their context did
	hold          time.Duration
}

func (c *countSSH) Ls(ctx context.Context, p string) ([]remote.Entry, error) {
	c.ls.Add(1)
	return c.SSH.Ls(ctx, p)
}

func (c *countSSH) Fetch(ctx context.Context, p string, w io.Writer, o remote.FetchOptions) error {
	c.fetches.Add(1)
	n := c.inFlight.Add(1)
	defer c.inFlight.Add(-1)
	for m := c.max.Load(); n > m && !c.max.CompareAndSwap(m, n); m = c.max.Load() {
	}
	if c.hold > 0 {
		select {
		case <-time.After(c.hold):
		case <-ctx.Done():
			c.cancelled.Add(1)
			return ctx.Err()
		}
	}
	return c.SSH.Fetch(ctx, p, w, o)
}

func traffic(l *remoteLab) int64 { in, out := l.srv.Traffic(); return in + out }

// jsonOf is a summary without the fields that depend on where it was read (the path, the listing's time of day).
func jsonOf(t *testing.T, s peek.Summary) string {
	t.Helper()
	s.Path, s.Modified = "", time.Time{}
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// TestPeekConnection: the peek of files on a host answers as the local peek does (the same summary for a file that is read whole, `partial` for one that is not), moves
// the ends of the large files and not the files, and gives each file its own error.
func TestPeekConnection(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	small := l.copyTo("traces/19c/level_1.trc", "d", "small.trc")          // 7 KB
	big := l.copyTo("traces/19c/io_waits.trc", "d", "io_waits.trc")        // 1.6 MB
	opt := l.copyTo("opt/19c/opt_part.trc", "d", "opt_part.trc")           // 310 KB, a 10053 trace
	dump := l.copyTo("diag/19c/diag_hang.trc", "d", "diag_hang.trc")       // 14 KB, dumps
	bigdump := l.copyTo("diag/19c/diag_heap_sub.trc", "d", "heap_sub.trc") // 1 MB, dumps
	empty := path.Join(l.host, "d", "empty.trc")
	os.WriteFile(empty, nil, 0o640)
	os.Mkdir(path.Join(l.host, "d", "sub.trc"), 0o755)
	linkErr := os.Symlink(small, path.Join(l.host, "d", "link.trc"))
	if linkErr != nil && runtime.GOOS != "windows" { // where it needs a privilege
		t.Fatal(linkErr)
	}
	secret := l.copyTo("traces/19c/level_4.trc", "d", "secret.trc")
	os.Chmod(secret, 0)
	t.Cleanup(func() { os.Chmod(secret, 0o640) })
	canRead := func() bool {
		f, err := os.Open(secret)
		if err == nil {
			f.Close()
		}
		return err == nil
	}()

	paths := []string{small, big, opt, dump, bigdump, empty, path.Join(l.host, "d", "sub.trc"), path.Join(l.host, "d", "link.trc"), secret, path.Join(l.host, "d", "gone.trc")}
	before := traffic(l)
	a, r := l.peek("lab", paths...)
	if r.code != 200 {
		t.Fatalf("%d %s", r.code, r.body)
	}
	moved := traffic(l) - before
	if len(a.Files) != len(paths) {
		t.Fatalf("%d summaries for %d paths", len(a.Files), len(paths))
	}
	for i, p := range paths {
		if a.Files[i].Path != p {
			t.Errorf("summary %d is for %s, want %s", i, a.Files[i].Path, p)
		}
	}
	// the files that are read whole are summarised as the local peek summarises them; the others are partial and agree where a partial summary does
	for i, p := range []string{small, opt, dump, bigdump, big, empty} {
		got := a.Files[map[int]int{0: 0, 1: 2, 2: 3, 3: 4, 4: 1, 5: 5}[i]]
		want, err := peek.File(context.Background(), p)
		if err != nil {
			t.Fatal(err)
		}
		if got.Size != want.Size || got.Error != "" {
			t.Errorf("%s: size %d error %q, want %d", p, got.Size, got.Error, want.Size)
		}
		if whole := want.Size <= peek.DefaultCaps.Head+peek.DefaultCaps.Tail; whole {
			got.Partial = false
			if jsonOf(t, got) != jsonOf(t, want) {
				t.Errorf("%s: read whole\n%s\nlocal peek\n%s", p, jsonOf(t, got), jsonOf(t, want))
			}
			if got.Partial {
				t.Errorf("%s: partial", p)
			}
		} else {
			if !got.Partial {
				t.Errorf("%s: %d bytes, not partial", p, want.Size)
			}
			if got.Kind != want.Kind || got.Instance != want.Instance || got.TraceFile != want.TraceFile || (got.Start == nil) != (want.Start == nil) || got.Start != nil && !got.Start.Equal(*want.Start) {
				t.Errorf("%s: partial\n%s\nlocal peek\n%s", p, jsonOf(t, got), jsonOf(t, want))
			}
		}
	}
	if k := a.Files[1].Kind + "/" + a.Files[2].Kind + "/" + a.Files[3].Kind + "/" + a.Files[4].Kind; k != "10046/10053/diag/diag" {
		t.Errorf("kinds %s", k)
	}
	if !a.Files[2].Partial || !a.Files[4].Partial || a.Files[3].Partial || a.Files[0].Partial {
		t.Errorf("partial: opt %v heap %v hang %v small %v", a.Files[2].Partial, a.Files[4].Partial, a.Files[3].Partial, a.Files[0].Partial)
	}
	// each file's own failure is its own row
	for i, want := range map[int]string{6: "is a directory", 7: "symbolic link", 9: "no such file"} {
		if i == 7 && linkErr != nil {
			want = "no such file"
		}
		if !strings.Contains(a.Files[i].Error, want) {
			t.Errorf("%s: error %q, want %q", paths[i], a.Files[i].Error, want)
		}
	}
	if !canRead && !strings.Contains(strings.ToLower(a.Files[8].Error), "permission") {
		t.Errorf("unreadable file: error %q", a.Files[8].Error)
	}
	if a.Files[0].Sessions == nil || a.Files[6].Sessions == nil {
		t.Errorf("sessions is null in a summary: it is [] for every file, as in /engine/peek")
	}
	// the wire carries the head and the tail of each large file, not the files: 10 files, 5 MB of them in all
	var total int64
	for _, p := range paths {
		if fi, err := os.Stat(p); err == nil {
			total += fi.Size()
		}
	}
	if moved > 700<<10 {
		t.Errorf("%d bytes moved for %d bytes of files (the ends of four large ones and the small ones)", moved, total)
	}
	t.Logf("%d bytes of files, %d on the wire", total, moved)

	// a second request is answered from what the connection keeps: nothing crosses the wire (a file that failed is tried again, so it is left out)
	again := append(append([]string{}, paths[:8]...), paths[9])
	first := append(append([]peek.Summary{}, a.Files[:8]...), a.Files[9])
	before = traffic(l)
	b, r := l.peek("lab", again...)
	if r.code != 200 || traffic(l) != before {
		t.Errorf("repeat: %d, %d more bytes", r.code, traffic(l)-before)
	}
	for i := range b.Files {
		if first[i].Error == "" && jsonOf(t, first[i]) != jsonOf(t, b.Files[i]) {
			t.Errorf("repeat: %s differs", again[i])
		}
	}
}

func TestPeekConnectionRefusals(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	l.connect("ora", map[string]any{"host": "x"}) // replaced below: a db connection
	if r := call(t, l.ts, "POST", "/engine/connections", map[string]any{"id": "ora", "kind": "db", "host": "dbhost", "port": 1521, "user": "u", "service": "s"}); r.code != 200 {
		t.Fatalf("db connection: %d %s", r.code, r.body)
	}
	p := path.Join(l.host, "a.trc")
	for name, c := range map[string]struct {
		conn  string
		paths []string
		code  int
		want  string
	}{
		"db connection": {"ora", []string{p}, 400, "ssh connections only"},
		"unknown":       {"nope", []string{p}, 404, "nope"},
		"no paths":      {"lab", nil, 400, "want 1 to 64"},
		"65 paths":      {"lab", make([]string, 65), 400, "want 1 to 64"},
		"relative":      {"lab", []string{"a.trc"}, 400, "absolute"},
		"newline":       {"lab", []string{"/a\nb"}, 400, "absolute"},
	} {
		r := call(t, l.ts, "POST", "/engine/connections/"+c.conn+"/peek", map[string]any{"paths": c.paths})
		if r.code != c.code || !strings.Contains(string(r.body), c.want) {
			t.Errorf("%s: %d %s, want %d with %q", name, r.code, r.body, c.code, c.want)
		}
	}
	if r := call(t, l.ts, "POST", "/engine/connections/lab/peek", map[string]any{"paths": []string{p}, "x": 1}); r.code != 400 {
		t.Errorf("unknown field: %d %s", r.code, r.body)
	}
}

// One listing per directory, not one per file and not one per request while it is fresh; at most four files of a connection are read at once; a refreshed listing
// (what the picker makes) brings the new size of a file that grew.
func TestPeekConnectionListingsAndWorkers(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	var paths []string
	for i := 0; i < 24; i++ {
		paths = append(paths, l.copyTo("traces/19c/level_1.trc", "d", "f"+strconv.Itoa(i)+".trc"))
	}
	c := l.counted("lab", 20*time.Millisecond)
	a, r := l.peek("lab", paths[:12]...)
	if r.code != 200 || len(a.Files) != 12 {
		t.Fatalf("%d %s", r.code, r.body)
	}
	if n := c.ls.Load(); n != 1 {
		t.Errorf("%d listings for 12 files of one directory", n)
	}
	if n := c.fetches.Load(); n != 12 {
		t.Errorf("%d reads for 12 small files, want one each", n)
	}
	if m := c.max.Load(); m < 2 || m > remotePeekWorkers {
		t.Errorf("%d reads at once, want 2 to %d", m, remotePeekWorkers)
	}
	// more files of the same directory a moment later: no new listing
	if _, r := l.peek("lab", paths[12:]...); r.code != 200 {
		t.Fatal(r.code, r.body)
	}
	if n := c.ls.Load(); n != 1 {
		t.Errorf("%d listings after a second batch of the directory", n)
	}
	// the file grows; the picker lists the directory again; the peek sees the new size and reads it again
	p := paths[0]
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString("*** 2026-10-22T11:35:37.800000+00:00\n")
	f.Close()
	fi, _ := os.Stat(p)
	if r := call(t, l.ts, "GET", "/engine/connections/lab/ls?path="+path.Dir(p), nil); r.code != 200 {
		t.Fatal(r.code, r.body)
	}
	lsBefore, fetchBefore := c.ls.Load(), c.fetches.Load()
	a, _ = l.peek("lab", p)
	if a.Files[0].Size != fi.Size() || c.ls.Load() != lsBefore || c.fetches.Load() != fetchBefore+1 {
		t.Errorf("after the listing: size %d (want %d), %d more listings, %d reads", a.Files[0].Size, fi.Size(), c.ls.Load()-lsBefore, c.fetches.Load()-fetchBefore)
	}
}

// The request's context stops the reads.
func TestPeekConnectionCancel(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	var paths []string
	for i := 0; i < 8; i++ {
		paths = append(paths, l.copyTo("traces/19c/level_1.trc", "d", "f"+strconv.Itoa(i)+".trc"))
	}
	c := l.counted("lab", time.Minute)
	ctx, cancel := context.WithCancel(context.Background())
	body, _ := json.Marshal(map[string]any{"paths": paths})
	req, _ := http.NewRequestWithContext(ctx, "POST", l.ts.URL+"/engine/connections/lab/peek", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+testToken)
	done := make(chan error, 1)
	go func() {
		r, err := http.DefaultClient.Do(req)
		if err == nil {
			r.Body.Close()
		}
		done <- err
	}()
	for deadline := time.Now().Add(5 * time.Second); c.inFlight.Load() < remotePeekWorkers && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
	}
	if n := c.inFlight.Load(); n != remotePeekWorkers {
		t.Fatalf("%d reads running", n)
	}
	cancel()
	<-done
	for deadline := time.Now().Add(5 * time.Second); c.inFlight.Load() > 0 && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
	}
	if n, f := c.inFlight.Load(), c.fetches.Load(); n != 0 || f != remotePeekWorkers || c.cancelled.Load() != remotePeekWorkers {
		t.Errorf("after the cancel: %d reads running, %d started (want %d), %d cancelled", n, f, remotePeekWorkers, c.cancelled.Load())
	}
}

// A failure of the connection fails the request, once: a host that cannot be reached, a login that is refused. A prompt that is cancelled is `cancelled`.
func TestPeekConnectionFailsWithTheConnection(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	p1 := l.copyTo("traces/19c/level_1.trc", "d", "a.trc")
	if _, r := l.peek("lab", p1); r.code != 200 {
		t.Fatal(r.code, r.body)
	}
	// a directory that was not listed yet, on a host that has gone away
	p2 := l.copyTo("traces/19c/level_1.trc", "e", "b.trc")
	l.srv.Close()
	r := call(t, l.ts, "POST", "/engine/connections/lab/peek", map[string]any{"paths": []string{p2, p2 + "x"}})
	if r.code != 502 || !strings.Contains(string(r.body), `"remote"`) {
		t.Errorf("host gone: %d %s", r.code, r.body)
	}
	// the files that were peeked at before are still answered (the connection keeps them)
	if a, r := l.peek("lab", p1); r.code != 200 || a.Files[0].Kind != "10046" {
		t.Errorf("a file peeked at before: %d %s", r.code, r.body)
	}
}

func TestPeekConnectionLoginRefused(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	srv2 := sshtest.Start(t, sshtest.Options{Password: "another"})
	l.connect("other", map[string]any{"host": srv2.Host, "port": srv2.Port, "user": "oracle", "transport": "lib"}) // the answerer says "pw"
	r := call(t, l.ts, "POST", "/engine/connections/other/peek", map[string]any{"paths": []string{path.Join(l.host, "a.trc")}})
	if r.code != 502 {
		t.Errorf("wrong password: %d %s", r.code, r.body)
	}
}

func TestPeekConnectionPromptCancelled(t *testing.T) {
	t.Parallel()
	isolate(t)
	srv := sshtest.Start(t, sshtest.Options{Password: "pw"})
	e, ts := newServed(t)
	autoAnswer(t, e, ts, map[string]string{remote.KindHostKey: "yes"}) // no password: the prompt is cancelled
	l := &remoteLab{t: t, e: e, ts: ts, host: sshtest.HostDir(t), srv: srv}
	l.connect("lab", map[string]any{"host": srv.Host, "port": srv.Port, "user": "oracle", "transport": "lib"})
	r := call(t, ts, "POST", "/engine/connections/lab/peek", map[string]any{"paths": []string{path.Join(l.host, "a.trc")}})
	if r.code != 409 || !strings.Contains(string(r.body), `"cancelled"`) {
		t.Errorf("cancelled prompt: %d %s", r.code, r.body)
	}
}

// The peek through the system ssh (the fake one runs the remote command here): the ranged command is what is run, and the summaries are the same.
func TestPeekConnectionCLI(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("the fake ssh is a shell script")
	}
	l := newSlowLab(t)
	fakeEnv(t, "FAKE_SSH_SLOW", "")
	big := l.put("io_waits.trc", "d", "io_waits.trc")
	small := l.put("level_1.trc", "d", "level_1.trc")
	ls := filepath.Join(t.TempDir(), "ls")
	var sb strings.Builder
	for _, p := range []string{big, small} {
		fi, _ := os.Stat(p)
		sb.WriteString("-rw-r-----    1 54321    54321 " + strconv.FormatInt(fi.Size(), 10) + " Oct 25 09:11 " + p + "\n")
	}
	os.WriteFile(ls, []byte(sb.String()), 0o644)
	fakeEnv(t, "FAKE_SFTP_LS", ls)
	a, r := l.peek("lab", big, small)
	if r.code != 200 {
		t.Fatalf("%d %s", r.code, r.body)
	}
	wantBig, _ := peek.File(context.Background(), big)
	wantSmall, _ := peek.File(context.Background(), small)
	if !a.Files[0].Partial || a.Files[0].Kind != "10046" || !a.Files[0].Start.Equal(*wantBig.Start) || a.Files[0].ElapsedUs != wantBig.ElapsedUs {
		t.Errorf("large: %s, local %s", jsonOf(t, a.Files[0]), jsonOf(t, wantBig))
	}
	if a.Files[1].Partial || jsonOf(t, a.Files[1]) != jsonOf(t, wantSmall) {
		t.Errorf("small: %s, local %s", jsonOf(t, a.Files[1]), jsonOf(t, wantSmall))
	}
	var dd, tail int
	for _, c := range sshtest.Calls(l.logs) {
		cmd := c.Args[len(c.Args)-1]
		if strings.Contains(cmd, "dd if=") {
			dd++
		}
		if strings.Contains(cmd, "tail -c") || strings.Contains(cmd, "gzip") {
			tail++
		}
	}
	if dd != 3 || tail != 0 { // the head and the tail of the large file, the whole of the small one
		t.Errorf("%d ranged reads, %d whole-file reads: want 3 and none", dd, tail)
	}
}

// TestPeekConnectionCompressed: a compressed file is not unpacked on the host and not read whole. An x.trc.gz is read from its first 64 KiB (partial, no end; whole when it is
// small), any other .gz and every .zip is answered from the listing alone with `compressed` set and no read; none of them is an error.
func TestPeekConnectionCompressed(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	dir := path.Join(l.host, "d")
	small := l.copyTo("traces/19c/level_1.trc", "d", "small.trc") // 7 KB
	big := l.copyTo("traces/19c/io_waits.trc", "d", "io_waits.trc")
	smallGz := filepath.ToSlash(packtest.Gzip(t, dir, small))
	bigGz := filepath.ToSlash(packtest.Gzip(t, dir, big))
	otherGz := path.Join(dir, "alert.log.gz")
	os.WriteFile(otherGz, []byte("not read"), 0o640)
	arch := packtest.Zip(t, path.Join(dir, "set.zip"), packtest.Member{Name: "a.trc", Src: small}, packtest.Member{Name: "b.trc", Src: big})
	fakeGz := path.Join(dir, "fake.trc.gz")
	os.WriteFile(fakeGz, []byte("this is not gzip data at all"), 0o640)
	paths := []string{smallGz, bigGz, otherGz, arch, fakeGz}
	before := traffic(l)
	a, r := l.peek("lab", paths...)
	if r.code != 200 {
		t.Fatalf("%d %s", r.code, r.body)
	}
	moved := traffic(l) - before
	for i, p := range paths {
		f := a.Files[i]
		if f.Path != p || !f.Compressed {
			t.Errorf("%s: path %q compressed %v", p, f.Path, f.Compressed)
		}
		if fi, _ := os.Stat(p); f.Size != fi.Size() {
			t.Errorf("%s: size %d, the compressed file's is %d", p, f.Size, fi.Size())
		}
	}
	whole, _ := peek.File(context.Background(), small)
	if g := a.Files[0]; g.Error != "" || g.Partial || g.Kind != "10046" || g.End == nil || g.SessionCount != whole.SessionCount {
		t.Errorf("small .trc.gz: %s", jsonOf(t, g))
	}
	if g := a.Files[1]; g.Error != "" || !g.Partial || g.End != nil || g.Kind != "10046" || g.Start == nil || len(g.Sessions) == 0 {
		t.Errorf("large .trc.gz: want a partial summary of the start: %s", jsonOf(t, g))
	}
	for _, i := range []int{2, 3} { // listing facts only: no content, no error
		if g := a.Files[i]; g.Error != "" || g.Partial || g.Kind != "" || g.Start != nil || g.Sessions == nil || len(g.Sessions) != 0 {
			t.Errorf("%s: want the listing facts only: %s", paths[i], jsonOf(t, g))
		}
	}
	if g := a.Files[4]; !strings.Contains(g.Error, "gzip") {
		t.Errorf("a .trc.gz that is not gzip: error %q", g.Error)
	}
	// the wire carries the first 64 KiB of the large one and the small one, and nothing of the others
	if limit := peek.DefaultCaps.Head + int64(smallFileSize(t, smallGz)) + 16<<10; moved > limit {
		t.Errorf("%d bytes moved, want at most %d (the head of one .gz, a small one, the listing)", moved, limit)
	}
	// a repeat is answered from what the connection keeps, the listing-only rows included
	before = traffic(l)
	b, r := l.peek("lab", smallGz, bigGz, otherGz, arch)
	if r.code != 200 || traffic(l) != before {
		t.Errorf("repeat: %d, %d more bytes", r.code, traffic(l)-before)
	}
	for i := range b.Files {
		if jsonOf(t, a.Files[i]) != jsonOf(t, b.Files[i]) {
			t.Errorf("repeat: %s differs", paths[i])
		}
	}
	// the whole file is not what the peek stands for: a plain trace and its copy compressed agree on what the start shows
	if got, want := a.Files[1], func() peek.Summary { s, _ := peek.File(context.Background(), big); return s }(); got.Instance != want.Instance || got.TraceFile != want.TraceFile || !got.Start.Equal(*want.Start) {
		t.Errorf("large .trc.gz: instance %q file %q start %v, the plain file's %q %q %v", got.Instance, got.TraceFile, got.Start, want.Instance, want.TraceFile, want.Start)
	}
}

func smallFileSize(t *testing.T, p string) int64 {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Size()
}
