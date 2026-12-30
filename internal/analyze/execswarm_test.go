package analyze

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"reflect"
	"sort"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

const lockBig = "../../testdata/sets/lock_episodes_big"

func swarmOf(t *testing.T, m *model.Model, f Filter, sid model.ID, o ExecSwarmOpts) *ExecSwarm {
	t.Helper()
	x, err := ExecSwarmOn(context.Background(), m, ModelFacts(m), f, sid, o)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

func stmtBySQLID(t *testing.T, m *model.Model, sqlID string) model.ID {
	t.Helper()
	for i := range m.Statements {
		if m.Statements[i].SQLID == sqlID {
			return model.ID(i)
		}
	}
	t.Fatalf("no statement %s", sqlID)
	return model.None
}

// swarmRole is the largest component of a row as web/src/lib/data/swarm.ts
// dominant() has it: CPU, the wait classes folded into the colour roles
// (components/colors.ts roleOfClass), what is left when positive; the first
// of equals in that order.
func swarmRole(r *ExecSwarmRow, classes []string) string {
	roles := []string{"cpu", "userio", "sysio", "commit", "concurrency", "network", "other", "idle", "unaccounted"}
	us := map[string]int64{"cpu": r.C}
	left := r.E - r.C
	for k, c := range classes {
		role := "other"
		switch c {
		case "User I/O":
			role = "userio"
		case "System I/O":
			role = "sysio"
		case "Commit":
			role = "commit"
		case "Concurrency":
			role = "concurrency"
		case "Network":
			role = "network"
		case "Idle":
			role = "idle"
		}
		us[role] += r.W[k]
		left -= r.W[k]
	}
	if left > 0 {
		us["unaccounted"] = left
	}
	best := "unaccounted"
	var top int64
	for _, role := range roles {
		if us[role] > top {
			best, top = role, us[role]
		}
	}
	return best
}

// TestExecSwarmLockBig: the acceptance numbers of docs/PLAN-VIEWS-2.md § 2
// (docs/viz-concepts/round5/acceptance.md names the rule behind each).
func TestExecSwarmLockBig(t *testing.T) {
	m, err := model.BuildFiles([]string{lockBig}, model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	all := Filter{IncludeIdle: true}
	sid := stmtBySQLID(t, m, "d9hwy62gq06du")
	x := swarmOf(t, m, all, sid, ExecSwarmOpts{})
	if x.Total != 932 || len(x.Rows) != 932 || x.Step != 1 || x.SumE != 36_514_970 {
		t.Errorf("d9hwy62gq06du: %d executions (%d rows, step %d), %d µs; want 932, 36,514,970", x.Total, len(x.Rows), x.Step, x.SumE)
	}
	if x.MinE != 28 || x.MedianE != 43 || x.P95E != 298_706 || x.MaxE != 1_163_517 {
		t.Errorf("min / median / p95 / max = %d / %d / %d / %d, want 28 / 43 / 298706 / 1163517", x.MinE, x.MedianE, x.P95E, x.MaxE)
	}
	// under 1 ms / 1 to 10 ms / 10 to 100 ms / 100 ms and over
	d := x.Decades
	if len(d) != 7 || d[0]+d[1]+d[2] != 830 || d[3] != 6 || d[4] != 16 || d[5]+d[6] != 80 {
		t.Errorf("decades %v, want 830 / 6 / 16 / 80", d)
	}
	if share := float64(x.TailE) / float64(x.SumE); x.TailN != 47 || fmt.Sprintf("%.1f", 100*share) != "79.6" {
		t.Errorf("the slowest %d hold %.2f %%, want 47 and 79.6 %%", x.TailN, 100*share)
	}
	roles := map[string]int{}
	neg := 0
	for i := range x.Rows {
		r := &x.Rows[i]
		roles[swarmRole(r, x.Classes)]++
		left := r.E - r.C
		for _, w := range r.W {
			left -= w
		}
		if left < 0 {
			neg++
		}
		if i > 0 && x.Rows[i-1].StartTim > r.StartTim {
			t.Fatalf("row %d starts before row %d", i, i-1)
		}
	}
	if want := map[string]int{"cpu": 827, "other": 100, "unaccounted": 4, "userio": 1}; !reflect.DeepEqual(roles, want) {
		t.Errorf("largest component %v, want %v", roles, want)
	}
	if neg != 123 {
		t.Errorf("%d executions with negative unaccounted, want 123", neg)
	}
	// the 100 are the row lock: the largest event of each
	lock := 0
	for i := range x.Rows {
		if r := &x.Rows[i]; swarmRole(r, x.Classes) == "other" && r.Ev != model.None && m.Events[r.Ev].Name == "enq: TX - row lock contention" {
			lock++
		}
	}
	if lock != 100 {
		t.Errorf("%d executions whose largest event is the row lock wait, want 100", lock)
	}
	// the list's executions, one for one
	n := 0
	var sum int64
	if err := EachExecution(context.Background(), m, ModelFacts(m), sid, func(e *ExecInfo) { n++; sum += e.Stats.Elapsed }); err != nil {
		t.Fatal(err)
	}
	if n != x.Total || sum != x.SumE {
		t.Errorf("the executions list has %d executions and %d µs, the swarm %d and %d", n, sum, x.Total, x.SumE)
	}

	// the set, and the flat case
	total, most := 0, 0
	for s := range m.Statements {
		k := swarmOf(t, m, all, model.ID(s), ExecSwarmOpts{}).Total
		total += k
		most = max(most, k)
	}
	if total != 5633 || most != 1859 {
		t.Errorf("the set has %d executions, most of one statement %d; want 5633, 1859", total, most)
	}
	c := swarmOf(t, m, all, stmtBySQLID(t, m, "bj3vuf8xjj7px"), ExecSwarmOpts{})
	if share := float64(c.TailE) / float64(c.SumE); c.Total != 1859 || c.MinE != 1360 || c.MaxE != 15_437 || fmt.Sprintf("%.1f", 100*share) != "11.8" {
		t.Errorf("bj3vuf8xjj7px: %d executions, %d to %d µs, tail %.2f %%; want 1859, 1360 to 15437, 11.8 %%", c.Total, c.MinE, c.MaxE, 100*share)
	}
	for i := range c.Rows {
		if role := swarmRole(&c.Rows[i], c.Classes); role != "commit" {
			t.Fatalf("bj3vuf8xjj7px row %d: largest component %s, want commit", i, role)
		}
	}
}

// ---- hand-built cases --------------------------------------------------------

type swarmCall struct {
	stmt, cursor model.ID
	kind         trace.CallKind
	e, c, tim    int64
	parent       model.ID
	execNo       int32
	waitEla      int64
	ctx          model.ID
}

// swarmModel: statements 0..2, events 0 "db file sequential read" (User I/O),
// 1 "enq: TX - row lock contention" (Application), 2 "PL/SQL lock timer"
// (Idle); contexts 0, 1 and 2 (a PX slave attached to 0).
func swarmModel(calls []swarmCall, waits []model.Wait) *model.Model {
	m := &model.Model{
		Statements: make([]model.Statement, 3),
		Events: []model.Event{{Name: "db file sequential read", Class: "User I/O"}, {Name: "enq: TX - row lock contention", Class: "Application"},
			{Name: "PL/SQL lock timer", Class: "Idle", Idle: true}},
		Contexts: []model.Context{{Parent: model.None}, {ID: 1, Parent: model.None}, {ID: 2, PX: true, Parent: 0}},
	}
	for i, c := range calls {
		m.Calls = append(m.Calls, model.Call{ID: model.ID(i), Statement: c.stmt, Cursor: c.cursor, Kind: c.kind, E: c.e, C: c.c, Tim: c.tim, Parent: c.parent,
			ExecNo: c.execNo, WaitEla: c.waitEla, Context: c.ctx, Line: int32(i + 1), R: 1})
	}
	for i := range waits {
		waits[i].ID = model.ID(i)
		m.Waits = append(m.Waits, waits[i])
	}
	return m
}

// TestExecSwarmRollUp: the waits of a recursive call count for its caller's
// execution, at any depth; a statement nested in itself counts them in both
// executions; waits between calls and waits of a PARSE do not count; an
// in-call wait of the Idle class does; what is left can be negative.
func TestExecSwarmRollUp(t *testing.T) {
	none := model.None
	m := swarmModel([]swarmCall{
		{stmt: 1, cursor: 5, kind: trace.CallExec, e: 40, c: 5, tim: 140, parent: 2, execNo: 1, waitEla: 30},     // 0: grandchild, waits 30 on the lock
		{stmt: 2, cursor: 6, kind: trace.CallParse, e: 9, c: 1, tim: 150, parent: 2, waitEla: 8},                 // 1: a child PARSE with a read
		{stmt: 2, cursor: 6, kind: trace.CallExec, e: 60, c: 10, tim: 160, parent: 4, execNo: 1, waitEla: 0},     // 2: child of the EXEC below
		{stmt: 0, cursor: 1, kind: trace.CallParse, e: 20, c: 20, tim: 90, parent: none, waitEla: 7},             // 3: the statement's own PARSE: not part
		{stmt: 0, cursor: 1, kind: trace.CallExec, e: 100, c: 30, tim: 200, parent: none, execNo: 1},             // 4
		{stmt: 0, cursor: 1, kind: trace.CallFetch, e: 50, c: 70, tim: 260, parent: none, execNo: 1, waitEla: 4}, // 5: more CPU than elapsed
		{stmt: 0, cursor: 2, kind: trace.CallExec, e: 10, c: 2, tim: 300, parent: 7, execNo: 1, waitEla: 6},      // 6: the statement inside itself
		{stmt: 0, cursor: 3, kind: trace.CallExec, e: 30, c: 3, tim: 320, parent: none, execNo: 1},               // 7
		{stmt: 0, cursor: 4, kind: trace.CallExec, e: 500, c: 1, tim: 900, parent: none, execNo: 1, ctx: 2},      // 8: a PX slave's: left out
	}, []model.Wait{
		{Call: 0, Event: 1, Ela: 30},
		{Call: 1, Event: 0, Ela: 8},
		{Call: 3, Event: 0, Ela: 7},
		{Call: 5, Event: 2, Ela: 4, Idle: true},
		{Call: 5, Event: 0, Ela: 1000, Between: true},
		{Call: 6, Event: 0, Ela: 6},
		{Call: none, Event: 0, Ela: 99},
	})
	x := swarmOf(t, m, Filter{}, 0, ExecSwarmOpts{})
	if !reflect.DeepEqual(x.Classes, []string{"Application", "Idle", "User I/O"}) {
		t.Fatalf("classes %v", x.Classes)
	}
	type got struct {
		e, c int64
		w    []int64
		ev   model.ID
	}
	var rows []got
	for _, r := range x.Rows {
		rows = append(rows, got{r.E, r.C, r.W, r.Ev})
	}
	want := []got{
		{150, 100, []int64{30, 4, 8}, 1}, // EXEC + FETCH; the grandchild's lock wait, the child PARSE's read, its own idle-class wait: 150 - 100 - 42 = 8
		{10, 2, []int64{0, 0, 6}, 0},     // the inner execution
		{30, 3, []int64{0, 0, 6}, 0},     // the outer one, with the inner's wait
	}
	if !reflect.DeepEqual(rows, want) {
		t.Errorf("rows %+v\nwant %+v", rows, want)
	}
	if x.Total != 3 || x.SumE != 190 || x.MinE != 10 || x.MaxE != 150 || x.MedianE != 30 || x.TailN != 1 || x.TailE != 150 {
		t.Errorf("%+v", x)
	}
	// more CPU and waits than elapsed: the rest is negative, and kept
	y := swarmOf(t, swarmModel([]swarmCall{{stmt: 0, cursor: 1, kind: trace.CallExec, e: 10, c: 9, tim: 100, parent: none, execNo: 1, waitEla: 5}},
		[]model.Wait{{Call: 0, Event: 0, Ela: 5}}), Filter{}, 0, ExecSwarmOpts{})
	if r := y.Rows[0]; r.E-r.C-r.W[0] != -4 {
		t.Errorf("unaccounted %d, want -4", r.E-r.C-r.W[0])
	}
}

// TestExecSwarmScope: an execution is in when its EXEC is (window, contexts);
// its components follow its calls, also out of the scope.
func TestExecSwarmScope(t *testing.T) {
	none := model.None
	m := swarmModel([]swarmCall{
		{stmt: 1, cursor: 5, kind: trace.CallExec, e: 5, c: 1, tim: 55, parent: 1, execNo: 1, waitEla: 4, ctx: 1}, // a child in another context
		{stmt: 0, cursor: 1, kind: trace.CallExec, e: 50, c: 10, tim: 100, parent: none, execNo: 1},
		{stmt: 0, cursor: 1, kind: trace.CallFetch, e: 20, c: 5, tim: 400, parent: none, execNo: 1}, // after the window
		{stmt: 0, cursor: 1, kind: trace.CallExec, e: 30, c: 10, tim: 500, parent: none, execNo: 2},
		{stmt: 0, cursor: 2, kind: trace.CallExec, e: 7, c: 7, tim: 90, parent: none, execNo: 1, ctx: 1},
	}, []model.Wait{{Call: 0, Event: 0, Ela: 4, Context: 1}})
	x := swarmOf(t, m, Filter{StartTim: 60, EndTim: 200, Contexts: []model.ID{0}}, 0, ExecSwarmOpts{})
	if x.Total != 1 || x.Rows[0].E != 50 || !reflect.DeepEqual(x.Rows[0].W, []int64{4}) {
		t.Errorf("window and context 0: %+v", x)
	}
	if x := swarmOf(t, m, Filter{NoContexts: true}, 0, ExecSwarmOpts{}); x.Total != 0 || x.Rows == nil || len(x.Rows) != 0 || x.Step != 1 {
		t.Errorf("no context: %+v", x)
	}
	if x := swarmOf(t, m, Filter{}, 0, ExecSwarmOpts{}); x.Total != 3 || x.Rows[0].E != 70 || x.Rows[1].E != 7 {
		t.Errorf("all: %+v", x)
	}
}

// TestExecSwarmSampled: above the limit every k-th execution by start is
// kept and the slowest all are; the numbers stay those of all.
func TestExecSwarmSampled(t *testing.T) {
	var calls []swarmCall
	for i := 0; i < 1000; i++ {
		e := int64(100 + i%7)
		if i%100 == 37 {
			e = int64(50_000 + i) // ten slow ones, off the stride
		}
		calls = append(calls, swarmCall{stmt: 0, cursor: 1, kind: trace.CallExec, e: e, c: 1, tim: int64(1_000_000 + 100_000*i), parent: model.None, execNo: int32(i + 1)})
	}
	m := swarmModel(calls, nil)
	full := swarmOf(t, m, Filter{}, 0, ExecSwarmOpts{})
	x := swarmOf(t, m, Filter{}, 0, ExecSwarmOpts{Limit: 100, Slowest: 10})
	if full.Step != 1 || len(full.Rows) != 1000 || x.Step != 10 || len(x.Rows) != 110 {
		t.Fatalf("steps %d and %d, rows %d and %d", full.Step, x.Step, len(full.Rows), len(x.Rows))
	}
	slow := 0
	for i, r := range x.Rows {
		if r.E >= 50_000 {
			slow++
		} else if (r.ExecNo-1)%10 != 0 {
			t.Errorf("row %d is execution %d: not on the stride", i, r.ExecNo)
		}
		if i > 0 && x.Rows[i-1].StartTim >= r.StartTim {
			t.Errorf("row %d out of order", i)
		}
	}
	if slow != 10 {
		t.Errorf("%d of the 10 slowest kept", slow)
	}
	x.Rows, full.Rows, x.Step = nil, nil, 1
	if !reflect.DeepEqual(x, full) {
		t.Errorf("the numbers of the sample %+v\n are not those of all %+v", x, full)
	}
}

// ---- the shared case of the TS twin (web/src/lib/data/swarm.ts swarmOf) --------

var updateSwarmCase = flag.Bool("update-swarm-case", false, "rewrite web/src/lib/data/testdata/swarm-case.json")

// swarmCasePath is shared with web/src/lib/data/swarm.test.ts: for some trace
// sets of the findings documents (testdata/findings-<name>.json.gz,
// internal/report TestFindingsDocsCurrent), the answers of ExecSwarmOn for
// some statements, scopes and limits.
const swarmCasePath = "../../web/src/lib/data/testdata/swarm-case.json"

type swarmCaseRun struct {
	SQLID    string     `json:"sqlId"`
	Stmt     model.ID   `json:"stmt"`
	Contexts []model.ID `json:"contexts"` // nil: all
	From     int64      `json:"from"`
	To       int64      `json:"to"`
	Limit    int        `json:"limit"`   // 0: the default
	Slowest  int        `json:"slowest"` // 0: the default
	Expect   *ExecSwarm `json:"expect"`
}

var swarmCaseSets = map[string][]string{
	"lock_episodes_big": {lockBig},
	"parallel":          {fixtures + "/parallel.trc", fixtures + "/parallel_slave.trc"},
	"plsql_recursive":   {fixtures + "/plsql_recursive.trc"},
	"workload":          {"../../testdata/sets/workload"},
}

// swarmCaseRuns: per set the statements that show a rule. lock_episodes_big:
// the acceptance statement in one worker's file, sampled over the set, and
// sampled in the second half of the set; the flat COMMIT sampled; a worker's
// PL/SQL block, whose row lock waits are its children's. workload: an INSERT
// whose trigger's INSERT waits (rolled up), that INSERT, a statement run at
// depth 1 and 3, a PX coordinator's query. plsql_recursive: a block with no
// wait of its own, a statement under 10 µs. parallel: the coordinator's
// queries, the slaves left out.
func swarmCaseRuns(t *testing.T, name string, m *model.Model) []swarmCaseRun {
	mid := m.Span.FirstTim + (m.Span.LastTim-m.Span.FirstTim)/2
	var file3 []model.ID
	for i := range m.Contexts {
		if m.Contexts[i].FileIdx == 3 {
			file3 = append(file3, model.ID(i))
		}
	}
	var runs []swarmCaseRun
	switch name {
	case "lock_episodes_big":
		runs = []swarmCaseRun{
			{SQLID: "d9hwy62gq06du", Contexts: file3},
			{SQLID: "d9hwy62gq06du", Limit: 40, Slowest: 10},
			{SQLID: "d9hwy62gq06du", From: mid, To: m.Span.LastTim, Limit: 30, Slowest: 5},
			{SQLID: "bj3vuf8xjj7px", Limit: 25, Slowest: 5},
			{SQLID: "0tu56gkt9fyx7"},
		}
	case "workload":
		runs = []swarmCaseRun{{SQLID: "a4r2fwpb5gmr0"}, {SQLID: "7jf4xk7vfxp28"}, {SQLID: "5zdrtngrc21tb"}, {SQLID: "0cw5dgqkca74k"}, {SQLID: "5zdrtngrc21tb", Contexts: []model.ID{}}}
	case "plsql_recursive":
		runs = []swarmCaseRun{{SQLID: "3p0fd7y7g42p3"}, {SQLID: "a0drw7fymnvqt"}, {SQLID: "7jf4xk7vfxp28"}, {SQLID: "f1ydk33nhm4gb", Limit: 20, Slowest: 3}}
	case "parallel":
		runs = []swarmCaseRun{{SQLID: "gqdutdn7y1jcs"}, {SQLID: "0cw5dgqkca74k"}}
	}
	for i := range runs {
		r := &runs[i]
		r.Stmt = stmtBySQLID(t, m, r.SQLID)
		f := Filter{Contexts: r.Contexts, NoContexts: r.Contexts != nil && len(r.Contexts) == 0, StartTim: r.From, EndTim: r.To, IncludeIdle: true}
		r.Expect = swarmOf(t, m, f, r.Stmt, ExecSwarmOpts{Limit: r.Limit, Slowest: r.Slowest})
	}
	return runs
}

// swarmCase writes the runs with one row per line.
func swarmCase(t *testing.T) []byte {
	t.Helper()
	js := func(v any) string {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	names := make([]string, 0, len(swarmCaseSets))
	for n := range swarmCaseSets {
		names = append(names, n)
	}
	sort.Strings(names)
	var b bytes.Buffer
	b.WriteString("{\n")
	for ni, name := range names {
		m, err := model.BuildFiles(swarmCaseSets[name], model.Options{})
		if err != nil {
			t.Fatal(err)
		}
		runs := swarmCaseRuns(t, name, m)
		fmt.Fprintf(&b, " %q: [\n", name)
		for ri, r := range runs {
			x := *r.Expect
			rows := x.Rows
			x.Rows = []ExecSwarmRow{}
			head := js(x)
			at := bytes.Index([]byte(head), []byte(`"rows":[]`))
			fmt.Fprintf(&b, "  {\"sqlId\": %q, \"stmt\": %d, \"contexts\": %s, \"from\": %d, \"to\": %d, \"limit\": %d, \"slowest\": %d, \"expect\": %s\"rows\":[\n",
				r.SQLID, r.Stmt, js(r.Contexts), r.From, r.To, r.Limit, r.Slowest, head[:at])
			for i := range rows {
				sep := ","
				if i == len(rows)-1 {
					sep = ""
				}
				fmt.Fprintf(&b, "   %s%s\n", js(rows[i]), sep)
			}
			sep := ","
			if ri == len(runs)-1 {
				sep = ""
			}
			fmt.Fprintf(&b, "  ]%s}%s\n", head[at+len(`"rows":[]`):], sep)
		}
		sep := ","
		if ni == len(names)-1 {
			sep = ""
		}
		fmt.Fprintf(&b, " ]%s\n", sep)
	}
	b.WriteString("}\n")
	return b.Bytes()
}

// TestExecSwarmCaseCurrent: the shared case is what ExecSwarmOn answers today
// (go test ./internal/analyze -run TestExecSwarmCaseCurrent -update-swarm-case),
// and it holds what it is there for.
func TestExecSwarmCaseCurrent(t *testing.T) {
	got := swarmCase(t)
	if *updateSwarmCase {
		if err := os.WriteFile(swarmCasePath, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(swarmCasePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("%s is not current: go test ./internal/analyze -run TestExecSwarmCaseCurrent -update-swarm-case", swarmCasePath)
	}
	var c map[string][]swarmCaseRun
	if err := json.Unmarshal(want, &c); err != nil {
		t.Fatal(err)
	}
	lock := c["lock_episodes_big"]
	if x := lock[1].Expect; x.Total != 932 || x.Step != 24 || len(x.Rows) < 40 || len(x.Rows) > 49 || x.MaxE != 1_163_517 {
		t.Errorf("the sampled run: %d executions, step %d, %d rows", x.Total, x.Step, len(x.Rows))
	}
	if x := lock[0].Expect; x.Total == 0 || x.Total >= 932 || x.Step != 1 {
		t.Errorf("one file's run: %d executions, step %d", x.Total, x.Step)
	}
	// a block's waits are its children's: more wait time in its components than its own calls have
	block := lock[4].Expect.Rows[0]
	var w int64
	for _, v := range block.W {
		w += v
	}
	if w < block.E/2 || len(lock[4].Expect.Classes) < 3 {
		t.Errorf("the block's components: %d µs of waits in %d µs, classes %v", w, block.E, lock[4].Expect.Classes)
	}
	if x := c["workload"][4].Expect; x.Total != 0 || len(x.Rows) != 0 || len(x.Decades) != 0 {
		t.Errorf("no context: %+v", x)
	}
	if x := c["plsql_recursive"][3].Expect; x.Decades[0] == 0 || x.Step < 2 {
		t.Errorf("the statement under 10 µs: decades %v, step %d", x.Decades, x.Step)
	}
}
