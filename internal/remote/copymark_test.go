package remote

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// memSSH is an SSH of a few files in memory.
type memSSH struct {
	mu      sync.Mutex
	files   map[string][]byte
	mtime   time.Time
	lsErr   error  // what Ls fails with (the host is away, say)
	fetches int    // Fetch calls
	cut     int    // > 0: a Fetch writes this many bytes and then fails with errCut
	grow    []byte // appended to the file during the next Fetch, after the listing (a trace that is being written)
}

var errCut = errors.New("connection reset by peer")

func newMem(files map[string]string) *memSSH {
	m := &memSSH{files: map[string][]byte{}, mtime: time.Date(2026, 12, 20, 9, 30, 0, 0, time.UTC)}
	for p, s := range files {
		m.files[p] = []byte(s)
	}
	return m
}

func (m *memSSH) Transport() string                      { return "mem" }
func (m *memSSH) Test(context.Context) (string, error)   { return "mem", nil }
func (m *memSSH) Diag(context.Context) ([]string, error) { return nil, nil }
func (m *memSSH) Follow(context.Context, string, int64) (io.ReadCloser, error) {
	return nil, errors.New("no follow")
}
func (m *memSSH) Close() error { return nil }

func (m *memSSH) Ls(_ context.Context, p string) ([]Entry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.lsErr != nil {
		return nil, m.lsErr
	}
	b, ok := m.files[p]
	if !ok {
		return nil, fmt.Errorf("ls %s: file does not exist", p)
	}
	return []Entry{{Name: path.Base(p), Path: p, Size: int64(len(b)), Mode: "-rw-r-----", ModTime: m.mtime}}, nil
}

func (m *memSSH) Fetch(ctx context.Context, p string, w io.Writer, o FetchOptions) error {
	m.mu.Lock()
	m.fetches++
	b := m.files[p]
	if g := m.grow; g != nil {
		m.files[p] = append(append([]byte(nil), b...), g...)
		b, m.grow = m.files[p], nil
	}
	cut := m.cut
	m.mu.Unlock()
	if o.From > int64(len(b)) {
		return nil
	}
	b = b[o.From:]
	if o.Length > 0 && o.Length < int64(len(b)) {
		b = b[:o.Length]
	}
	if cut > 0 && cut < len(b) {
		w.Write(b[:cut])
		return errCut
	}
	_, err := w.Write(b)
	return err
}

func (m *memSSH) set(p, s string) {
	m.mu.Lock()
	m.files[p] = []byte(s)
	m.mu.Unlock()
}

func (m *memSSH) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.fetches
}

const rp = "/u01/trace/cdb1_ora_4711.trc"

func copyOne(t *testing.T, m *memSSH, local string, o CopyOptions) (CopyResult, error) {
	t.Helper()
	return CopySet(context.Background(), m, []string{rp}, []string{local}, o)
}

func TestCopyMarkLifecycle(t *testing.T) {
	local := filepath.Join(t.TempDir(), "x", "cdb1_ora_4711.trc")
	body := strings.Repeat("WAIT #1: nam='db file sequential read' ela= 5\n", 80)
	m := newMem(map[string]string{rp: body[:900]})
	o := CopyOptions{Marks: true}

	// a copy that reaches the size the host listed is marked: size, the host's time, when it was copied
	before := time.Now().Add(-time.Second)
	if _, err := copyOne(t, m, local, o); err != nil {
		t.Fatal(err)
	}
	mk, ok := ReadMark(local)
	if !ok || mk.Size != 900 || mk.RemoteSize != 900 || !mk.RemoteModified.Equal(m.mtime) || mk.CopiedAt.Before(before) || mk.Version != markVersion {
		t.Fatalf("mark after a complete copy: %+v %v", mk, ok)
	}
	if fi, err := os.Stat(MarkPath(local)); err != nil || runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Errorf("marker file: %v %v, want 0600", fi, err)
	}
	if left, _ := filepath.Glob(filepath.Join(filepath.Dir(local), ".mtkprof-mark-*")); len(left) > 0 {
		t.Errorf("temporary marker files left: %v", left)
	}

	// an equal size is a no-op that does not ask the host for the data again, and keeps the marker as it is
	n := m.count()
	if _, err := copyOne(t, m, local, o); err != nil {
		t.Fatal(err)
	}
	if m.count() != n {
		t.Errorf("a complete copy was fetched again")
	}
	if mk2, ok := ReadMark(local); !ok || mk2 != mk {
		t.Errorf("a no-op changed the marker: %+v -> %+v", mk, mk2)
	}

	// the host's file grew; the copy is cancelled halfway: no marker over the partial file
	m.set(rp, body[:2000])
	m.cut = 500
	if _, err := copyOne(t, m, local, o); !errors.Is(err, errCut) {
		t.Fatalf("cut copy: %v", err)
	}
	if fi, _ := os.Stat(local); fi.Size() != 1400 {
		t.Fatalf("partial copy is %d bytes", fi.Size())
	}
	if _, err := os.Stat(MarkPath(local)); !os.IsNotExist(err) {
		t.Errorf("marker still there over a partial copy: %v", err)
	}
	if _, ok := ReadMark(local); ok {
		t.Errorf("a partial copy reads as complete")
	}

	// the resume completes it: marked again, with the new size
	m.cut = 0
	if _, err := copyOne(t, m, local, o); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(local); string(got) != body[:2000] {
		t.Fatalf("resumed copy differs")
	}
	if mk, ok = ReadMark(local); !ok || mk.Size != 2000 || mk.RemoteSize != 2000 {
		t.Errorf("mark after the resume: %+v %v", mk, ok)
	}

	// the host's file grows again: an online open extends the copy and marks it again
	m.set(rp, body)
	if _, err := copyOne(t, m, local, o); err != nil {
		t.Fatal(err)
	}
	if mk, ok = ReadMark(local); !ok || mk.Size != int64(len(body)) {
		t.Errorf("mark after the host's file grew: %+v %v", mk, ok)
	}

	// the copy's size no longer the recorded one: not valid (a byte appended, then one cut)
	f, _ := os.OpenFile(local, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString("x")
	f.Close()
	if _, ok := ReadMark(local); ok {
		t.Errorf("marker valid for a copy that grew by a byte")
	}
	os.Truncate(local, int64(len(body))-1)
	if _, ok := ReadMark(local); ok {
		t.Errorf("marker valid for a copy that lost a byte")
	}
	// ... and a copy that is that size again, with the marker in place, is valid again (the size is the test)
	os.Truncate(local, int64(len(body)))
	if _, ok := ReadMark(local); !ok {
		t.Errorf("marker not valid for the size it records")
	}
	// a marker of another version, a damaged one, one without a time: not valid
	for _, bad := range []string{`{"version":9,"size":%d,"copiedAt":"2026-12-20T09:30:00Z"}`, `{not json`, `{"version":1,"size":%d}`, ``} {
		os.WriteFile(MarkPath(local), []byte(strings.ReplaceAll(bad, "%d", fmt.Sprint(len(body)))), 0o600)
		if _, ok := ReadMark(local); ok {
			t.Errorf("marker %q valid", bad)
		}
	}
}

func TestCopyMarkCrashMidResume(t *testing.T) {
	// a crash in the middle of a resume: the marker was cleared first, so there is none; and if the clearing
	// had been lost, the copy has grown past the size it records and does not count
	local := filepath.Join(t.TempDir(), "a.trc")
	m := newMem(map[string]string{rp: strings.Repeat("a", 1000)})
	if _, err := copyOne(t, m, local, CopyOptions{Marks: true}); err != nil {
		t.Fatal(err)
	}
	saved, _ := os.ReadFile(MarkPath(local))
	m.set(rp, strings.Repeat("a", 3000))
	m.cut = 100
	copyOne(t, m, local, CopyOptions{Marks: true})
	if _, err := os.Stat(MarkPath(local)); !os.IsNotExist(err) {
		t.Fatalf("marker not cleared before the write: %v", err)
	}
	os.WriteFile(MarkPath(local), saved, 0o600) // the lost clearing
	if _, ok := ReadMark(local); ok {
		t.Errorf("the old marker counts for a copy that has been written to since")
	}
}

func TestCopyMarkOfACopyMadeBeforeMarkers(t *testing.T) {
	// a complete copy without a marker (made by an older version): an online open that finds it as long as the
	// host's file marks it, without fetching, dated by the copy's own time; one that is shorter is resumed
	local := filepath.Join(t.TempDir(), "a.trc")
	body := strings.Repeat("b", 700)
	os.WriteFile(local, []byte(body), 0o600)
	old := time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	os.Chtimes(local, old, old)
	m := newMem(map[string]string{rp: body})
	if _, ok := ReadMark(local); ok {
		t.Fatal("a copy without a marker is valid")
	}
	if _, err := copyOne(t, m, local, CopyOptions{Marks: true}); err != nil {
		t.Fatal(err)
	}
	mk, ok := ReadMark(local)
	if !ok || !mk.CopiedAt.Equal(old) || m.count() != 0 {
		t.Errorf("mark %+v %v, %d fetches", mk, ok, m.count())
	}
	// without Marks nothing is written next to the copy
	other := filepath.Join(t.TempDir(), "b.trc")
	if _, err := copyOne(t, m, other, CopyOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(MarkPath(other)); !os.IsNotExist(err) {
		t.Errorf("a marker without Marks: %v", err)
	}
}

func TestCopyMarkLongerAndReplaced(t *testing.T) {
	// a copy longer than the host's file (rotated): fetched again from the start, marked once complete
	local := filepath.Join(t.TempDir(), "a.trc")
	m := newMem(map[string]string{rp: strings.Repeat("a", 1000)})
	if _, err := copyOne(t, m, local, CopyOptions{Marks: true}); err != nil {
		t.Fatal(err)
	}
	m.set(rp, strings.Repeat("z", 400))
	if _, err := copyOne(t, m, local, CopyOptions{Marks: true}); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(local)
	mk, ok := ReadMark(local)
	if string(got) != strings.Repeat("z", 400) || !ok || mk.Size != 400 {
		t.Errorf("rotated: %d bytes, mark %+v %v", len(got), mk, ok)
	}
	// a file that grows while it is copied ends past the size listed, and the marker records where it ended
	m.set(rp, strings.Repeat("y", 1000))
	m.grow = []byte(strings.Repeat("g", 77))
	if _, err := copyOne(t, m, local, CopyOptions{Marks: true}); err != nil {
		t.Fatal(err)
	}
	mk, ok = ReadMark(local)
	if !ok || mk.Size != 1077 || mk.RemoteSize != 1000 {
		t.Errorf("grew while copied: %+v %v", mk, ok)
	}
}

func TestCopySetOffline(t *testing.T) {
	dir := t.TempDir()
	a, b := filepath.Join(dir, "a.trc"), filepath.Join(dir, "b.trc")
	pa, pb := "/u01/a.trc", "/u01/b.trc"
	m := newMem(map[string]string{pa: strings.Repeat("a", 300), pb: strings.Repeat("b", 500)})
	set := func(o CopyOptions) (CopyResult, error) {
		return CopySet(context.Background(), m, []string{pa, pb}, []string{a, b}, o)
	}
	if _, err := set(CopyOptions{Marks: true}); err != nil {
		t.Fatal(err)
	}
	away := errors.New("lookup db1: no such host")
	m.lsErr = &net.OpError{Op: "dial", Net: "tcp", Err: away}

	// every file has a valid marker: read as they are
	fetched := m.count()
	res, err := set(CopyOptions{Marks: true, Offline: true})
	if err != nil || !res.Offline || !errors.Is(res.Cause, away) || len(res.Marks) != 2 || res.Marks[0].Size != 300 || res.Marks[1].Size != 500 {
		t.Fatalf("offline: %+v %v", res, err)
	}
	if m.count() != fetched {
		t.Errorf("fetched while offline")
	}

	// one of the two has no complete copy: the open fails with the connection error and names it
	os.Truncate(b, 200)
	_, err = set(CopyOptions{Marks: true, Offline: true})
	var nc *NoCopyError
	if !errors.As(err, &nc) || len(nc.Missing) != 1 || nc.Missing[0] != pb || !errors.Is(err, away) || !Unreachable(err) {
		t.Fatalf("one partial copy: %v", err)
	}
	if msg := err.Error(); !strings.Contains(msg, "no such host") || !strings.Contains(msg, pb) || strings.Contains(msg, pa) {
		t.Errorf("message %q", msg)
	}
	os.Remove(MarkPath(a))
	if _, err = set(CopyOptions{Marks: true, Offline: true}); !errors.As(err, &nc) || len(nc.Missing) != 2 {
		t.Errorf("both without: %v", err)
	}
	if fi, _ := os.Stat(b); fi.Size() != 200 {
		t.Errorf("an offline attempt changed a copy")
	}

	// not asked for: the plain error. Not unreachable: the plain error, whatever markers there are
	if _, err = set(CopyOptions{Marks: true}); err == nil || errors.As(err, &nc) {
		t.Errorf("offline not allowed: %v", err)
	}
	if _, err = set(CopyOptions{Offline: true}); err == nil || errors.As(err, &nc) {
		t.Errorf("offline without Marks: %v", err)
	}
	if _, err := set(CopyOptions{Marks: true}); err == nil {
		t.Fatal("expected an error")
	}
	m.lsErr = errors.New("ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain")
	if _, err = set(CopyOptions{Marks: true, Offline: true}); err == nil || errors.As(err, &nc) || !strings.Contains(err.Error(), "unable to authenticate") {
		t.Errorf("a refused login: %v", err)
	}
	m.lsErr = nil
	if _, err := set(CopyOptions{Marks: true}); err != nil { // back online: both are complete again
		t.Fatal(err)
	}
	m.lsErr = &net.OpError{Op: "dial", Net: "tcp", Err: away}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err = CopySet(ctx, m, []string{pa, pb}, []string{a, b}, CopyOptions{Marks: true, Offline: true}); err == nil || errors.As(err, &nc) {
		t.Errorf("a cancelled job fell back: %v", err)
	}
	// a file the host says is gone is an error, not a reason to read the copy
	m.lsErr = nil
	delete(m.files, pa)
	if _, err = set(CopyOptions{Marks: true, Offline: true}); err == nil || errors.As(err, &nc) || !strings.Contains(err.Error(), pa) {
		t.Errorf("a file that is gone: %v", err)
	}
}

func TestLocalBaseRefusesMarkerNames(t *testing.T) {
	if _, err := LocalBase("/u01/x.trc" + MarkSuffix); err == nil {
		t.Errorf("a remote file named like a marker is copied")
	}
	if b, err := LocalBase("/u01/x.trc"); err != nil || b != "x.trc" {
		t.Errorf("x.trc: %q %v", b, err)
	}
}

func TestMarkSuffixIsNotATrace(t *testing.T) {
	if strings.HasSuffix(strings.ToLower("a.trc"+MarkSuffix), ".trc") {
		t.Errorf("a marker would be read as a trace file")
	}
	if !bytes.HasPrefix([]byte(MarkSuffix), []byte(".")) {
		t.Errorf("suffix %q", MarkSuffix)
	}
}
