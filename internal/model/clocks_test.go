package model

import (
	"slices"
	"strings"
	"testing"
	"time"
)

const workloadSet = "../../testdata/sets/workload"

func setNotesOf(m *Model) []string {
	var out []string
	for _, n := range m.Diag.Notes {
		if s, ok := strings.CutPrefix(n, SetNotePrefix); ok {
			out = append(out, s)
		}
	}
	return out
}

// One host, one boot: one clock, though two PX slave files pair their first tim (17:03:20) with the stamp Oracle wrote
// when the process started, 3.2 h earlier (13:49:40); the next stamp of the chain gives their wall clock.
func TestClocksOneHostStaleStamps(t *testing.T) {
	m := buildSet(t, Options{}, workloadSet)
	if n := m.Clocks(); n != 1 {
		t.Fatalf("clocks %d, want 1", n)
	}
	if ns := setNotesOf(m); len(ns) != 0 {
		t.Errorf("set notes %q, want none", ns)
	}
	stale := 0
	for _, n := range m.Diag.Notes {
		if strings.Contains(n, "behind the next stamp for the same tims") {
			stale++
		}
	}
	if stale != 2 {
		t.Errorf("%d stale stamp notes, want 2 (p000, p001)", stale)
	}
	first, last := m.WallRange(nil)
	for _, fe := range m.File.Files {
		if fe.FirstWallUs < first || fe.LastWallUs > last || time.UnixMicro(fe.FirstWallUs).UTC().Format("15:04") != "17:03" {
			t.Errorf("%s: wall %s, want 17:03 within the set's range", fe.Name, time.UnixMicro(fe.FirstWallUs).UTC().Format(time.TimeOnly))
		}
	}
	if d := (m.Span.LastWallUs - m.Span.FirstWallUs) - m.Span.Us(); d < -1000 || d > 1000 {
		t.Errorf("span walls %d µs apart from its tims", d)
	}
	px := 0
	for i := range m.Contexts {
		if m.Contexts[i].PX && m.Contexts[i].Parent != None {
			px++
		}
	}
	if px == 0 {
		t.Error("no PX slave context attached")
	}
}

// Two traces of one host after two instance starts: two clocks; the files keep their own walls and the order they are
// given in does not change the set's wall range.
func TestClocksTwoBoots(t *testing.T) {
	a := buildSet(t, Options{}, fixtures+"basic_binds.trc", fixtures+"bind_types.trc")
	b := buildSet(t, Options{}, fixtures+"bind_types.trc", fixtures+"basic_binds.trc")
	for _, m := range []*Model{a, b} {
		if n := m.Clocks(); n != 2 {
			t.Fatalf("clocks %d, want 2", n)
		}
		ns := setNotesOf(m)
		if len(ns) != 1 || !strings.HasPrefix(ns[0], "files use 2 tim clocks") {
			t.Errorf("set notes %q, want the clock note only (one database, instance, host, version)", ns)
		}
		if m.File.Files[0].Clock != 0 || m.File.Files[1].Clock != 1 {
			t.Errorf("clocks %d %d, want 0 1 (numbered in file order)", m.File.Files[0].Clock, m.File.Files[1].Clock)
		}
	}
	af, al := a.WallRange(nil)
	bf, bl := b.WallRange(nil)
	if af != bf || al != bl || af == 0 {
		t.Errorf("wall range %d..%d vs %d..%d", af, al, bf, bl)
	}
	for _, fe := range a.File.Files { // each stamp re-anchors the wall clock: within a millisecond of the tims
		if d := (fe.LastWallUs - fe.FirstWallUs) - (fe.LastTim - fe.FirstTim); d < -1000 || d > 1000 {
			t.Errorf("%s: wall %d µs, tim %d µs", fe.Name, fe.LastWallUs-fe.FirstWallUs, fe.LastTim-fe.FirstTim)
		}
	}
}

// A 19c and a 23ai trace: two clocks, databases, instances, hosts and versions, each said once.
func TestSetCheckMixedDatabases(t *testing.T) {
	m := buildSet(t, Options{}, fixtures+"io_waits.trc", "../../testdata/traces/23ai/basic_binds.trc")
	ns := setNotesOf(m)
	want := []string{"files use 2 tim clocks", "files come from 2 databases: cdb1 (id 1214129087), FREE (id 1514744704)",
		"files come from 2 instances: cdb1, FREE", "files come from 2 hosts:", "files come from 2 Oracle versions: 19.27.0.0.0, 23."}
	if len(ns) != len(want) {
		t.Fatalf("set notes %q", ns)
	}
	for i := range want {
		if !strings.HasPrefix(ns[i], want[i]) {
			t.Errorf("note %d %q, want %q...", i, ns[i], want[i])
		}
	}
	fe := m.File.Files[1]
	if fe.DBName != "FREE" || fe.Version == "" || fe.Node == "" || fe.Clock != 1 {
		t.Errorf("second file: %+v", fe)
	}
}

func TestClockTolerance(t *testing.T) {
	m := &Model{File: FileInfo{Files: []FileEntry{{Chain: 0}, {Chain: 1}, {Chain: 2}, {Chain: 3}}}}
	m.anchors = []wallAnchor{{file: 0, off: 1_000_000_000}, {file: 1, off: 1_000_400_000}, {file: 2, off: 1_000_900_000}, {file: 3, off: 1_003_000_000}}
	m.setClocks()
	got := []int{m.File.Files[0].Clock, m.File.Files[1].Clock, m.File.Files[2].Clock, m.File.Files[3].Clock}
	if got[0] != 0 || got[1] != 0 || got[2] != 0 || got[3] != 1 {
		t.Errorf("clocks %v, want [0 0 0 1]: neighbours within 1 s share a clock", got)
	}
}

func buildSet(t *testing.T, opts Options, paths ...string) *Model {
	t.Helper()
	m, err := BuildFiles(paths, opts)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// A forward step of the wall clock inside a file is no stale stamp: the anchors before the step keep their offset;
// a stamp low against the next one and the first of its process is.
func TestStaleStampsOnly(t *testing.T) {
	m := &Model{File: FileInfo{Files: []FileEntry{{Name: "a.trc", Chain: 0}, {Name: "b.trc", Chain: 1}}}}
	h := int64(3_600_000_000)
	m.anchors = []wallAnchor{
		{file: 0, line: 10, off: 5 * h}, {file: 0, line: 20, off: 5 * h}, {file: 0, line: 30, off: 6 * h}, // a clock step after line 20
		{file: 1, line: 10, off: 2 * h}, {file: 1, line: 20, off: 5 * h}, // b: a stale first stamp
	}
	m.fixStaleAnchors()
	got := []int64{m.anchors[0].off, m.anchors[1].off, m.anchors[2].off, m.anchors[3].off, m.anchors[4].off}
	want := []int64{5 * h, 5 * h, 6 * h, 5 * h, 5 * h}
	if !slices.Equal(got, want) {
		t.Errorf("offsets %v, want %v", got, want)
	}
	if len(m.Diag.Notes) != 1 || !strings.HasPrefix(m.Diag.Notes[0], "b.trc: a time stamp 3.0 h behind") {
		t.Errorf("notes %q", m.Diag.Notes)
	}
}
