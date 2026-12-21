package diag

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func pxFixture(t *testing.T, name string) (*Reader, *PXReading) {
	t.Helper()
	dir := diagDir
	if name == "px_trace_10046" {
		dir = tracesDir
	}
	r, err := OpenFile(filepath.Join(dir, name+".trc"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	for _, n := range r.Scan.Top {
		if n.Kind == "px" {
			rd, err := r.Reading(n.ID)
			if err != nil {
				t.Fatal(err)
			}
			return r, rd.(*PXReading)
		}
	}
	t.Fatalf("%s: no px node", name)
	return nil, nil
}

func pint(p *int) int {
	if p == nil {
		return -1
	}
	return *p
}

// Every run of every fixture: what was asked for, what it got, and how the granules add up. The numbers of a run are
// those of the trace's own lines (testdata/gen/sc_px_trace_*.sql says what each scenario sets up).
func TestPXRuns(t *testing.T) {
	type run struct {
		outcome        string
		req, dop, sets int
		granules       int
		blocks         int64
		checks         string // state of the two checks
		reductions     int
	}
	for name, want := range map[string][]run{
		"px_trace_join":      {{PXParallel, 4, 4, 2, 103, 1204 + 7059, "match match", 0}},
		"px_trace_downgrade": {{PXDowngraded, 16, 4, 2, 52, 7059, "match match", 2}},
		"px_trace_serial":    {{PXSerial, 4, 0, 0, 0, 0, "", 1}},
		"px_trace_refused":   {{PXRefused, 16, -1, 2, 0, 0, "", 2}},
		"px_trace_queue":     {{PXParallel, 4, 4, 2, 53, 7059, "match match", 0}},
		"px_trace_trees":     {{PXParallel, 4, 4, 2, 52, 7059, "match match", 0}, {PXParallel, 2, 2, 1, 31, 496, "match match", 0}},
		"px_trace_repeat": {{PXParallel, 2, 2, 1, 31, 496, "match match", 0}, {PXParallel, 2, 2, 1, 31, 496, "match match", 0},
			{PXParallel, 2, 2, 1, 31, 496, "match match", 0}, {PXParallel, 2, 2, 1, 31, 496, "none none", 0}}, // the last: closed after one row
		"px_trace_10046": {{PXParallel, 4, 4, 1, 52, 7059, "match match", 0}, {PXParallel, 2, 2, 2, 26, 7059, "match match", 0}},
	} {
		_, rd := pxFixture(t, name)
		if rd.Role != "coordinator" || rd.BlackboxLines == 0 || len(rd.Runs) != len(want) {
			t.Errorf("%s: role %q, %d blackbox lines, %d runs, want %d", name, rd.Role, rd.BlackboxLines, len(rd.Runs), len(want))
			continue
		}
		for i, w := range want {
			r := rd.Runs[i]
			var st []string
			for _, c := range r.Checks {
				st = append(st, c.State)
			}
			got := run{r.Outcome, pint(r.Requested), pint(r.DOP), r.Sets, r.Granules, r.Blocks, strings.Join(st, " "), len(r.Reductions)}
			if got != w {
				t.Errorf("%s run %d: %+v, want %+v", name, i+1, got, w)
			}
			if n := r.Sets * max(0, pint(r.DOP)); r.Outcome == PXParallel && len(r.Servers) != n {
				t.Errorf("%s run %d: %d servers, want %d", name, i+1, len(r.Servers), n)
			}
			for _, wk := range r.Work { // every server of the plan has its process name
				for _, s := range wk.Shares {
					if !strings.HasPrefix(s.Name, "P0") {
						t.Errorf("%s run %d DFO %d: server %d is called %q", name, i+1, wk.DFO, s.Slave, s.Name)
					}
				}
			}
		}
	}
}

// The downgrade, line by line: what each reduction was and where it stands; the PX Blackbox prints the last of them
// again, and that one is not counted.
func TestPXDowngrade(t *testing.T) {
	r, rd := pxFixture(t, "px_trace_downgrade")
	run := rd.Runs[0]
	const reason = "DOP downgrade due to insufficient number of processes"
	want := []PXReduction{{678, 16, 8, "not enough slaves", 354, reason}, {844, 8, 0, "not enough slaves for 2nd set", 354, reason}}
	if len(run.Reductions) != 2 || run.Reductions[0] != want[0] || run.Reductions[1] != want[1] {
		t.Errorf("reductions %+v", run.Reductions)
	}
	if run.Reason != reason || run.ReasonCode != 354 || run.MaxServers != 40 || run.TargetServers != 16 || run.PlanDOP != 16 || run.PlanDOPReason != "table property" {
		t.Errorf("reason %q %d, instance %d %d, plan %d %q", run.Reason, run.ReasonCode, run.MaxServers, run.TargetServers, run.PlanDOP, run.PlanDOPReason)
	}
	if run.SQLID != "f4b8sk0j9stwq" || run.User != "MTK" || run.Module != "mtk_px_trace_downgrade" || run.Action != "px_downgrade" || !strings.HasPrefix(run.SQL, "select /*+ parallel(b 16)") {
		t.Errorf("statement %q %q %q %q %q", run.SQLID, run.User, run.Module, run.Action, run.SQL)
	}
	if run.Queue == nil || run.Queue.Queuable {
		t.Errorf("queue %+v", run.Queue)
	}
	raw, err := os.ReadFile(filepath.Join(diagDir, "px_trace_downgrade.trc"))
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(raw), "threads reduced from 8 to 0"); n != 2 {
		t.Errorf("the fixture prints the second reduction %d times, want 2 (once in the Blackbox)", n)
	}
	// the run's own node gives the same run
	for _, top := range r.Scan.Top {
		if top.Kind != "px" {
			continue
		}
		o, err := r.Children(top.ID, 0)
		if err != nil || len(o.Children) != 1 || o.Children[0].Kind != "px-run" || o.Children[0].Reading != ReadingPX {
			t.Fatalf("children %+v %v", o, err)
		}
		one, err := r.Reading(o.Children[0].ID)
		if err != nil {
			t.Fatal(err)
		}
		if x := one.(*PXReading); len(x.Runs) != 1 || x.Runs[0].Line != run.Line || x.Runs[0].Granules != run.Granules {
			t.Errorf("the run's node: %d runs", len(x.Runs))
		}
	}
}

// A server's own file must say what the coordinator's file says about it.
func TestPXServerFile(t *testing.T) {
	_, qc := pxFixture(t, "px_trace_downgrade")
	of := func(name string) *PXShare {
		for i := range qc.Runs[0].Work {
			for j := range qc.Runs[0].Work[i].Shares {
				if s := &qc.Runs[0].Work[i].Shares[j]; s.Name == name {
					return s
				}
			}
		}
		t.Fatalf("no share of %s", name)
		return nil
	}
	for file, name := range map[string]string{"px_trace_downgrade_p010": "P010", "px_trace_downgrade_p00w": "P00W"} {
		_, rd := pxFixture(t, file)
		if rd.Role != "server" || len(rd.Runs) != 1 {
			t.Errorf("%s: role %q, %d runs", file, rd.Role, len(rd.Runs))
			continue
		}
		r, w := rd.Runs[0], of(name)
		if len(r.Work) != 1 || r.Work[0].Granules != w.Granules || r.Work[0].Blocks != w.Blocks {
			t.Errorf("%s: %+v, the coordinator says %d granules, %d blocks", file, r.Work, w.Granules, w.Blocks)
		}
		if r.QCSpid != 810649 || r.QCInst != 1 || r.PGAPeak == 0 || r.Outcome != "" || r.SQLID != qc.Runs[0].SQLID {
			t.Errorf("%s: coordinator %d, PGA %d, outcome %q, sql_id %s", file, r.QCSpid, r.PGAPeak, r.Outcome, r.SQLID)
		}
	}
}

// Two parallelizers of one statement: the first is still open when the second runs, and only the first's statement
// is printed.
func TestPXTwoTrees(t *testing.T) {
	_, rd := pxFixture(t, "px_trace_trees")
	a, b := rd.Runs[0], rd.Runs[1]
	if a.PXID != 2 || b.PXID != 1 || a.SameStatement || !b.SameStatement || a.SQLID != b.SQLID || b.SQL != "" {
		t.Errorf("runs %d %d, same %v %v, %q %q", a.PXID, b.PXID, a.SameStatement, b.SameStatement, a.SQLID, b.SQLID)
	}
	if a.Last < b.Last || a.Elapsed < b.Elapsed {
		t.Errorf("the first ends at line %d after %d ms, the second at %d after %d ms", a.Last, a.Elapsed, b.Last, b.Elapsed)
	}
}

func TestPXQueue(t *testing.T) {
	_, rd := pxFixture(t, "px_trace_queue")
	if q := rd.Runs[0].Queue; q == nil || !q.Queuable || q.Waited != 5306 {
		t.Errorf("queue %+v", q)
	}
}

// The outline of a run: its stages in file order, the Blackbox folded, nothing started by the Blackbox's lines.
func TestPXOutline(t *testing.T) {
	r, _ := pxFixture(t, "px_trace_join")
	var px Node
	for _, n := range r.Scan.Top {
		if n.Kind == "px" {
			px = n
		}
	}
	runs, err := r.Children(px.ID, 0)
	if err != nil || !px.HasChildren || len(runs.Children) != 1 {
		t.Fatalf("%+v %v", runs, err)
	}
	parts, err := r.Children(runs.Children[0].ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, n := range parts.Children {
		s := n.Kind + ": " + n.Title
		if n.Fold != "" {
			s += " (fold)"
		}
		if n.HasChildren {
			s += " +"
		}
		got = append(got, s)
	}
	want := "px-part: Statement and plan\npx-part: Objects and degree\npx-part: Getting the servers\npx-part: Sending the statement to the servers (fold)\n" +
		"px-part: Servers obtained and granules\npx-part: Execution\npx-part: Releasing the servers\npx-blackbox: PX Blackbox (fold)"
	if g := strings.Join(got, "\n"); g != want {
		t.Errorf("parts:\n%s\nwant:\n%s", g, want)
	}
}

// Every message the trace prints, on single lines (px.go).
func TestPXHeader(t *testing.T) {
	at, fn, msg, ok := pxHeader([]byte("2026-12-21 11:03:56.932*:PX_Messaging:kxfp.c@12362:kxfpgsg(): \tthreads reduced from 16 to 8 due to not enough slaves"))
	if !ok || at != "2026-12-21 11:03:56.932" || fn != "kxfpgsg()" || msg != "threads reduced from 16 to 8 due to not enough slaves" {
		t.Errorf("%q %q %q %v", at, fn, msg, ok)
	}
	if _, _, _, ok := pxHeader([]byte("*** 2026-12-21T11:11:53.420814+00:00 (PDB1(3))")); ok {
		t.Error("a marker is no header")
	}
}
