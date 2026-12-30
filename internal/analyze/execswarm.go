package analyze

import (
	"context"
	"sort"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// Rows of one ExecSwarm answer: above the limit every k-th execution by start
// is kept, and the slowest SwarmSlowest all are.
const (
	DefaultSwarmRows = 20000
	MaxSwarmRows     = 100000
	SwarmSlowest     = 1000
)

// ExecSwarmRow is one execution of the swarm: the EXEC and its FETCHes (what
// the executions list shows) with its time taken apart.
type ExecSwarmRow struct {
	Line     int32    `json:"line"` // trace line of the EXEC
	Cursor   model.ID `json:"cursor"`
	ExecNo   int32    `json:"execNo"`
	Ctx      model.ID `json:"ctx"`
	StartTim int64    `json:"startTim"`
	EndTim   int64    `json:"endTim"`
	E        int64    `json:"e"`
	C        int64    `json:"c"`
	R        int64    `json:"r"`
	Mis      int32    `json:"mis"`  // of the EXEC: > 0 is a hard parse at execution
	W        []int64  `json:"w"`    // in-call wait µs per class, in the order of ExecSwarm.Classes
	Ev       model.ID `json:"ev"`   // the event with the most of that wait time (None: no wait)
	EvUs     int64    `json:"evUs"` // its µs
}

// ExecSwarm is every execution of one statement with its components
// (web/src/lib/data/swarm.ts swarmOf is its twin; the shared case is
// web/src/lib/data/testdata/swarm-case.json). The numbers beside Rows are
// over all executions in scope, not only the returned ones.
type ExecSwarm struct {
	Total   int            `json:"total"`
	Step    int            `json:"step"`    // 1, or k when every k-th execution by start was kept (and the slowest SwarmSlowest)
	Classes []string       `json:"classes"` // the wait classes with time, by name: the columns of W
	Rows    []ExecSwarmRow `json:"rows"`    // by start
	SumE    int64          `json:"sumE"`
	MinE    int64          `json:"minE"`
	MaxE    int64          `json:"maxE"`
	MedianE int64          `json:"medianE"` // mean of the two middle values (median)
	P95E    int64          `json:"p95E"`    // nearest rank
	TailN   int            `json:"tailN"`   // the slowest 5 %, rounded up
	TailE   int64          `json:"tailE"`   // their elapsed
	Decades []int          `json:"decades"` // executions with 10^d <= e < 10^(d+1) µs (d = 0 also holds what is under 1 µs)
}

// ExecSwarmOpts bounds the rows of ExecSwarmOn (0 = the defaults).
type ExecSwarmOpts struct {
	Limit   int // rows before every k-th is kept
	Slowest int // the slowest always kept above Limit
}

type swarmEvent struct {
	ev model.ID
	us int64
}

type swarmExec struct {
	row  ExecSwarmRow
	exec model.ID     // the EXEC call: the order of equal starts
	evs  []swarmEvent // in-call wait time by event, own calls and descendants
}

// ExecSwarmOn takes the executions of statement sid apart for the swarm.
//
// An execution is what EachExecutionIn lists without the event filter: an
// EXEC in scope (window, contexts; attached PX slaves left out) and the
// FETCHes of its cursor and execNo that are in scope. Its components are C,
// the in-call waits (Wait.Between false) of those calls and of all their
// descendant calls by wait class, and what is left of E (negative when the
// parts measure more than the whole). E and C include the recursive calls, so
// their waits are rolled up through Call.Parent, wherever the scope ends: the
// components follow the calls. f.Statement, f.Event, f.Keep and f.IncludeIdle
// are not used (an in-call wait of the Idle class is part of E).
//
// Two passes over all calls and waits, whatever the scope: a child comes
// before its parent in the fact table, so the descendants with waits wait in
// a map keyed by the parent id until it is scanned (the open call stack), and
// the calls with waits of an execution are remembered for the pass over the
// waits. Memory is one row per execution and one entry per such call.
func ExecSwarmOn(ctx context.Context, m *model.Model, src Facts, f Filter, sid model.ID, o ExecSwarmOpts) (*ExecSwarm, error) {
	if o.Limit <= 0 {
		o.Limit = DefaultSwarmRows
	}
	if o.Slowest <= 0 {
		o.Slowest = SwarmSlowest
	}
	f.Statement = nil
	mt := f.Matcher()
	var xs []swarmExec
	open := map[model.ID]int32{}         // cursor -> its latest execution; only that one can still get fetches
	owner := map[model.ID]int32{}        // call with in-call waits -> the execution it counts in
	more := map[model.ID][]int32{}       // further executions of such a call (the statement nested in itself)
	pending := map[model.ID][]model.ID{} // parent call -> descendants with in-call waits, until the parent is scanned
	own := func(call model.ID, i int32) {
		if j, ok := owner[call]; !ok {
			owner[call] = i
		} else if j != i {
			more[call] = append(more[call], i)
		}
	}
	err := src.EachCall(ctx, Scan{}, func(c *model.Call) bool {
		desc, had := pending[c.ID]
		if had {
			delete(pending, c.ID)
		}
		i := int32(-1)
		if c.Statement == sid && !m.PXChild(c.Context) && mt.callScope(c) {
			switch c.Kind {
			case trace.CallExec:
				i = int32(len(xs))
				xs = append(xs, swarmExec{exec: c.ID, row: ExecSwarmRow{Line: c.Line, Cursor: c.Cursor, ExecNo: c.ExecNo, Ctx: c.Context,
					StartTim: c.Tim - c.E, EndTim: c.Tim, E: c.E, C: c.C, R: c.R, Mis: c.Mis, Ev: model.None}})
				open[c.Cursor] = i
			case trace.CallFetch:
				if j, ok := open[c.Cursor]; ok && xs[j].row.ExecNo == c.ExecNo {
					i = j
					r := &xs[j].row
					r.E += c.E
					r.C += c.C
					r.R += c.R
					if c.Tim > r.EndTim {
						r.EndTim = c.Tim
					}
				}
			}
		}
		waited := c.WaitEla > 0
		if i >= 0 {
			if waited {
				own(c.ID, i)
			}
			for _, d := range desc {
				own(d, i)
			}
		}
		if c.Parent != model.None && (waited || len(desc) > 0) {
			p := append(pending[c.Parent], desc...)
			if waited {
				p = append(p, c.ID)
			}
			pending[c.Parent] = p
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	if len(owner) > 0 {
		add := func(i int32, ev model.ID, us int64) {
			evs := xs[i].evs
			for k := range evs {
				if evs[k].ev == ev {
					evs[k].us += us
					return
				}
			}
			xs[i].evs = append(evs, swarmEvent{ev, us})
		}
		err = src.EachWait(ctx, Scan{}, func(w *model.Wait) bool {
			if w.Between || w.Ela <= 0 || w.Event < 0 || int(w.Event) >= len(m.Events) {
				return true
			}
			if i, ok := owner[w.Call]; ok {
				add(i, w.Event, w.Ela)
				for _, j := range more[w.Call] {
					add(j, w.Event, w.Ela)
				}
			}
			return true
		})
		if err != nil {
			return nil, err
		}
	}

	out := &ExecSwarm{Total: len(xs), Step: 1, Classes: []string{}, Rows: []ExecSwarmRow{}, Decades: []int{}}
	if len(xs) == 0 {
		return out, nil
	}
	// the classes with time, by name
	classOf := make([]int, len(m.Events)) // event -> column
	seen := map[string]bool{}
	for i := range xs {
		for _, e := range xs[i].evs {
			seen[ClassOf(&m.Events[e.ev])] = true
		}
	}
	for name := range seen {
		out.Classes = append(out.Classes, name)
	}
	sort.Strings(out.Classes)
	col := map[string]int{}
	for k, name := range out.Classes {
		col[name] = k
	}
	for e := range m.Events {
		classOf[e] = col[ClassOf(&m.Events[e])]
	}

	sort.Slice(xs, func(a, b int) bool {
		if xs[a].row.StartTim != xs[b].row.StartTim {
			return xs[a].row.StartTim < xs[b].row.StartTim
		}
		return xs[a].exec < xs[b].exec
	})
	es := make([]int64, len(xs))
	for i := range xs {
		es[i] = xs[i].row.E
		out.SumE += es[i]
		for d := SwarmDecade(es[i]); d >= len(out.Decades); {
			out.Decades = append(out.Decades, 0)
		}
		out.Decades[SwarmDecade(es[i])]++
	}
	sort.Slice(es, func(a, b int) bool { return es[a] < es[b] })
	n := len(es)
	out.MinE, out.MaxE = es[0], es[n-1]
	if n%2 == 1 {
		out.MedianE = es[n/2]
	} else {
		out.MedianE = (es[n/2-1] + es[n/2]) / 2
	}
	out.P95E = es[(95*n+99)/100-1]
	out.TailN = (n + 19) / 20
	for _, e := range es[n-out.TailN:] {
		out.TailE += e
	}

	keep := make([]bool, n)
	kept := n
	if n > o.Limit {
		out.Step = (n + o.Limit - 1) / o.Limit
		kept = 0
		for i := 0; i < n; i += out.Step {
			keep[i] = true
			kept++
		}
		slow := make([]int, n) // by elapsed, largest first; equal ones by start
		for i := range slow {
			slow[i] = i
		}
		sort.Slice(slow, func(a, b int) bool {
			if xs[slow[a]].row.E != xs[slow[b]].row.E {
				return xs[slow[a]].row.E > xs[slow[b]].row.E
			}
			return slow[a] < slow[b]
		})
		for _, i := range slow[:min(o.Slowest, n)] {
			if !keep[i] {
				keep[i] = true
				kept++
			}
		}
	}
	out.Rows = make([]ExecSwarmRow, 0, kept)
	ws := make([]int64, kept*len(out.Classes))
	for i := range xs {
		if n > o.Limit && !keep[i] {
			continue
		}
		r := xs[i].row
		r.W, ws = ws[:len(out.Classes):len(out.Classes)], ws[len(out.Classes):]
		for _, e := range xs[i].evs {
			r.W[classOf[e.ev]] += e.us
			if e.us > r.EvUs || (e.us == r.EvUs && (r.Ev == model.None || e.ev < r.Ev)) {
				r.Ev, r.EvUs = e.ev, e.us
			}
		}
		out.Rows = append(out.Rows, r)
	}
	return out, nil
}

// SwarmDecade is the decade of an elapsed time: the largest d with 10^d <= us, 0 under 10 µs.
func SwarmDecade(us int64) int {
	d := 0
	for p := int64(10); us >= p && d < 18; p *= 10 {
		d++
	}
	return d
}
