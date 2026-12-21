package sshcli

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
)

func TestRangeBlockAndScript(t *testing.T) {
	for _, tc := range []struct {
		from, length          int64
		bs, skip, count, drop int64
	}{
		{0, 1000, 512, 0, 2, 0},
		{0, 512, 512, 0, 1, 0},
		{513, 700, 512, 1, 2, 1},                   // starts one byte into block 1, ends inside block 2
		{1000, 1, 512, 1, 1, 488},                  // one byte
		{4096 * 3, 4096, 512, 24, 8, 0},            // aligned (a short range is read in 512-byte blocks)
		{4096*3 + 1, 4096, 512, 24, 9, 1},          // one byte off: one more block
		{1_000_003, 65536, 4096, 244, 17, 579},     // the usual head of a peek: 17 blocks of 4 KiB for 64 KiB
		{5 << 30, 4 << 20, 4096, 1310720, 1024, 0}, // megabytes: still 4 KiB blocks
		{5 << 30, 32 << 20, 65536, 81920, 512, 0},  // tens of megabytes in 64 KiB blocks
	} {
		script, drop := rangeScript("/u01/a b'c.trc", tc.from, tc.length)
		if got := rangeBlock(tc.length); got != tc.bs {
			t.Errorf("block for %d: %d, want %d", tc.length, got, tc.bs)
		}
		if drop != tc.drop {
			t.Errorf("from %d len %d: drop %d, want %d", tc.from, tc.length, drop, tc.drop)
		}
		if !strings.Contains(script, " bs="+itoa(tc.bs)+" ") || !strings.Contains(script, " count="+itoa(tc.count)+" ") {
			t.Errorf("from %d len %d: %s", tc.from, tc.length, script)
		}
		if tc.skip > 0 && !strings.Contains(script, " $o="+itoa(tc.skip)+" ") || tc.skip == 0 && strings.Contains(script, "$o") {
			t.Errorf("from %d len %d: skip %d: %s", tc.from, tc.length, tc.skip, script)
		}
		// what the blocks cover holds the range, and no whole block more than needed is read
		if lo, hi := tc.skip*tc.bs, (tc.skip+tc.count)*tc.bs; lo > tc.from || hi < tc.from+tc.length || hi-tc.bs >= tc.from+tc.length || lo+tc.bs <= tc.from {
			t.Errorf("from %d len %d: blocks cover [%d,%d)", tc.from, tc.length, lo, hi)
		}
		// POSIX, one line, no command substitution, no GNU or BSD options; the path is quoted, so a quote in it is closed and reopened
		cmd := remote.ShCommand(script)
		if strings.ContainsAny(cmd, "\n\r") || strings.Contains(cmd, "$(") || strings.Contains(cmd, "head -c") || strings.Contains(cmd, "iflag") || strings.Contains(cmd, "status=") || strings.Contains(cmd, "gzip") {
			t.Errorf("the command is not POSIX on one line: %s", cmd)
		}
		if !strings.Contains(script, "if='/u01/a b'\\''c.trc'") {
			t.Errorf("path not quoted: %s", script)
		}
	}
}

// the ranges of the proof, through the fake ssh (which runs the command with the local sh): the bytes are the file's, whatever the block
// size and alignment, and the command is the ranged one and never compressed.
func TestFetchRangeBytes(t *testing.T) {
	logs := fakeEnv(t)
	c := bridged(t, &remote.FakePrompter{})
	p := sshtest.Fixture("traces/19c/io_waits.trc")
	want, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	size := int64(len(want))
	for _, tc := range append(sshtest.RangeCases(size),
		sshtest.RangeCase{Name: "one byte at the end", From: size - 1, Length: 1},
		sshtest.RangeCase{Name: "one byte at 0", From: 0, Length: 1},
		sshtest.RangeCase{Name: "block boundaries 511..513", From: 511, Length: 3},
		sshtest.RangeCase{Name: "just over 16 KiB", From: 4095, Length: 16<<10 + 1},
		sshtest.RangeCase{Name: "2 MiB across the whole file", From: 100, Length: 2 << 20},
	) {
		var buf bytes.Buffer
		var last int64 = -1
		err := c.Fetch(context.Background(), p, &buf, remote.FetchOptions{From: tc.From, Length: tc.Length, Progress: func(x int64) { last = x }})
		if err != nil {
			t.Errorf("%s: %v", tc.Name, err)
			continue
		}
		var exp []byte
		if tc.From < size {
			exp = want[tc.From:min(size, tc.From+tc.Length)]
		}
		if !bytes.Equal(buf.Bytes(), exp) {
			t.Errorf("%s: %d bytes at %d, want %d", tc.Name, buf.Len(), tc.From, len(exp))
		}
		if len(exp) > 0 && last != tc.From+int64(len(exp)) {
			t.Errorf("%s: progress ended at %d, want %d (an absolute offset)", tc.Name, last, tc.From+int64(len(exp)))
		}
	}
	for _, call := range sshtest.Calls(logs) {
		cmd := call.Args[len(call.Args)-1]
		if strings.Contains(cmd, "gzip") || strings.Contains(cmd, "tail") {
			t.Fatalf("a ranged read ran %q: no gzip, no tail", cmd)
		}
	}
}

func TestFetchRangeErrors(t *testing.T) {
	fakeEnv(t)
	c := bridged(t, &remote.FakePrompter{})
	ctx := context.Background()
	err := c.Fetch(ctx, "/no/such/file.trc", &bytes.Buffer{}, remote.FetchOptions{From: 10, Length: 100})
	if err == nil || !strings.Contains(err.Error(), "/no/such/file.trc: cannot read") {
		t.Errorf("missing file: %v", err)
	}
	// a directory passes the readable test and dd refuses it: the same answer
	err = c.Fetch(ctx, t.TempDir(), &bytes.Buffer{}, remote.FetchOptions{From: 10, Length: 100})
	if err == nil || !strings.Contains(err.Error(), "cannot read") {
		t.Errorf("directory: %v", err)
	}
	// a path with a quote and a space
	p := filepath.Join(t.TempDir(), "it's here.trc")
	os.WriteFile(p, []byte("0123456789abcdef"), 0o644)
	var buf bytes.Buffer
	if err := c.Fetch(ctx, p, &buf, remote.FetchOptions{From: 3, Length: 4}); err != nil || buf.String() != "3456" {
		t.Errorf("quoted path: %q %v", buf.String(), err)
	}
}

// On Solaris the script seeks with iseek= (skip= may read and discard what it skips, which is "incredibly slow" for a disk file, says the
// man page). The man page is all this was read from: here a shim uname says SunOS and a shim dd that takes iseek= stands in for it, to see
// that the branch is the one taken, with the arguments the man page names, and that the answer is the same bytes.
func TestRangeScriptSunOS(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell scripts")
	}
	bin := t.TempDir()
	log := filepath.Join(bin, "dd.log")
	realDD, err := exec.LookPath("dd")
	if err != nil {
		t.Skip("no dd")
	}
	os.WriteFile(filepath.Join(bin, "uname"), []byte("#!/bin/sh\necho SunOS\n"), 0o755)
	// a dd that only knows iseek=, as a check that skip= is not used
	os.WriteFile(filepath.Join(bin, "dd"), []byte("#!/bin/sh\necho \"$*\" >> "+log+"\nfor a; do case $a in skip=*) echo 'dd: bad operand' >&2; exit 2;; iseek=*) a=skip=${a#iseek=};; esac; set -- \"$@\" \"$a\"; shift; done\nexec "+realDD+" \"$@\"\n"), 0o755)
	p := sshtest.Fixture("traces/19c/io_waits.trc")
	want, _ := os.ReadFile(p)
	script, drop := rangeScript(p, 100000, 5000)
	cmd := exec.Command("/bin/sh", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if got := out[drop:]; !bytes.Equal(got[:5000], want[100000:105000]) {
		t.Errorf("the bytes differ")
	}
	if b, _ := os.ReadFile(log); !strings.Contains(string(b), "iseek=195") || strings.Contains(string(b), "skip=") {
		t.Errorf("dd was called with %q", b)
	}
	// elsewhere: skip=
	os.WriteFile(filepath.Join(bin, "uname"), []byte("#!/bin/sh\necho Linux\n"), 0o755)
	os.WriteFile(filepath.Join(bin, "dd"), []byte("#!/bin/sh\necho \"$*\" > "+log+"\nexec "+realDD+" \"$@\"\n"), 0o755)
	cmd = exec.Command("/bin/sh", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	if out, err := cmd.Output(); err != nil || !bytes.Equal(out[drop:drop+5000], want[100000:105000]) {
		t.Fatalf("%v", err)
	}
	if b, _ := os.ReadFile(log); !strings.Contains(string(b), "skip=195") || strings.Contains(string(b), "iseek") {
		t.Errorf("dd was called with %q", b)
	}
}

// TestRangedFetchWire is the proof behind the peek of remote files for the
// system ssh: a ranged read moves the range and not the file. Real OpenSSH
// against the in-process server, which counts the bytes of its connections:
// through a ControlMaster (one login, the reads are channels of it) and
// with a connection per read (each also pays a key exchange and a login,
// which the report says).
func TestRangedFetchWire(t *testing.T) {
	for _, mux := range []bool{true, false} {
		name := map[bool]string{true: "multiplexed", false: "a connection per read"}[mux]
		t.Run(name, func(t *testing.T) {
			fp := &remote.FakePrompter{ByKind: map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "s3cret"}}
			c, srv, _ := openssh(t, fp)
			c.NoMultiplex = !mux
			for _, f := range []struct{ name, path string }{
				{"io_waits.trc", sshtest.Fixture("traces/19c/io_waits.trc")},
				{"large file", sshtest.BigTrace(t)},
			} {
				t.Run(f.name, func(t *testing.T) {
					rs := sshtest.ProveRanges(t, c, srv, f.path)
					fi, _ := os.Stat(f.path)
					t.Logf("cli, %s, %s (%d bytes):\n%s", name, f.name, fi.Size(), sshtest.FormatRanges(rs))
				})
			}
			if mux {
				if n := srv.Logins(); n != 1 {
					t.Errorf("%d logins, want 1", n)
				}
			}
			for _, cmd := range srv.Execs() {
				if strings.Contains(cmd, "gzip") || strings.Contains(cmd, "tail") {
					t.Errorf("a ranged read ran %q", cmd)
				}
			}
			if l := srv.Lingered(); len(l) != 0 {
				t.Errorf("commands left running on the host: %q", l)
			}
		})
	}
}
