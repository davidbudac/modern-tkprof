package sshtest

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/remote"
)

// repoFile is the absolute path of a file of the repository (this file lives
// in internal/remote/sshtest).
func repoFile(rel string) string {
	_, here, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(here), "..", "..", "..", filepath.FromSlash(rel))
}

// Fixture is the absolute path of a file under the repository's testdata.
func Fixture(rel string) string { return repoFile("testdata/" + rel) }

// BigTrace is a trace file of at least 32 MiB: testdata/big/big_loop.trc
// (118 MB, not in the repository) when it is there, else a concatenation of
// io_waits.trc in a temporary directory. It says which it is.
func BigTrace(t testing.TB) string {
	t.Helper()
	if p := Fixture("big/big_loop.trc"); fileSize(p) >= 32<<20 {
		return p
	}
	one, err := os.ReadFile(Fixture("traces/19c/io_waits.trc"))
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "big_concat.trc")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	for n := 0; n < 32<<20; n += len(one) {
		if _, err := f.Write(one); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return p
}

func fileSize(p string) int64 {
	fi, err := os.Stat(p)
	if err != nil {
		return -1
	}
	return fi.Size()
}

// RangeCase is one ranged read of a file.
type RangeCase struct {
	Name         string
	From, Length int64
}

// RangeCases are the ranges the proof reads from a file of the given size:
// the head, a short read, offsets that are not a multiple of any block size,
// a block-aligned one, a range longer than one read of either transport, the
// last bytes, a range that runs past the end, and ranges at and after it.
func RangeCases(size int64) []RangeCase {
	tail := func(n int64) int64 { return max(0, size-n) }
	return []RangeCase{
		{"head 64 KiB", 0, 64 << 10},
		{"head 1 KiB", 0, 1 << 10},
		{"unaligned 64 KiB", size/3 + 7, 64 << 10},
		{"unaligned 700 bytes", size/2 + 513, 700},
		{"unaligned 20 KiB", size/5 + 4093, 20 << 10},
		{"aligned 4 KiB", 4096 * 3, 4096},
		{"1 MiB + 5", size/4 + 13, 1<<20 + 5},
		{"tail 64 KiB", tail(64 << 10), 64 << 10},
		{"tail 1 KiB", tail(1 << 10), 1 << 10},
		{"runs past the end", tail(1000), 64 << 10},
		{"starts at the end", size, 100},
		{"starts past the end", size + 5000, 100},
	}
}

// RangeResult is what one case moved.
type RangeResult struct {
	RangeCase
	Got  int64 // bytes written to the destination
	Wire int64 // bytes on the wire, both directions, beyond what a one-byte read costs
	Cost int64 // the same, with the one-byte read's cost not taken away
}

// ProveRanges reads every case of RangeCases from the file at path through
// c.Fetch with a Length, and fails the test unless
//   - the bytes are exactly the file's bytes at that range (fewer at the end
//     of the file, none at or past it), and
//   - the wire carried no more than the range plus 12.5 % plus 4 KiB beyond
//     what a read of one byte costs (the channel, the command and the
//     replies: not the file), and no more than twice the range plus 32 KiB
//     in all (a connection that is set up for each read costs a key exchange
//     and a login on top).
//
// The first read warms the connection up (the transport's login is not what
// is measured). srv must be the server c reads from, and nothing else may
// use it meanwhile.
func ProveRanges(t testing.TB, c remote.SSH, srv *Server, path string) []RangeResult {
	t.Helper()
	ctx := context.Background()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fi, _ := f.Stat()
	size := fi.Size()

	traffic := func() int64 { in, out := srv.Traffic(); return in + out }
	read := func(from, length int64) ([]byte, int64, error) {
		var buf bytes.Buffer
		before := traffic()
		err := c.Fetch(ctx, path, &buf, remote.FetchOptions{From: from, Length: length})
		return buf.Bytes(), traffic() - before, err
	}
	if _, _, err := read(0, 1); err != nil { // warm-up: the login, the sftp subsystem
		t.Fatal("warm-up read:", err)
	}
	_, fixed, err := read(0, 1)
	if err != nil {
		t.Fatal(err)
	}
	var out []RangeResult
	for _, tc := range RangeCases(size) {
		got, wire, err := read(tc.From, tc.Length)
		if err != nil {
			t.Errorf("%s: %v", tc.Name, err)
			continue
		}
		want := make([]byte, 0)
		if tc.From < size {
			want = make([]byte, min(tc.Length, size-tc.From))
			if _, err := f.ReadAt(want, tc.From); err != nil {
				t.Fatal(err)
			}
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s: %d bytes at %d, want the file's %d bytes there", tc.Name, len(got), tc.From, len(want))
			continue
		}
		r := RangeResult{RangeCase: tc, Got: int64(len(got)), Wire: wire - fixed, Cost: wire}
		out = append(out, r)
		if limit := r.Got + r.Got/8 + 4096; r.Wire > limit {
			t.Errorf("%s: %d bytes moved beyond a one-byte read's cost (%d), for %d wanted: more than %d", tc.Name, r.Wire, fixed, r.Got, limit)
		}
		if limit := 2*r.Got + 32<<10; r.Cost > limit {
			t.Errorf("%s: %d bytes on the wire for %d wanted: more than %d", tc.Name, r.Cost, r.Got, limit)
		}
	}
	return out
}

// FormatRanges lays the results out for a test log or a report.
func FormatRanges(rs []RangeResult) string {
	var b bytes.Buffer
	for _, r := range rs {
		fmt.Fprintf(&b, "  %-22s from %-10d len %-8d got %-8d wire +%-7d (%d in all)\n", r.Name, r.From, r.Length, r.Got, r.Wire, r.Cost)
	}
	return b.String()
}
