package analyze

import (
	"container/heap"
	"context"
	"fmt"
	"sort"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

// LockWaits is the answer of /api/locks/waits: the enqueue waits in scope
// (the Timeline's "by lock"). The grouping into locked resources and queues
// is the client's (web/src/lib/data/lockqueue.ts), for both of its sources.
type LockWaits struct {
	Total int   `json:"total"` // enqueue waits in scope
	Us    int64 `json:"us"`    // their time, over all of them
	// Partial: more than the limit matched; Rows are then the longest ones.
	Partial bool       `json:"partial"`
	Rows    []LockWait `json:"rows"` // by start (tim − ela), then in trace order
}

// LockWait is one enqueue wait: where it is in the trace, when, and the
// locked resource its parameters name (EnqueueOf).
type LockWait struct {
	Line  int32    `json:"line"`
	Ctx   model.ID `json:"ctx"`
	Stmt  model.ID `json:"stmt"` // -1 none
	Call  model.ID `json:"call"` // -1 none
	Tim   int64    `json:"tim"`  // the wait's end
	Ela   int64    `json:"ela"`
	Event model.ID `json:"event"`
	Type  string   `json:"type"` // the lock type: TX, TM, …
	Mode  int      `json:"mode"` // the mode asked for: 1 null … 6 exclusive
	ID1   int64    `json:"id1"`  // p2
	ID2   int64    `json:"id2"`  // p3
	Obj   int64    `json:"obj"`  // obj# of the WAIT line, -1 none
}

// IsEnqueue reports whether the event is an enqueue wait: its first
// parameter is the lock's name and mode. Data-driven on the parameter name
// (V$EVENT_NAME, else that of the WAIT lines), as Event.IsBlockIO is, so the
// 600 "enq: …" events and the "enqueue" of old releases classify themselves.
// The twin is isEnqueue in web/src/lib/data/lockqueue.ts.
func IsEnqueue(e *model.Event) bool { return e.P1Name == "name|mode" }

// EnqueueEvents are the per-event flags LockWaitsOn takes: enq[e] = IsEnqueue(&events[e]).
func EnqueueEvents(events []model.Event) []bool {
	enq := make([]bool, len(events))
	for i := range events {
		enq[i] = IsEnqueue(&events[i])
	}
	return enq
}

// EnqueueOf decodes the name|mode parameter of an enqueue wait: the lock type
// is its two high bytes as characters, the mode asked for its low 16 bits
// (1415053318 = 0x54580006 = TX, mode 6). A type that is not two printable
// characters reads as the hex of the two bytes (0xd458), so a corrupt p1 never
// puts a control character into a label. Only the low 32 bits count. The twin
// is enqueueOf in web/src/lib/data/lockqueue.ts (JavaScript's >> is signed
// and 32-bit: a p1 above 2^31 is where the two would differ).
func EnqueueOf(p1 int64) (typ string, mode int) {
	a, b := byte(p1>>24), byte(p1>>16)
	mode = int(p1 & 0xffff)
	if a > 0x20 && a < 0x7f && b > 0x20 && b < 0x7f {
		return string([]byte{a, b}), mode
	}
	return fmt.Sprintf("0x%04x", (p1>>16)&0xffff), mode
}

// LockWaitsOn lists the enqueue waits in scope. enq[event] comes from the
// model's events (EnqueueEvents). Total and Us are over every match; with more
// than limit matches the limit longest are kept (of equal ones the earlier in
// the trace), in a heap of limit rows, so a trace of millions of waits never
// holds more. Rows are ordered by start, then as in the trace.
func LockWaitsOn(ctx context.Context, src Facts, f Filter, enq []bool, limit int) (*LockWaits, error) {
	mt := f.Matcher()
	out := &LockWaits{Rows: []LockWait{}}
	if limit < 1 {
		limit = 1
	}
	var kept lockHeap
	err := src.EachWait(ctx, f.Scan(), func(w *model.Wait) bool {
		if w.Event < 0 || int(w.Event) >= len(enq) || !enq[w.Event] || !mt.Wait(w) {
			return true
		}
		out.Total++
		out.Us += w.Ela
		if len(kept) == limit {
			if s := &kept[0]; w.Ela < s.Ela || (w.Ela == s.Ela && w.ID > s.id) {
				return true // not longer than the shortest kept
			}
		}
		typ, mode := EnqueueOf(w.P1)
		row := lockRow{id: w.ID, LockWait: LockWait{Line: w.Line, Ctx: w.Context, Stmt: w.Statement, Call: w.Call, Tim: w.Tim, Ela: w.Ela,
			Event: w.Event, Type: typ, Mode: mode, ID1: w.P2, ID2: w.P3, Obj: w.ObjID}}
		if len(kept) < limit {
			heap.Push(&kept, row)
		} else {
			kept[0] = row
			heap.Fix(&kept, 0)
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	out.Partial = out.Total > len(kept)
	sort.Slice(kept, func(a, b int) bool {
		sa, sb := kept[a].Tim-kept[a].Ela, kept[b].Tim-kept[b].Ela
		if sa != sb {
			return sa < sb
		}
		return kept[a].id < kept[b].id
	})
	out.Rows = make([]LockWait, len(kept))
	for i := range kept {
		out.Rows[i] = kept[i].LockWait
	}
	return out, nil
}

// lockRow is a kept row with its wait id (the trace order).
type lockRow struct {
	LockWait
	id model.ID
}

// lockHeap has the row to drop first at its root: the shortest wait, of equal ones the latest in the trace.
type lockHeap []lockRow

func (h lockHeap) Len() int { return len(h) }
func (h lockHeap) Less(a, b int) bool {
	if h[a].Ela != h[b].Ela {
		return h[a].Ela < h[b].Ela
	}
	return h[a].id > h[b].id
}
func (h lockHeap) Swap(a, b int) { h[a], h[b] = h[b], h[a] }
func (h *lockHeap) Push(x any)   { *h = append(*h, x.(lockRow)) }
func (h *lockHeap) Pop() any {
	old := *h
	x := old[len(old)-1]
	*h = old[:len(old)-1]
	return x
}
