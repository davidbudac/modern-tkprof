package slice

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"github.com/davidbudac/modern-tkprof/internal/model"
)

const lockBig = "../../testdata/sets/lock_episodes_big"

// TestExecSwarm: /api/exec/swarm over the lock set gives the acceptance
// numbers of docs/PLAN-VIEWS-2.md § 2 from the model and from the spill
// alike, in every scope and at a limit; its parameters are checked.
func TestExecSwarm(t *testing.T) {
	t.Parallel()
	full, err := model.BuildFiles([]string{lockBig}, model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	agg, sp := buildSpilled(t, []string{lockBig}, t.TempDir())
	defer sp.Close()
	src, err := sp.Source()
	if err != nil {
		t.Fatal(err)
	}
	hm, hd := New(full).Handler(), NewServer(agg, src).Handler()
	sid := model.None
	for i := range full.Statements {
		if full.Statements[i].SQLID == "d9hwy62gq06du" {
			sid = model.ID(i)
		}
	}
	if sid == model.None {
		t.Fatal("no statement d9hwy62gq06du")
	}
	var x analyze.ExecSwarm
	if code := get(t, hd, fmt.Sprintf("/api/exec/swarm?stmt=%d", sid), &x); code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	if x.Total != 932 || len(x.Rows) != 932 || x.Step != 1 || x.SumE != 36_514_970 || x.MinE != 28 || x.MedianE != 43 || x.P95E != 298_706 || x.MaxE != 1_163_517 || x.TailN != 47 {
		t.Errorf("the spill's swarm: %d executions, %d rows, step %d, sum %d, min %d, median %d, p95 %d, max %d, tail %d", x.Total, len(x.Rows), x.Step, x.SumE, x.MinE, x.MedianE, x.P95E, x.MaxE, x.TailN)
	}
	mid := full.Span.FirstTim + (full.Span.LastTim-full.Span.FirstTim)/2
	for _, q := range []string{
		fmt.Sprintf("/api/exec/swarm?stmt=%d", sid),
		fmt.Sprintf("/api/exec/swarm?stmt=%d&limit=50", sid),
		fmt.Sprintf("/api/exec/swarm?stmt=%d&contexts=6,7", sid),
		fmt.Sprintf("/api/exec/swarm?stmt=%d&from=%d&to=%d&limit=100", sid, mid, full.Span.LastTim),
		fmt.Sprintf("/api/exec/swarm?stmt=%d&contexts=-", sid),
	} {
		cm, bm := fetch(hm, q)
		cd, bd := fetch(hd, q)
		if cm != http.StatusOK || cd != http.StatusOK {
			t.Errorf("%s: status %d (model), %d (spill)", q, cm, cd)
			continue
		}
		if a, b := canon(t, bm), canon(t, bd); a != b {
			t.Errorf("%s differs\n model %.400s\n spill %.400s", q, a, b)
		}
	}
	// a limit keeps every k-th and the slowest: the numbers stay those of all
	var s analyze.ExecSwarm
	get(t, hd, fmt.Sprintf("/api/exec/swarm?stmt=%d&limit=50", sid), &s)
	if s.Step != 19 || len(s.Rows) != 932 || s.Total != 932 || s.MedianE != 43 { // the slowest 1,000 are all of them
		t.Errorf("limit 50: step %d, %d rows of %d, median %d", s.Step, len(s.Rows), s.Total, s.MedianE)
	}
	// events and idle change nothing
	base := fmt.Sprintf("/api/exec/swarm?stmt=%d", sid)
	_, want := fetch(hm, base)
	for _, extra := range []string{"&idle=0", "&events=0"} {
		if _, got := fetch(hm, base+extra); string(got) != string(want) {
			t.Errorf("%s changes the answer", extra)
		}
	}
	for _, q := range []string{"/api/exec/swarm", "/api/exec/swarm?stmt=99999", "/api/exec/swarm?stmt=0&limit=0", "/api/exec/swarm?stmt=0&limit=100001", "/api/exec/swarm?stmt=0&from=5&to=1"} {
		if code, _ := fetch(hm, q); code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", q, code)
		}
	}
}
