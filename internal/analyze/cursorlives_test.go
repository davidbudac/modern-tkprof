package analyze

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"os"
	"reflect"
	"sort"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

func cursorLives(t *testing.T, m *model.Model, f Filter, limit int) *CursorLives {
	t.Helper()
	x, err := CursorLivesOn(context.Background(), m, ModelFacts(m), f, limit)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

// ledgerSum adds up the statements' counts.
func ledgerSum(x *CursorLives) (s CursorStmtStat) {
	for _, st := range x.Stmts {
		s.Lives += st.Lives
		s.NoParse += st.NoParse
		s.Soft += st.Soft
		s.Hard += st.Hard
		s.ExecMiss += st.ExecMiss
		s.Open += st.Open
		for i := range s.Close {
			s.Close[i] += st.Close[i]
		}
	}
	return s
}

// TestCursorLivesFixtures: the acceptance numbers of docs/PLAN-VIEWS-2.md § 2
// (docs/viz-concepts/round5/acceptance.md § 5): per fixture the calls of the
// trace, the lives, those with a PARSE and with a hard one, the EXEC calls
// that missed, the closes by type, the lives never closed and the statements
// with the most lives.
func TestCursorLivesFixtures(t *testing.T) {
	for _, c := range []struct {
		name               string
		files              []string
		calls, lives       int
		parse, hard, miss  int
		closes             [4]int
		open               int
		most               []string
		mostLives, noParse int
	}{
		{"cursor_cache", []string{fixtures + "/cursor_cache.trc"}, 219, 46, 45, 3, 3, [4]int{8, 3, 0, 34}, 1, []string{"b1v4pxf9jszu1", "cj8rvwsf0srvp"}, 20, 1},
		{"plan_change", []string{fixtures + "/plan_change.trc"}, 95, 26, 25, 12, 10, [4]int{16, 5, 0, 4}, 1, []string{"70qh8zxg4kk69"}, 10, 1},
		{"pinx_worker_w01", []string{fixtures + "/pinx_worker_w01.trc"}, 13156, 4768, 32, 5, 5, [4]int{0, 0, 0, 4768}, 0, []string{"8ggw94h7mvxd7"}, 1195, 4736},
		{"workload", []string{"../../testdata/sets/workload"}, 0, 343, 130, 75, 32, [4]int{50, 36, 0, 253}, 4, []string{"5zdrtngrc21tb"}, 55, 213},
	} {
		t.Run(c.name, func(t *testing.T) {
			m := buildExp(t, c.files...)
			x := cursorLives(t, m, Filter{}, MaxCursorLives)
			s := ledgerSum(x)
			if c.calls > 0 && len(m.Calls) != c.calls {
				t.Errorf("%d calls, want %d", len(m.Calls), c.calls)
			}
			if x.Total != c.lives || s.Lives != c.lives || len(x.Rows) != c.lives || x.Partial {
				t.Errorf("%d lives (%d by statement, %d rows, partial %v), want %d", x.Total, s.Lives, len(x.Rows), x.Partial, c.lives)
			}
			if s.Soft+s.Hard != c.parse || s.Hard != c.hard || s.NoParse != c.noParse || s.ExecMiss != c.miss {
				t.Errorf("with a PARSE %d, hard %d, none %d, EXEC misses %d; want %d, %d, %d, %d", s.Soft+s.Hard, s.Hard, s.NoParse, s.ExecMiss, c.parse, c.hard, c.noParse, c.miss)
			}
			if s.Close != c.closes || s.Open != c.open {
				t.Errorf("closes %v, never closed %d; want %v, %d", s.Close, s.Open, c.closes, c.open)
			}
			if x.MaxExecs != 1 {
				t.Errorf("a life with %d EXEC calls, want 1 at most in every fixture", x.MaxExecs)
			}
			var most []string
			top := 0
			for _, st := range x.Stmts {
				top = max(top, st.Lives)
			}
			for _, st := range x.Stmts {
				if st.Lives == top {
					most = append(most, m.Statements[st.Stmt].SQLID)
				}
			}
			sort.Strings(most)
			if top != c.mostLives || !reflect.DeepEqual(most, c.most) {
				t.Errorf("most lives: %v with %d, want %v with %d", most, top, c.most, c.mostLives)
			}
			// the rows: by start, one per life, and they add up to the statements' counts
			var calls int
			by := map[model.ID]*CursorStmtStat{}
			for i, l := range x.Rows {
				if i > 0 && lifeLess(&x.Rows[i], &x.Rows[i-1]) {
					t.Fatalf("row %d starts before row %d", i, i-1)
				}
				if l.End < l.Start || l.Number == 0 {
					t.Errorf("life at line %d: [%d, %d] on #%d", l.Line, l.Start, l.End, l.Number)
				}
				st := by[l.Stmt]
				if st == nil {
					st = &CursorStmtStat{Stmt: l.Stmt}
					by[l.Stmt] = st
				}
				st.Lives++
				st.ParseUs += l.ParseUs
				st.Us += l.Us
				st.ExecMiss += l.ExecMiss
				switch {
				case l.Parse == 0:
					st.NoParse++
				case l.Parse == 1:
					st.Soft++
				default:
					st.Hard++
				}
				if l.Close < 0 {
					st.Open++
				} else {
					st.Close[l.Close]++
				}
				calls += l.Execs + l.Fetches
			}
			for _, st := range x.Stmts {
				if got := by[st.Stmt]; got == nil || *got != st {
					t.Errorf("statement %d: the rows give %+v, stmts %+v", st.Stmt, got, st)
				}
			}
			if calls > x.Calls {
				t.Errorf("%d EXEC and FETCH calls in the rows, %d calls in all", calls, x.Calls)
			}
		})
	}
}

// TestCursorLivesCacheTakesOver: in cursor_cache.trc the two statements run
// 20 times each close 0, 0, 1 and then 3: two hard closes, the third puts the
// cursor into the session cursor cache, every later one finds it there. Each
// life has a PARSE (the first one hard), one EXEC and its CLOSE.
func TestCursorLivesCacheTakesOver(t *testing.T) {
	m := buildExp(t, fixtures+"/cursor_cache.trc")
	x := cursorLives(t, m, Filter{}, 0)
	for _, id := range []string{"b1v4pxf9jszu1", "cj8rvwsf0srvp"} {
		var closes, parses []int
		for _, l := range x.Rows {
			if m.Statements[l.Stmt].SQLID != id {
				continue
			}
			closes = append(closes, l.Close)
			parses = append(parses, l.Parse)
			if l.Execs != 1 {
				t.Errorf("%s line %d: %d EXEC calls", id, l.Line, l.Execs)
			}
		}
		wantClose := []int{0, 0, 1}
		wantParse := []int{2, 1, 1}
		for len(wantClose) < 20 {
			wantClose = append(wantClose, 3)
			wantParse = append(wantParse, 1)
		}
		if !reflect.DeepEqual(closes, wantClose) || !reflect.DeepEqual(parses, wantParse) {
			t.Errorf("%s: closes %v parses %v, want %v and %v", id, closes, parses, wantClose, wantParse)
		}
	}
	// the cursor open when tracing ended: the ALTER SESSION that switched it off
	var open []string
	for _, l := range x.Rows {
		if l.Close < 0 {
			open = append(open, m.Statements[l.Stmt].SQLID)
		}
	}
	if !reflect.DeepEqual(open, []string{"06nvwn223659v"}) {
		t.Errorf("never closed: %v", open)
	}
}

// ledgerModel is a hand-made model: two files (two sessions), the first with
// two contexts (the module changed), cursors by [number, statement, context].
func ledgerModel(cursors [][3]int, calls []model.Call) *model.Model {
	m := &model.Model{}
	m.File.Files = []model.FileEntry{{Idx: 0, Chain: 0}, {Idx: 1, Chain: 1}}
	m.Contexts = []model.Context{{ID: 0, FileIdx: 0, Process: "1"}, {ID: 1, FileIdx: 0, Process: "1"}, {ID: 2, FileIdx: 1, Process: "2"}}
	m.Statements = make([]model.Statement, 4)
	for i, c := range cursors {
		m.Cursors = append(m.Cursors, model.Cursor{ID: model.ID(i), Number: uint64(c[0]), Statement: model.ID(c[1]), Context: model.ID(c[2])})
	}
	for i := range calls {
		c := &calls[i]
		c.ID = model.ID(i)
		c.Line = int32(i + 1)
		c.Statement = m.Cursors[c.Cursor].Statement
	}
	m.Calls = calls
	return m
}

func lcall(kind trace.CallKind, cursor, ctx int, tim, e int64) model.Call {
	return model.Call{Kind: kind, Cursor: model.ID(cursor), Context: model.ID(ctx), Tim: tim, E: e}
}

// TestCursorLivesRule: the cuts. A CLOSE ends a life; a PARSE starts one
// though the last was not closed; so does another statement on the number; a
// change of context within the session does not; the same number in another
// session is another cursor; XCTEND and cursor number 0 are in no life.
func TestCursorLivesRule(t *testing.T) {
	const P, E, F, C = trace.CallParse, trace.CallExec, trace.CallFetch, trace.CallClose
	hard := func(c model.Call) model.Call { c.Mis = 1; return c }
	typ := func(c model.Call, t uint8) model.Call { c.Type = t; return c }
	rows := func(c model.Call, r int64) model.Call { c.R = r; return c }
	m := ledgerModel([][3]int{
		{7, 0, 0}, // 0: #7, statement 0
		{7, 1, 0}, // 1: #7 again, statement 1 (a new PARSING IN CURSOR section)
		{9, 2, 0}, // 2: #9, statement 2
		{7, 3, 2}, // 3: #7 of the other session
		{0, 3, 0}, // 4: the pseudo cursor of XCTEND and LOB calls
	}, []model.Call{
		hard(lcall(P, 0, 0, 110, 10)),   // 1  life A: hard parse ...
		hard(lcall(E, 0, 0, 130, 5)),    // 2  ... with the miss repeated on the EXEC
		rows(lcall(F, 0, 0, 150, 5), 3), // 3
		typ(lcall(C, 0, 0, 160, 1), 1),  // 4  ... put into the cache
		lcall(E, 0, 0, 210, 10),         // 5  life B: no PARSE call ...
		lcall(E, 0, 1, 230, 10),         // 6  ... a second EXEC, in the session's next context
		typ(lcall(C, 0, 1, 240, 1), 3),  // 7
		lcall(P, 0, 1, 310, 10),         // 8  life C: soft parse, never closed ...
		lcall(E, 0, 1, 320, 5),          // 9
		lcall(P, 0, 1, 410, 10),         // 10 life D: ... because it was parsed again
		lcall(E, 1, 1, 510, 10),         // 11 life E: another statement on the number, D never closed
		{Kind: trace.CallXctend, Cursor: 4, Context: 1, Tim: 515, Synthetic: true}, // 12
		{Kind: trace.CallLobRead, Cursor: 4, Context: 1, Tim: 516, E: 1},           // 13
		lcall(P, 3, 2, 120, 20),        // 14 life F: #7 of session 2
		typ(lcall(C, 3, 2, 600, 1), 0), // 15
		lcall(E, 2, 0, 700, 50),        // 16 life G: #9, open at the end
	})
	x := cursorLives(t, m, Filter{}, 0)
	want := []CursorLife{
		{Stmt: 0, Ctx: 0, Number: 7, Line: 1, Start: 100, End: 160, Parse: 2, ExecMiss: 1, Execs: 1, Fetches: 1, R: 3, ParseUs: 10, Us: 11, Close: 1},
		{Stmt: 3, Ctx: 2, Number: 7, Line: 14, Start: 100, End: 600, Parse: 1, ParseUs: 20, Us: 1, Close: 0},
		{Stmt: 0, Ctx: 0, Number: 7, Line: 5, Start: 200, End: 240, Execs: 2, Us: 21, Close: 3},
		{Stmt: 0, Ctx: 1, Number: 7, Line: 8, Start: 300, End: 320, Parse: 1, Execs: 1, ParseUs: 10, Us: 5, Close: -1},
		{Stmt: 0, Ctx: 1, Number: 7, Line: 10, Start: 400, End: 410, Parse: 1, ParseUs: 10, Close: -1},
		{Stmt: 1, Ctx: 1, Number: 7, Line: 11, Start: 500, End: 510, Execs: 1, Us: 10, Close: -1},
		{Stmt: 2, Ctx: 0, Number: 9, Line: 16, Start: 650, End: 700, Execs: 1, Us: 50, Close: -1},
	}
	if !reflect.DeepEqual(x.Rows, want) {
		t.Errorf("rows\n got %+v\nwant %+v", x.Rows, want)
	}
	if x.Total != 7 || x.Calls != 14 || x.MaxExecs != 2 || x.Partial {
		t.Errorf("total %d calls %d maxExecs %d partial %v", x.Total, x.Calls, x.MaxExecs, x.Partial)
	}
	wantStmts := []CursorStmtStat{
		{Stmt: 0, Lives: 4, NoParse: 1, Soft: 2, Hard: 1, ExecMiss: 1, Close: [4]int{0, 1, 0, 1}, Open: 2, ParseUs: 30, Us: 37},
		{Stmt: 1, Lives: 1, NoParse: 1, Open: 1, Us: 10},
		{Stmt: 2, Lives: 1, NoParse: 1, Open: 1, Us: 50},
		{Stmt: 3, Lives: 1, Soft: 1, Close: [4]int{1, 0, 0, 0}, ParseUs: 20, Us: 1},
	}
	if !reflect.DeepEqual(x.Stmts, wantStmts) {
		t.Errorf("stmts\n got %+v\nwant %+v", x.Stmts, wantStmts)
	}

	lines := func(x *CursorLives) (out []int32) {
		for _, l := range x.Rows {
			out = append(out, l.Line)
		}
		return out
	}
	// the scope picks whole lives: by the context of the first call, the window over [start, end], the statement
	s0 := model.ID(0)
	for _, c := range []struct {
		name string
		f    Filter
		want []int32
	}{
		{"context 0", Filter{Contexts: []model.ID{0}}, []int32{1, 5, 16}}, // B is whole though its second EXEC is of context 1
		{"context 1", Filter{Contexts: []model.ID{1}}, []int32{8, 10, 11}},
		{"the other session", Filter{Contexts: []model.ID{2}}, []int32{14}},
		{"no context", Filter{NoContexts: true}, nil},
		{"window", Filter{StartTim: 240, EndTim: 300}, []int32{14, 5, 8}},
		{"window from", Filter{StartTim: 511}, []int32{14, 16}},
		{"statement", Filter{Statement: &s0}, []int32{1, 5, 8, 10}},
		{"statement in a context", Filter{Statement: &s0, Contexts: []model.ID{1}, EndTim: 399}, []int32{8}},
	} {
		got := cursorLives(t, m, c.f, 0)
		if !reflect.DeepEqual(lines(got), c.want) || got.Total != len(c.want) {
			t.Errorf("%s: lives at lines %v (total %d), want %v", c.name, lines(got), got.Total, c.want)
		}
	}
	// the limit keeps the first by start; the counts stay those of all
	p := cursorLives(t, m, Filter{}, 3)
	if !reflect.DeepEqual(lines(p), []int32{1, 14, 5}) || !p.Partial || p.Total != 7 || !reflect.DeepEqual(p.Stmts, wantStmts) || p.Calls != 14 {
		t.Errorf("limit 3: lines %v partial %v total %d calls %d stmts %+v", lines(p), p.Partial, p.Total, p.Calls, p.Stmts)
	}
}

// ---- the shared case of the TS twin (web/src/lib/data/cursorlives.ts cursorLivesOf) ----

var updateCursorLivesCase = flag.Bool("update-cursorlives-case", false, "rewrite web/src/lib/data/testdata/cursorlives-case.json")

// cursorLivesCasePath is shared with the UI's twin (cursorlives.test.ts): for
// trace sets of the findings documents (testdata/findings-<name>.json.gz),
// the answers of CursorLivesOn for some scopes and limits.
const cursorLivesCasePath = "../../web/src/lib/data/testdata/cursorlives-case.json"

type cursorLivesRun struct {
	Limit    int          `json:"limit"`
	Stmt     *model.ID    `json:"stmt,omitempty"`
	Contexts []model.ID   `json:"contexts"` // nil: all
	From     int64        `json:"from"`     // 0: open
	To       int64        `json:"to"`
	Expect   *CursorLives `json:"expect"`
}

var cursorLivesCaseSets = map[string][]string{
	"cursor_cache":    {fixtures + "/cursor_cache.trc"},
	"pinx_worker_w01": {fixtures + "/pinx_worker_w01.trc"},
	"plan_change":     {fixtures + "/plan_change.trc"},
	"workload":        {"../../testdata/sets/workload"},
}

func cursorLivesCase(t *testing.T) []byte {
	t.Helper()
	names := make([]string, 0, len(cursorLivesCaseSets))
	for n := range cursorLivesCaseSets {
		names = append(names, n)
	}
	sort.Strings(names)
	out := map[string][]cursorLivesRun{}
	for _, name := range names {
		m := buildExp(t, cursorLivesCaseSets[name]...)
		all := cursorLives(t, m, Filter{}, MaxCursorLives)
		limit := DefaultCursorLives
		if all.Total > 400 { // the 4,768 lives of pinx_worker_w01: a partial answer keeps the file small
			limit = 60
		}
		most := all.Stmts[0]
		for _, s := range all.Stmts {
			if s.Lives > most.Lives {
				most = s
			}
		}
		first, last := m.Span.FirstTim, m.Span.LastTim
		mid := first + (last-first)/2
		runs := []cursorLivesRun{
			{Limit: limit},
			{Limit: 25, Stmt: &most.Stmt},
			{Limit: limit, From: mid, To: last},
			{Limit: 12, From: first, To: first + (last-first)/8},
		}
		if n := len(m.Contexts); n > 1 {
			runs = append(runs, cursorLivesRun{Limit: limit, Contexts: []model.ID{model.ID(n - 1)}},
				cursorLivesRun{Limit: limit, Contexts: []model.ID{0, 1}, From: mid}, cursorLivesRun{Limit: limit, Contexts: []model.ID{}})
		}
		for i := range runs {
			r := &runs[i]
			f := Filter{StartTim: r.From, EndTim: r.To, Statement: r.Stmt, Contexts: r.Contexts, NoContexts: r.Contexts != nil && len(r.Contexts) == 0}
			r.Expect = cursorLives(t, m, f, r.Limit)
		}
		out[name] = runs
	}
	b, err := json.MarshalIndent(out, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	return append(b, '\n')
}

// TestCursorLivesCaseCurrent: the shared case is what CursorLivesOn answers
// today (go test ./internal/analyze -run TestCursorLivesCaseCurrent -update-cursorlives-case).
func TestCursorLivesCaseCurrent(t *testing.T) {
	got := cursorLivesCase(t)
	if *updateCursorLivesCase {
		if err := os.WriteFile(cursorLivesCasePath, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(cursorLivesCasePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("%s is not current: go test ./internal/analyze -run TestCursorLivesCaseCurrent -update-cursorlives-case", cursorLivesCasePath)
	}
}
