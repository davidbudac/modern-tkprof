package analyze

import (
	"container/heap"
	"context"
	"errors"
	"math"
	"math/big"
	"slices"
	"sort"
	"sync"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

// Client gaps (docs/DESIGN.md § Client gaps): the pauses between database
// calls, by length.
//
// A gap is a wait that is between calls and of the Idle class (Wait.Between
// and Wait.Idle): the session waits for the client, in practice SQL*Net
// message from client. The call before a gap is the last depth-0 call of the
// gap's session context that ended before it, by trace line. It is not the
// wait's own Call: a between-call wait is attached to the next call on its
// cursor number (model.Builder), often a later CLOSE.

// Gaps is the answer of /api/gaps: every gap in scope counted into the cells
// of a histogram over its length (exact for any trace size: no sample), and
// the longest gaps as rows.
type Gaps struct {
	N  int   `json:"n"`  // gaps in scope
	Us int64 `json:"us"` // Σ their time
	// Cells: sparse, by bin, kind, rowsBucket, stmt.
	Cells []GapCell `json:"cells"`
	// Stmts: the GapStmts statements with the most gap time after their
	// calls, most first; a cell of another statement has Stmt -1.
	Stmts []model.ID `json:"stmts"`
	// Events: the wait events of the gaps, most time first.
	Events []GapEvent `json:"events"`
	// Top: the longest gaps (of one bin when the request names one), longest
	// first, then in trace order.
	Top []GapRow `json:"top"`
}

// GapCell counts the gaps of one length bin after one kind of call.
type GapCell struct {
	Bin int `json:"bin"` // floor(10 · log10(ela µs)), 0 for a gap under 1 µs (logscale.ts logBin)
	// Kind, RowsBucket and Stmt describe the call before the gap. A gap with
	// no earlier call has -1 in all three.
	Kind       int      `json:"kind"`       // trace.CallKind
	RowsBucket int      `json:"rowsBucket"` // its rows: 0 none, 1 one, 2 2 to 10, 3 11 to 100, 4 101 to 1,000, 5 more
	Stmt       model.ID `json:"stmt"`       // its statement when it is one of Gaps.Stmts, else -1
	N          int      `json:"n"`
	Us         int64    `json:"us"`
	Min        int64    `json:"min"` // the shortest and the longest gap of the cell, µs
	Max        int64    `json:"max"`
}

// GapEvent is a wait event of the gaps.
type GapEvent struct {
	Event model.ID `json:"event"`
	N     int      `json:"n"`
	Us    int64    `json:"us"`
}

// GapRow is one gap: its WAIT line and the call before it.
type GapRow struct {
	Line  int32    `json:"line"` // of the wait
	Ctx   model.ID `json:"ctx"`
	Tim   int64    `json:"tim"` // the end of the gap
	Ela   int64    `json:"ela"`
	Event model.ID `json:"event"`
	// The call before: Kind -1, Stmt -1, R 0 and PrevLine 0 when there is none.
	Kind     int      `json:"kind"`
	Stmt     model.ID `json:"stmt"`
	R        int64    `json:"r"`
	PrevLine int32    `json:"prevLine"`
}

// Limits of Gaps.
const (
	DefaultGapRows = 500
	MaxGapRows     = 5000
	GapStmts       = 50
	MaxGapBin      = 189 // the bin of the longest int64 duration
)

// gapEdges[b] is the shortest whole duration of bin b: ceil(10^(b/10)).
// 10^(b/10) is whole only on a power of ten, so `us >= gapEdges[b]` is
// exactly `us >= 10^(b/10)` for a whole us: the bin does not rest on how a
// floating-point log10 rounds (math.Log10(1000) is under 3).
var gapEdges = sync.OnceValue(func() []int64 {
	ten := big.NewInt(10)
	var out []int64
	for b := 0; ; b++ {
		// the smallest t with t^10 >= 10^b
		want := new(big.Int).Exp(ten, big.NewInt(int64(b)), nil)
		t := sort.Search(math.MaxInt, func(t int) bool {
			return new(big.Int).Exp(big.NewInt(int64(t)), ten, nil).Cmp(want) >= 0
		})
		if t == math.MaxInt {
			return out
		}
		out = append(out, int64(t))
	}
})

// gapBin is the bin of a duration: floor(10 · log10(us)), 0 under 1 µs. The
// same as logBin of web/src/lib/data/logscale.ts for every value.
func gapBin(us int64) int {
	if us < 1 {
		return 0
	}
	e := gapEdges()
	return sort.Search(len(e), func(b int) bool { return e[b] > us }) - 1
}

// gapRowsBucket is GapCell.RowsBucket of a call's rows.
func gapRowsBucket(r int64) int {
	switch {
	case r <= 0:
		return 0
	case r == 1:
		return 1
	case r <= 10:
		return 2
	case r <= 100:
		return 3
	case r <= 1000:
		return 4
	}
	return 5
}

// gapAt is a gap between the two passes of GapsOn: 16 bytes.
type gapAt struct {
	line int32
	next int32 // the next gap of its context, -1: none
	ela  int64
}

// gapPrev is the call before a gap.
type gapPrev struct {
	kind int
	stmt model.ID
	r    int64
	line int32
}

var gapNoPrev = gapPrev{kind: -1, stmt: model.None}

type gapKey struct {
	bin, kind, bucket int
	stmt              model.ID
}

// gapTop is a min-heap of the longest gaps: the root is the first to go.
type gapTop []gapTopRow

type gapTopRow struct {
	GapRow
	at int32 // its place in the list of gaps (trace order)
}

func (h gapTop) Len() int { return len(h) }
func (h gapTop) Less(a, b int) bool {
	return h[a].Ela < h[b].Ela || (h[a].Ela == h[b].Ela && h[a].at > h[b].at)
}
func (h gapTop) Swap(a, b int) { h[a], h[b] = h[b], h[a] }
func (h *gapTop) Push(x any)   { *h = append(*h, x.(gapTopRow)) }
func (h *gapTop) Pop() any {
	old := *h
	x := old[len(old)-1]
	*h = old[:len(old)-1]
	return x
}

// GapsOn counts the gaps of f's window and contexts (a gap is in the window
// when its [tim-ela, tim] overlaps it; the row selectors, the idle toggle and
// the event filter of f are not read) and lists the top longest: of every
// bin, or with bin >= 0 of that bin only (the counts stay those of all). The
// gaps of a PX slave attached to a coordinator in scope are left out, as from
// the response time: it waits for its coordinator, not for the client.
//
// Two scans, the waits and then the calls, never one inside the other (a
// spill allows two scans at a time, slice.diskSource): the first keeps 16
// bytes per gap, the second gives each gap the last depth-0 call of its
// context before it. Rows are in line order within a context (Facts).
func GapsOn(ctx context.Context, m *model.Model, src Facts, f Filter, top, bin int) (*Gaps, error) {
	if top < 1 {
		top = DefaultGapRows
	}
	out := &Gaps{Cells: []GapCell{}, Stmts: []model.ID{}, Events: []GapEvent{}, Top: []GapRow{}}
	if f.NoContexts {
		return out, nil
	}
	f = Filter{StartTim: f.StartTim, EndTim: f.EndTim, Contexts: f.Contexts, IncludeIdle: true}
	mt := f.Matcher()
	px := PXOut(m, f)

	var gaps []gapAt
	nctx := len(m.Contexts)
	head := make([]int32, nctx) // per context: its first gap without a call yet, and its last gap
	tail := make([]int32, nctx)
	for i := range head {
		head[i], tail[i] = -1, -1
	}
	cells := map[gapKey]*GapCell{}
	var best gapTop
	slot := map[int32]int{} // place in gaps -> index in out.Top, once the top is known
	events := map[model.ID]*GapEvent{}
	settle := func(i int32, p gapPrev) {
		g := &gaps[i]
		k := gapKey{gapBin(g.ela), p.kind, -1, p.stmt}
		if p.kind >= 0 {
			k.bucket = gapRowsBucket(p.r)
		}
		c := cells[k]
		if c == nil {
			c = &GapCell{Bin: k.bin, Kind: k.kind, RowsBucket: k.bucket, Stmt: k.stmt, Min: g.ela, Max: g.ela}
			cells[k] = c
		}
		c.N++
		c.Us += g.ela
		c.Min, c.Max = min(c.Min, g.ela), max(c.Max, g.ela)
		if j, ok := slot[i]; ok {
			r := &out.Top[j]
			r.Kind, r.Stmt, r.R, r.PrevLine = p.kind, p.stmt, p.r, p.line
		}
	}
	var loose []int32 // gaps of no known context: no call can be before them
	err := src.EachWait(ctx, f.Scan(), func(w *model.Wait) bool {
		if !w.Between || !w.Idle || !mt.Wait(w) || px(w.Context) {
			return true
		}
		if len(gaps) == math.MaxInt32 {
			return false
		}
		i := int32(len(gaps))
		gaps = append(gaps, gapAt{line: w.Line, next: -1, ela: w.Ela})
		out.N++
		out.Us += w.Ela
		ev := events[w.Event]
		if ev == nil {
			ev = &GapEvent{Event: w.Event}
			events[w.Event] = ev
		}
		ev.N++
		ev.Us += w.Ela
		if c := int(w.Context); c >= 0 && c < nctx {
			if tail[c] >= 0 {
				gaps[tail[c]].next = i
			} else {
				head[c] = i
			}
			tail[c] = i
		} else {
			loose = append(loose, i)
		}
		if bin >= 0 && gapBin(w.Ela) != bin {
			return true
		}
		row := gapTopRow{GapRow{Line: w.Line, Ctx: w.Context, Tim: w.Tim, Ela: w.Ela, Event: w.Event, Kind: -1, Stmt: model.None}, i}
		if len(best) < top {
			heap.Push(&best, row)
		} else if w.Ela > best[0].Ela { // an equal one came first and stays
			best[0] = row
			heap.Fix(&best, 0)
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	if len(gaps) == math.MaxInt32 {
		return nil, errors.New("gaps: more than 2^31 gaps in scope")
	}
	slices.SortFunc(best, func(a, b gapTopRow) int {
		if a.Ela != b.Ela {
			return cmpDesc(a.Ela, b.Ela)
		}
		return int(a.at - b.at)
	})
	for j, r := range best {
		out.Top = append(out.Top, r.GapRow)
		slot[r.at] = j
	}
	for _, i := range loose {
		settle(i, gapNoPrev)
	}

	// the calls: each depth-0 call is the call before the gaps of its context it has not passed yet
	open := out.N - len(loose)
	last := make([]gapPrev, nctx)
	for i := range last {
		last[i] = gapNoPrev
	}
	pass := func(c int, line int32) { // settle the gaps of context c before line
		i := head[c]
		for ; i >= 0 && gaps[i].line < line; i = gaps[i].next {
			settle(i, last[c])
			open--
		}
		head[c] = i
	}
	if open > 0 {
		err = src.EachCall(ctx, Scan{Contexts: f.Contexts}, func(c *model.Call) bool {
			x := int(c.Context)
			if c.Dep != 0 || x < 0 || x >= nctx || head[x] < 0 {
				return true
			}
			pass(x, c.Line)
			last[x] = gapPrev{kind: int(c.Kind), stmt: c.Statement, r: c.R, line: c.Line}
			return open > 0
		})
		if err != nil {
			return nil, err
		}
	}
	for c := range head {
		pass(c, math.MaxInt32)
	}

	// the statements with the most gap time keep their id
	stmtUs := map[model.ID]int64{}
	for k, c := range cells {
		if k.kind >= 0 && k.stmt >= 0 {
			stmtUs[k.stmt] += c.Us
		}
	}
	for s := range stmtUs {
		out.Stmts = append(out.Stmts, s)
	}
	slices.SortFunc(out.Stmts, func(a, b model.ID) int {
		if stmtUs[a] != stmtUs[b] {
			return cmpDesc(stmtUs[a], stmtUs[b])
		}
		return int(a - b)
	})
	if len(out.Stmts) > GapStmts {
		keep := map[model.ID]bool{}
		out.Stmts = out.Stmts[:GapStmts]
		for _, s := range out.Stmts {
			keep[s] = true
		}
		folded := map[gapKey]*GapCell{}
		for k, c := range cells {
			if !keep[k.stmt] {
				k.stmt = model.None
			}
			to := folded[k]
			if to == nil {
				c.Stmt = k.stmt
				folded[k] = c
				continue
			}
			to.N += c.N
			to.Us += c.Us
			to.Min, to.Max = min(to.Min, c.Min), max(to.Max, c.Max)
		}
		cells = folded
	}
	for _, c := range cells {
		out.Cells = append(out.Cells, *c)
	}
	slices.SortFunc(out.Cells, func(a, b GapCell) int {
		switch {
		case a.Bin != b.Bin:
			return a.Bin - b.Bin
		case a.Kind != b.Kind:
			return a.Kind - b.Kind
		case a.RowsBucket != b.RowsBucket:
			return a.RowsBucket - b.RowsBucket
		}
		return int(a.Stmt - b.Stmt)
	})
	for _, e := range events {
		out.Events = append(out.Events, *e)
	}
	slices.SortFunc(out.Events, func(a, b GapEvent) int {
		if a.Us != b.Us {
			return cmpDesc(a.Us, b.Us)
		}
		return int(a.Event - b.Event)
	})
	return out, nil
}
