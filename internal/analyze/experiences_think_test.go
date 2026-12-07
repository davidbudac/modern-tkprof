package analyze

import (
	"path/filepath"
	"strconv"
	"testing"
)

// think_time.trc (testdata/gen/sc_think_time.sql): one SQL*Plus user, four
// actions separated by 3, 2 and 4 s of client think time, with pauses of 0.2
// to 0.5 s inside the actions. At the default 1 s the session is four
// experiences, cut exactly at the three long client waits (lines 121, 180,
// 308); at 100 ms the short pauses cut as well.
func TestExperiencesThinkTime(t *testing.T) {
	path := filepath.Join(fixtures, "think_time.trc")
	m := buildExp(t, path)
	lines := traceLines(t, path)

	x := ExperiencesOf(m, DefaultThinkUs)
	want := [][2]int{{32, 118}, {122, 174}, {181, 295}, {309, 594}}
	oceans := []int{121, 180, 308}
	if x.Count != len(want) || len(x.List) != len(want) || len(x.Sessions) != 1 {
		t.Fatalf("at 1 s: %d experiences in %d sessions, want %d in 1", x.Count, len(x.Sessions), len(want))
	}
	for i, e := range x.List {
		if e.ID != i+1 || e.FirstLine != want[i][0] || e.LastLine != want[i][1] {
			t.Errorf("experience %d: #%d lines %d-%d, want %d-%d", i, e.ID, e.FirstLine, e.LastLine, want[i][0], want[i][1])
		}
		if i == 0 {
			if e.GapUs != 0 {
				t.Errorf("experience 1: gap %d µs, want 0", e.GapUs)
			}
			continue
		}
		mt := reWaitEla.FindStringSubmatch(lines[oceans[i-1]])
		if mt == nil || mt[1] != "SQL*Net message from client" {
			t.Fatalf("line %d is %q, the fixture changed", oceans[i-1], lines[oceans[i-1]])
		}
		ela, _ := strconv.ParseInt(mt[2], 10, 64)
		// the gap is the client wait plus the few µs around it
		if e.GapUs < ela || e.GapUs > ela+5000 {
			t.Errorf("experience %d: gap %d µs, client wait on line %d is %d µs", e.ID, e.GapUs, oceans[i-1], ela)
		}
	}

	if fine := ExperiencesOf(m, 100_000); fine.Count != 7 {
		t.Errorf("at 100 ms: %d experiences, want 7 (the 0.3, 0.2 and 0.5 s pauses cut too)", fine.Count)
	}
}
