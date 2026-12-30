package analyze

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"math"
	"os"
	"reflect"
	"slices"
	"sort"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

func gapsOf(t *testing.T, m *model.Model, f Filter, top int) *Gaps {
	t.Helper()
	return gapsBinOf(t, m, f, top, -1)
}

func gapsBinOf(t *testing.T, m *model.Model, f Filter, top, bin int) *Gaps {
	t.Helper()
	g, err := GapsOn(context.Background(), m, ModelFacts(m), f, top, bin)
	if err != nil {
		t.Fatal(err)
	}
	return g
}

// gapMode is the gaps of bins [from, to] of an answer whose top holds every gap.
type gapMode struct {
	n          int
	us         int64
	min, max   int64
	median     float64
	medianRows float64
	rows       []GapRow
}

func gapModeOf(t *testing.T, g *Gaps, from, to int) gapMode {
	t.Helper()
	if len(g.Top) != g.N {
		t.Fatalf("top holds %d of %d gaps", len(g.Top), g.N)
	}
	var md gapMode
	var ela, rows []float64
	for _, r := range g.Top {
		if b := gapBin(r.Ela); b < from || b > to {
			continue
		}
		md.rows = append(md.rows, r)
		ela = append(ela, float64(r.Ela))
		rows = append(rows, float64(r.R))
	}
	for _, c := range g.Cells { // the cells and the rows agree
		if c.Bin >= from && c.Bin <= to {
			md.n += c.N
			md.us += c.Us
			if md.min == 0 || c.Min < md.min {
				md.min = c.Min
			}
			md.max = max(md.max, c.Max)
		}
	}
	if md.n != len(md.rows) {
		t.Fatalf("bins %d to %d: %d gaps in the cells, %d in top", from, to, md.n, len(md.rows))
	}
	md.median, md.medianRows = gapMedian(ela), gapMedian(rows)
	return md
}

// The acceptance numbers of docs/PLAN-VIEWS-2.md § 2, Client rhythm.
func TestGapsIOWaits(t *testing.T) {
	m := buildExp(t, fixtures+"/io_waits.trc")
	g := gapsOf(t, m, Filter{}, 0)
	if g.N != 328 || g.Us != 318664 {
		t.Fatalf("%d gaps, %d µs; want 328, 318664", g.N, g.Us)
	}
	if len(g.Events) != 1 || m.Events[g.Events[0].Event].Name != "SQL*Net message from client" || g.Events[0].N != 328 || g.Events[0].Us != 318664 {
		t.Errorf("events %+v", g.Events)
	}
	for b, n := range gapBinCounts(g) { // nothing outside the two modes
		if n > 0 && !(b >= 17 && b <= 25) && !(b >= 31 && b <= 34) {
			t.Errorf("%d gaps in bin %d", n, b)
		}
	}
	m1 := gapModeOf(t, g, 17, 25)
	if m1.n != 128 || m1.min != 59 || m1.max != 339 || m1.median != 71 || m1.medianRows != 15 || pct1(m1.us, g.Us) != 3.7 {
		t.Errorf("mode 1: %d gaps, %d to %d µs, median %v, median rows %v, %v %%", m1.n, m1.min, m1.max, m1.median, m1.medianRows, pct1(m1.us, g.Us))
	}
	m2 := gapModeOf(t, g, 31, 34)
	if m2.n != 200 || m2.min != 1457 || m2.max != 3120 || m2.median != 1516.5 || pct1(m2.us, g.Us) != 96.3 {
		t.Errorf("mode 2: %d gaps, %d to %d µs, median %v, %v %%", m2.n, m2.min, m2.max, m2.median, pct1(m2.us, g.Us))
	}
	for _, r := range m2.rows { // all after a FETCH of 500 rows of one statement
		if trace.CallKind(r.Kind) != trace.CallFetch || r.R != 500 || m.Statements[r.Stmt].SQLID != "52nzchs09dgn1" {
			t.Fatalf("line %d: after %v of %d rows of %s", r.Line, trace.CallKind(r.Kind), r.R, m.Statements[r.Stmt].SQLID)
		}
	}
	// gaps after a FETCH / an EXEC / no earlier call
	kinds := map[int]int{}
	for _, c := range g.Cells {
		kinds[c.Kind] += c.N
		if (c.Kind < 0) != (c.RowsBucket < 0) || (c.Kind < 0 && c.Stmt != model.None) {
			t.Errorf("cell %+v: no earlier call is kind -1, bucket -1, statement -1", c)
		}
	}
	if kinds[int(trace.CallFetch)] != 316 || kinds[int(trace.CallExec)] != 11 || kinds[-1] != 1 || len(kinds) != 3 {
		t.Errorf("gaps by the kind of the call before: %v, want FETCH 316, EXEC 11, none 1", kinds)
	}
	gapCheckPrev(t, m, g, 327)
	// one bin: its longest gaps, the counts those of all
	b := gapsBinOf(t, m, Filter{}, 5, 18)
	if b.N != g.N || !reflect.DeepEqual(b.Cells, g.Cells) || len(b.Top) != 5 || gapBinCounts(g)[18] < 6 {
		t.Fatalf("bin 18: %d gaps, %d rows", b.N, len(b.Top))
	}
	for i, r := range b.Top {
		if gapBin(r.Ela) != 18 || r.Kind < 0 || (i > 0 && r.Ela > b.Top[i-1].Ela) {
			t.Errorf("bin 18, row %d: %+v", i, r)
		}
	}
	if b.Top[0].Ela != 79 { // the bin's longest: 63 to 79 µs
		t.Errorf("bin 18: the longest is %d µs", b.Top[0].Ela)
	}
	if e := gapsBinOf(t, m, Filter{}, 5, 40); e.N != g.N || len(e.Top) != 0 || e.Top == nil {
		t.Errorf("an empty bin: %+v", e.Top)
	}
}

func TestGapsThinkTime(t *testing.T) {
	m := buildExp(t, fixtures+"/think_time.trc")
	g := gapsOf(t, m, Filter{}, 0)
	if g.N != 26 || g.Us != 10023212 {
		t.Fatalf("%d gaps, %d µs; want 26, 10023212", g.N, g.Us)
	}
	m1 := gapModeOf(t, g, 20, 27)
	if m1.n != 20 || m1.min != 120 || m1.max != 542 || pct2(m1.us, g.Us) != 0.05 {
		t.Errorf("mode 1: %d gaps, %d to %d µs, %v %%", m1.n, m1.min, m1.max, pct2(m1.us, g.Us))
	}
	ela := func(md gapMode) []int64 {
		var out []int64
		for _, r := range md.rows {
			out = append(out, r.Ela)
		}
		slices.Sort(out)
		return out
	}
	m2 := gapModeOf(t, g, 53, 57)
	if !slices.Equal(ela(m2), []int64{202832, 303574, 503306}) || pct1(m2.us, g.Us) != 10.1 {
		t.Errorf("mode 2: %v, %v %%", ela(m2), pct1(m2.us, g.Us))
	}
	m3 := gapModeOf(t, g, 63, 66)
	if !slices.Equal(ela(m3), []int64{2003112, 3002736, 4003074}) || pct1(m3.us, g.Us) != 89.9 {
		t.Errorf("mode 3: %v, %v %%", ela(m3), pct1(m3.us, g.Us))
	}
	if m1.n+m2.n+m3.n != g.N {
		t.Errorf("%d gaps outside the three modes", g.N-m1.n-m2.n-m3.n)
	}
	// a cut at 1 s catches 3 of the 6 pauses; one above 542 µs and up to 202,832 µs all 6
	atOrAbove := func(cut int64) (n int) {
		for _, r := range g.Top {
			if r.Ela >= cut {
				n++
			}
		}
		return n
	}
	for cut, want := range map[int64]int{1_000_000: 3, 543: 6, 100_000: 6, 202_832: 6, 202_833: 5, 542: 7} {
		if got := atOrAbove(cut); got != want {
			t.Errorf("a cut at %d µs catches %d gaps, want %d", cut, got, want)
		}
	}
	// the longest: line 308, after a FETCH of 5 rows (acceptance.md)
	if r := g.Top[0]; r.Ela != 4003074 || r.Line != 308 || trace.CallKind(r.Kind) != trace.CallFetch || r.R != 5 {
		t.Errorf("the longest gap: %+v", r)
	}
	gapCheckPrev(t, m, g, 25)
}

// gapCheckPrev: the call before a gap is a depth-0 call of the gap's context
// on an earlier line, the last such one, and never the wait's own call (the
// next call on its cursor number); a gap with no earlier call says so.
func gapCheckPrev(t *testing.T, m *model.Model, g *Gaps, withPrev int) {
	t.Helper()
	waitAt := map[int32]*model.Wait{}
	for i := range m.Waits {
		waitAt[m.Waits[i].Line] = &m.Waits[i]
	}
	callAt := map[int32]*model.Call{}
	for i := range m.Calls {
		callAt[m.Calls[i].Line] = &m.Calls[i]
	}
	n := 0
	for _, r := range g.Top {
		w := waitAt[r.Line]
		if w == nil || !w.Between || !w.Idle || w.Ela != r.Ela || w.Tim != r.Tim || w.Context != r.Ctx || w.Event != r.Event {
			t.Fatalf("gap at line %d is not the wait there: %+v", r.Line, r)
		}
		var want *model.Call
		for i := range m.Calls {
			if c := &m.Calls[i]; c.Dep == 0 && c.Context == w.Context && c.Line < w.Line {
				want = c
			}
		}
		if want == nil {
			if r.Kind != -1 || r.Stmt != model.None || r.R != 0 || r.PrevLine != 0 {
				t.Errorf("line %d has no earlier call: %+v", r.Line, r)
			}
			continue
		}
		n++
		if r.PrevLine != want.Line || r.Kind != int(want.Kind) || r.Stmt != want.Statement || r.R != want.R {
			t.Errorf("line %d: call before at line %d, want %d", r.Line, r.PrevLine, want.Line)
		}
		if c := callAt[r.PrevLine]; c == nil || c.ID == w.Call {
			t.Errorf("line %d: the call before (line %d) is the wait's own call %d", r.Line, r.PrevLine, w.Call)
		}
		if w.Call != model.None && m.Calls[w.Call].Line < w.Line {
			t.Errorf("line %d: the wait's call is on line %d, before it", r.Line, m.Calls[w.Call].Line)
		}
	}
	if n != withPrev {
		t.Errorf("%d gaps with an earlier call, want %d", n, withPrev)
	}
}

// gapMedian: the mean of the two middle values of an even number.
func gapMedian(xs []float64) float64 {
	s := slices.Clone(xs)
	slices.Sort(s)
	n := len(s)
	if n == 0 {
		return 0
	}
	if n%2 == 1 {
		return s[n/2]
	}
	return (s[n/2-1] + s[n/2]) / 2
}

func gapBinCounts(g *Gaps) map[int]int {
	out := map[int]int{}
	for _, c := range g.Cells {
		out[c.Bin] += c.N
	}
	return out
}

func pct1(a, b int64) float64 { return math.Round(1000*float64(a)/float64(b)) / 10 }
func pct2(a, b int64) float64 { return math.Round(10000*float64(a)/float64(b)) / 100 }

// gapBinTable: durations and their bins, the powers of ten and both sides of
// every bin edge: what logBin of logscale.ts must give too (the shared case).
func gapBinTable() [][2]int64 {
	out := [][2]int64{{0, 0}, {1, 0}, {2, 3}, {3, 4}, {9, 9}, {59, 17}, {71, 18}, {339, 25}, {1457, 31}, {3120, 34}, {202832, 53}, {4003074, 66}}
	p := int64(1)
	for d := 0; d <= 15; d++ { // up to 10^15 µs: a number of the UI is exact to 2^53
		out = append(out, [2]int64{p, int64(10 * d)})
		if d > 0 {
			out = append(out, [2]int64{p - 1, int64(10*d - 1)}, [2]int64{p + 1, int64(10 * d)})
		}
		p *= 10
	}
	edges := gapEdges()
	for b, e := range edges {
		// an edge between two bins that each hold a whole value (2 µs is in bin 3: bins 1 and 2 hold none)
		if b%10 != 0 && e < 1_000_000_000_000_000 && edges[b-1] < e && edges[b+1] > e {
			out = append(out, [2]int64{e - 1, int64(b - 1)}, [2]int64{e, int64(b)})
		}
	}
	return out
}

func TestGapBin(t *testing.T) {
	for _, c := range gapBinTable() {
		if got := gapBin(c[0]); int64(got) != c[1] {
			t.Errorf("gapBin(%d) = %d, want %d", c[0], got, c[1])
		}
	}
	// against the definition, where a float is safe: a value in the middle of its bin
	for b := 1; b < 150; b++ {
		us := int64(math.Pow(10, (float64(b)+0.5)/10))
		if us < gapEdges()[b] {
			continue // a bin with no whole value (2 and 3 µs take several)
		}
		if got := gapBin(us); got != b {
			t.Errorf("gapBin(%d) = %d, want %d", us, got, b)
		}
	}
	if gapBin(-5) != 0 || gapBin(math.MaxInt64) != 189 {
		t.Errorf("gapBin(-5) = %d, gapBin(max) = %d", gapBin(-5), gapBin(math.MaxInt64))
	}
	for r, want := range map[int64]int{-1: 0, 0: 0, 1: 1, 2: 2, 10: 2, 11: 3, 100: 3, 101: 4, 1000: 4, 1001: 5, 1 << 40: 5} {
		if got := gapRowsBucket(r); got != want {
			t.Errorf("gapRowsBucket(%d) = %d, want %d", r, got, want)
		}
	}
}

// gapModel is a hand-built model for the rules no fixture shows: contexts 0
// and 1 in file 0, context 2 a PX slave attached to context 0.
func gapModel(calls []model.Call, waits []model.Wait) *model.Model {
	m := &model.Model{}
	m.File.Files = []model.FileEntry{{Idx: 0}, {Idx: 1, PX: true}}
	m.Contexts = []model.Context{{ID: 0, Parent: model.None}, {ID: 1, Parent: model.None}, {ID: 2, FileIdx: 1, PX: true, Parent: 0}}
	m.Events = []model.Event{{ID: 0, Name: "SQL*Net message from client", Idle: true}, {ID: 1, Name: "PX Deq: Execution Msg", Idle: true}, {ID: 2, Name: "log file sync"}}
	for i := range calls {
		calls[i].ID = model.ID(i)
	}
	for i := range waits {
		waits[i].ID = model.ID(i)
		waits[i].Idle = m.Events[waits[i].Event].Idle
	}
	m.Calls, m.Waits = calls, waits
	return m
}

func TestGapsRules(t *testing.T) {
	call := func(ctx model.ID, line int32, kind trace.CallKind, stmt model.ID, r int64, dep uint8) model.Call {
		return model.Call{Context: ctx, Line: line, Kind: kind, Statement: stmt, R: r, Dep: dep}
	}
	gap := func(ctx model.ID, line int32, ela, tim int64) model.Wait {
		return model.Wait{Context: ctx, Line: line, Ela: ela, Tim: tim, Between: true}
	}
	m := gapModel([]model.Call{
		call(0, 10, trace.CallExec, 3, 0, 0),
		call(0, 14, trace.CallFetch, 4, 7, 1), // recursive: never the call before
		call(0, 15, trace.CallFetch, 3, 20, 0),
		call(1, 40, trace.CallClose, 5, 0, 0),
		call(2, 5, trace.CallExec, 6, 0, 0),
	}, []model.Wait{
		gap(0, 5, 100, 1100), // before the first call
		gap(0, 12, 1000, 3000),
		{Context: 0, Line: 13, Ela: 5000, Tim: 9000, Event: 2, Between: true}, // not idle: the database working
		{Context: 0, Line: 16, Ela: 800, Tim: 10000},                          // idle inside a call: the call's time
		gap(0, 17, 1000, 12000),
		gap(0, 18, 1000, 14000),
		gap(1, 30, 50, 20000),                                             // context 1 has no call yet: the call of context 0 is not its
		gap(1, 45, 0, 20100),                                              // under 1 µs: bin 0
		{Context: 2, Line: 9, Ela: 77, Tim: 500, Event: 1, Between: true}, // the PX slave waits for its coordinator
	})
	g := gapsOf(t, m, Filter{}, 3)
	want := &Gaps{N: 6, Us: 3150,
		Cells: []GapCell{
			{Bin: 0, Kind: int(trace.CallClose), RowsBucket: 0, Stmt: 5, N: 1, Us: 0, Min: 0, Max: 0},
			{Bin: 16, Kind: -1, RowsBucket: -1, Stmt: -1, N: 1, Us: 50, Min: 50, Max: 50},
			{Bin: 20, Kind: -1, RowsBucket: -1, Stmt: -1, N: 1, Us: 100, Min: 100, Max: 100},
			{Bin: 30, Kind: int(trace.CallExec), RowsBucket: 0, Stmt: 3, N: 1, Us: 1000, Min: 1000, Max: 1000},
			{Bin: 30, Kind: int(trace.CallFetch), RowsBucket: 3, Stmt: 3, N: 2, Us: 2000, Min: 1000, Max: 1000},
		},
		Stmts:  []model.ID{3, 5},
		Events: []GapEvent{{Event: 0, N: 6, Us: 3150}},
		Top: []GapRow{ // equal lengths in trace order
			{Line: 12, Ctx: 0, Tim: 3000, Ela: 1000, Kind: int(trace.CallExec), Stmt: 3, R: 0, PrevLine: 10},
			{Line: 17, Ctx: 0, Tim: 12000, Ela: 1000, Kind: int(trace.CallFetch), Stmt: 3, R: 20, PrevLine: 15},
			{Line: 18, Ctx: 0, Tim: 14000, Ela: 1000, Kind: int(trace.CallFetch), Stmt: 3, R: 20, PrevLine: 15},
		},
	}
	if !reflect.DeepEqual(g, want) {
		t.Errorf("got  %+v\nwant %+v", g, want)
	}
	// the slave alone is a session of its own: its gaps count, and their event is named
	if g := gapsOf(t, m, Filter{Contexts: []model.ID{2}}, 0); g.N != 1 || g.Events[0].Event != 1 || g.Top[0].Kind != int(trace.CallExec) || g.Top[0].PrevLine != 5 {
		t.Errorf("the PX slave alone: %+v", g)
	}
	// a window takes the gaps that overlap it; the call before is found outside it
	if g := gapsOf(t, m, Filter{StartTim: 11500, EndTim: 13500}, 0); g.N != 2 || g.Top[0].Line != 17 || g.Top[0].PrevLine != 15 || g.Top[1].Line != 18 {
		t.Errorf("window: %+v", g)
	}
	// the row selectors, the idle toggle and the event filter are not read
	s := model.ID(3)
	if g := gapsOf(t, m, Filter{Statement: &s, IncludeIdle: false, Keep: &EventKeep{}}, 0); g.N != 6 {
		t.Errorf("selectors: %d gaps, want 6", g.N)
	}
	if g := gapsOf(t, m, Filter{NoContexts: true}, 0); g.N != 0 || g.Cells == nil || g.Top == nil || g.Stmts == nil || g.Events == nil {
		t.Errorf("no context: %+v", g)
	}
}

// More statements than GapStmts: the rest share statement -1, cell by cell.
func TestGapsFoldsStatements(t *testing.T) {
	var calls []model.Call
	var waits []model.Wait
	n := GapStmts + 10
	for i := 0; i < n; i++ {
		line := int32(10 * (i + 1))
		calls = append(calls, model.Call{Context: 0, Line: line, Kind: trace.CallFetch, Statement: model.ID(i), R: 1})
		waits = append(waits, model.Wait{Context: 0, Line: line + 1, Ela: int64(1000 + i), Tim: int64(line), Between: true})
	}
	g := gapsOf(t, gapModel(calls, waits), Filter{}, 5)
	if len(g.Stmts) != GapStmts || g.Stmts[0] != model.ID(n-1) || g.Stmts[GapStmts-1] != 10 {
		t.Fatalf("stmts %v", g.Stmts)
	}
	var rest, kept GapCell
	for _, c := range g.Cells {
		if c.Stmt == model.None {
			rest.N += c.N
			rest.Us += c.Us
			if c.Kind != int(trace.CallFetch) || c.RowsBucket != 1 || c.Min != 1000 || c.Max != 1009 {
				t.Errorf("the folded cell: %+v", c)
			}
		} else {
			kept.N += c.N
			kept.Us += c.Us
		}
	}
	if rest.N != 10 || rest.Us != 10045 || kept.N != GapStmts || rest.Us+kept.Us != g.Us || g.N != n {
		t.Errorf("rest %+v kept %+v of %d gaps, %d µs", rest, kept, g.N, g.Us)
	}
	if len(g.Top) != 5 || g.Top[0].Stmt != model.ID(n-1) { // a row keeps its statement
		t.Errorf("top %+v", g.Top)
	}
}

// ---- the shared case of the TS twin (web/src/lib/data/gaps2.ts gapsOf) ----

var updateGapsCase = flag.Bool("update-gaps-case", false, "rewrite web/src/lib/data/testdata/gaps-case.json")

// gapsCasePath is shared with gaps2.test.ts: for trace sets of the findings
// documents (testdata/findings-<name>.json.gz, internal/report
// TestFindingsDocsCurrent), the answers of GapsOn for some scopes, and
// durations with their bins.
const gapsCasePath = "../../web/src/lib/data/testdata/gaps-case.json"

type gapsCase struct {
	Comment string                   `json:"_comment"`
	Bins    [][2]int64               `json:"bins"` // [µs, bin]
	Sets    map[string][]gapsCaseRun `json:"sets"`
}

type gapsCaseRun struct {
	Contexts []model.ID `json:"contexts"` // nil: all
	From     int64      `json:"from"`     // 0: open
	To       int64      `json:"to"`
	Top      int        `json:"top"`
	Bin      int        `json:"bin"` // -1: every bin
	Expect   *Gaps      `json:"expect"`
}

var gapsCaseSets = map[string][]string{
	"io_waits":   {fixtures + "/io_waits.trc"},
	"think_time": {fixtures + "/think_time.trc"},
	"parallel":   {fixtures + "/parallel.trc", fixtures + "/parallel_slave.trc"}, // an attached PX slave
	"workload":   {"../../testdata/sets/workload"},                               // 4 sessions, a 2-file chain, 8 PX slaves
}

func gapsCaseOf(t *testing.T) []byte {
	t.Helper()
	names := make([]string, 0, len(gapsCaseSets))
	for n := range gapsCaseSets {
		names = append(names, n)
	}
	sort.Strings(names)
	c := gapsCase{
		Comment: "Shared by internal/analyze/gaps_test.go (GapsOn, gapBin) and web/src/lib/data/gaps2.test.ts (gapsOf, logBin). Generated by " +
			"`go test ./internal/analyze -run TestGapsCaseCurrent -update-gaps-case`, do not edit: bins = durations in µs with their bin; sets = for " +
			"the trace sets of testdata/findings-<name>.json.gz, scopes (contexts, null = all; window from/to, 0 = open; top; bin, -1 = every bin) and the answer of /api/gaps.",
		Bins: gapBinTable(),
		Sets: map[string][]gapsCaseRun{},
	}
	for _, name := range names {
		m := buildExp(t, gapsCaseSets[name]...)
		mid := m.Span.FirstTim + (m.Span.LastTim-m.Span.FirstTim)/2
		last := model.ID(len(m.Contexts) - 1)
		runs := []gapsCaseRun{{Bin: -1}, {Top: 3, Bin: -1}, {Contexts: []model.ID{0}, Top: 20, Bin: -1}, {Contexts: []model.ID{last}, Top: 20, Bin: -1},
			{From: mid, Top: 10, Bin: -1}, {To: mid, Contexts: []model.ID{0, last}, Top: 10, Bin: -1}}
		if all := gapsOf(t, m, Filter{}, 1); all.N > 0 {
			runs = append(runs, gapsCaseRun{Top: 4, Bin: gapBin(all.Top[0].Ela)}, gapsCaseRun{Top: 4, Bin: all.Cells[0].Bin})
		}
		for i := range runs {
			r := &runs[i]
			r.Expect = gapsBinOf(t, m, Filter{Contexts: r.Contexts, StartTim: r.From, EndTim: r.To}, r.Top, r.Bin)
		}
		c.Sets[name] = runs
	}
	b, err := json.MarshalIndent(c, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	return append(b, '\n')
}

// TestGapsCaseCurrent: the shared case is what GapsOn answers today
// (go test ./internal/analyze -run TestGapsCaseCurrent -update-gaps-case).
func TestGapsCaseCurrent(t *testing.T) {
	got := gapsCaseOf(t)
	if *updateGapsCase {
		if err := os.WriteFile(gapsCasePath, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(gapsCasePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("%s is not current: go test ./internal/analyze -run TestGapsCaseCurrent -update-gaps-case", gapsCasePath)
	}
}
