package analyze

import (
	"container/heap"
	"context"
	"sort"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// CursorLives is the answer of /api/cursors/lives (the Timeline's cursor
// ledger): every cursor life in scope, and what each statement's lives did
// with the parse and the close.
//
// A life is cut here, not taken from the model: a model cursor is one
// PARSING IN CURSOR section to the next on a cursor number, and a cursor the
// session keeps (the session cursor cache, PL/SQL) is closed and used again
// under the same section many times. Per session (SessionsOf) and cursor
// number, over the calls in trace order: a life ends at a CLOSE; a new one
// also starts at a PARSE and when the statement on the number changes.
// XCTEND and the calls on cursor number 0 (the pseudo cursors of commit,
// rollback, LOB and RPC calls) belong to no life.
type CursorLives struct {
	Total   int  `json:"total"`   // lives in scope
	Calls   int  `json:"calls"`   // their calls
	Partial bool `json:"partial"` // Rows holds only the first `limit` by start; Stmts and the counts are of all
	// MaxExecs is the most EXEC calls of one life (1 when the client parses or
	// closes around every execution, as the trace then shows it).
	MaxExecs int              `json:"maxExecs"`
	Stmts    []CursorStmtStat `json:"stmts"` // by statement id
	Rows     []CursorLife     `json:"rows"`  // by start, then context and line
}

// CursorLife is one life of a cursor: its calls from the first to the CLOSE.
type CursorLife struct {
	Stmt   model.ID `json:"stmt"`
	Ctx    model.ID `json:"ctx"`    // of its first call
	Number uint64   `json:"number"` // the cursor number (#n)
	Line   int32    `json:"line"`   // of its first call
	Start  int64    `json:"start"`  // tim - e of its first call
	End    int64    `json:"end"`    // tim of its CLOSE, of its last call when never closed
	// Parse: 0 no PARSE call, 1 soft, 2 hard (the PARSE's mis > 0).
	Parse    int   `json:"parse"`
	ExecMiss int   `json:"execMiss"` // EXEC calls with mis > 0 (19c repeats the miss of a hard PARSE on the first EXEC)
	Execs    int   `json:"execs"`
	Fetches  int   `json:"fetches"`
	R        int64 `json:"r"`       // rows of its calls
	ParseUs  int64 `json:"parseUs"` // elapsed of the PARSE, its recursive SQL included
	Us       int64 `json:"us"`      // elapsed of the other calls
	// Close: -1 never closed, else the CLOSE's type: 0 hard close, 1 put into
	// the session cursor cache, 2 put there in place of another, 3 it was
	// already there.
	Close int `json:"close"`
}

// CursorStmtStat counts the lives of one statement (all of them, whatever the row limit).
type CursorStmtStat struct {
	Stmt     model.ID `json:"stmt"`
	Lives    int      `json:"lives"`
	NoParse  int      `json:"noParse"`  // lives without a PARSE call
	Soft     int      `json:"soft"`     // with a PARSE that found the cursor
	Hard     int      `json:"hard"`     // with a PARSE that missed
	ExecMiss int      `json:"execMiss"` // EXEC calls with mis > 0
	Close    [4]int   `json:"close"`    // lives by the type of their CLOSE
	Open     int      `json:"open"`     // lives never closed
	ParseUs  int64    `json:"parseUs"`
	Us       int64    `json:"us"`
}

// Rows of one /api/cursors/lives answer.
const (
	DefaultCursorLives = 50000
	MaxCursorLives     = 200000
)

// cursorKey is where a life lives: a cursor number of a session.
type cursorKey struct {
	session int32
	number  uint64
}

// lifeLess orders lives by start, then context and first line (unique).
func lifeLess(a, b *CursorLife) bool {
	if a.Start != b.Start {
		return a.Start < b.Start
	}
	if a.Ctx != b.Ctx {
		return a.Ctx < b.Ctx
	}
	return a.Line < b.Line
}

// lifeHeap keeps the first lives by start: the last of them on top.
type lifeHeap []CursorLife

func (h lifeHeap) Len() int           { return len(h) }
func (h lifeHeap) Less(i, j int) bool { return lifeLess(&h[j], &h[i]) }
func (h lifeHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *lifeHeap) Push(x any)        { *h = append(*h, x.(CursorLife)) }
func (h *lifeHeap) Pop() any {
	old := *h
	x := old[len(old)-1]
	*h = old[:len(old)-1]
	return x
}

// CursorLivesOn cuts the calls of src into cursor lives and returns those in
// the scope of f: the lives whose first call is of one of f's contexts, that
// overlap f's window ([start, end]) and, with f.Statement, are that
// statement's. A life is cut from all the calls of its session, so a scope
// never cuts one in two; the event filter (f.Keep) is not applied. Rows are
// the first limit lives by start (limit < 1: DefaultCursorLives); the
// statements' counts are exact.
func CursorLivesOn(ctx context.Context, m *model.Model, src Facts, f Filter, limit int) (*CursorLives, error) {
	if limit < 1 {
		limit = DefaultCursorLives
	}
	out := &CursorLives{Stmts: []CursorStmtStat{}, Rows: []CursorLife{}}
	if f.NoContexts {
		return out, nil
	}
	mt := f.Matcher()
	of, _ := SessionsOf(m)
	// the calls that can be part of a life in scope: those of the sessions of f's contexts
	var sc Scan
	var sessions map[int32]bool
	if mt.ctxs != nil {
		sessions = map[int32]bool{}
		for id := range mt.ctxs {
			if id >= 0 && int(id) < len(of) {
				sessions[of[id]] = true
			}
		}
		for id := range of {
			if sessions[of[id]] {
				sc.Contexts = append(sc.Contexts, model.ID(id))
			}
		}
	}

	stats := map[model.ID]*CursorStmtStat{}
	var rows lifeHeap
	done := func(l *CursorLife, calls int) {
		if (mt.ctxs != nil && !mt.ctxs[l.Ctx]) || !mt.inWindow(l.End, l.End-l.Start) {
			return
		}
		if f.Statement != nil && l.Stmt != *f.Statement {
			return
		}
		out.Total++
		out.Calls += calls
		out.MaxExecs = max(out.MaxExecs, l.Execs)
		s := stats[l.Stmt]
		if s == nil {
			s = &CursorStmtStat{Stmt: l.Stmt}
			stats[l.Stmt] = s
		}
		s.Lives++
		switch l.Parse {
		case 0:
			s.NoParse++
		case 1:
			s.Soft++
		default:
			s.Hard++
		}
		s.ExecMiss += l.ExecMiss
		if l.Close < 0 {
			s.Open++
		} else {
			s.Close[l.Close]++
		}
		s.ParseUs += l.ParseUs
		s.Us += l.Us
		if len(rows) < limit {
			heap.Push(&rows, *l)
		} else if lifeLess(l, &rows[0]) {
			rows[0] = *l
			heap.Fix(&rows, 0)
		}
	}

	type openLife struct {
		l     CursorLife
		calls int
	}
	open := map[cursorKey]*openLife{}
	var order []cursorKey // the keys in order of first use: the lives left open are reported in it
	err := src.EachCall(ctx, sc, func(c *model.Call) bool {
		if c.Synthetic || c.Cursor < 0 || int(c.Cursor) >= len(m.Cursors) || c.Context < 0 || int(c.Context) >= len(of) {
			return true
		}
		num := m.Cursors[c.Cursor].Number
		if num == 0 {
			return true
		}
		k := cursorKey{of[c.Context], num}
		if sessions != nil && !sessions[k.session] {
			return true
		}
		o, seen := open[k]
		if !seen {
			o = &openLife{}
			open[k] = o
			order = append(order, k)
		}
		if o.calls > 0 && (c.Kind == trace.CallParse || o.l.Stmt != c.Statement) {
			done(&o.l, o.calls)
			o.calls = 0
		}
		if o.calls == 0 {
			o.l = CursorLife{Stmt: c.Statement, Ctx: c.Context, Number: num, Line: c.Line, Start: c.Tim - c.E, Close: -1}
		}
		l := &o.l
		o.calls++
		l.End = c.Tim
		l.R += c.R
		switch c.Kind {
		case trace.CallParse:
			l.Parse = 1
			if c.Mis > 0 {
				l.Parse = 2
			}
			l.ParseUs += c.E
		case trace.CallExec:
			l.Execs++
			if c.Mis > 0 {
				l.ExecMiss++
			}
			l.Us += c.E
		case trace.CallFetch:
			l.Fetches++
			l.Us += c.E
		default:
			l.Us += c.E
		}
		if c.Kind == trace.CallClose {
			l.Close = int(min(c.Type, 3)) // 19c writes 0 to 3
			done(l, o.calls)
			o.calls = 0
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	for _, k := range order {
		if o := open[k]; o.calls > 0 {
			done(&o.l, o.calls)
		}
	}

	out.Partial = out.Total > len(rows)
	out.Rows = append(out.Rows, rows...)
	sort.Slice(out.Rows, func(i, j int) bool { return lifeLess(&out.Rows[i], &out.Rows[j]) })
	for _, s := range stats {
		out.Stmts = append(out.Stmts, *s)
	}
	sort.Slice(out.Stmts, func(i, j int) bool { return out.Stmts[i].Stmt < out.Stmts[j].Stmt })
	return out, nil
}
