package analyze

import (
	"container/heap"
	"context"
	"math/bits"
	"sort"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// Queries behind `mtkprof serve` slicing (internal/slice): what the UI used to
// compute in the browser from the fact columns (web/src/data/derive.ts,
// groupby.ts, views/EventDetail.tsx, views/Timeline.tsx). Each takes a Filter
// like Pivot does.

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b != 0 && (a < 0) != (b < 0) {
		q--
	}
	return q
}

// SpanSeries is the CPU and the waits of a trace per time bucket: the data of
// the UI's activity chart and lanes strips (derive.ts timeline()).
type SpanSeries struct {
	BucketUs int64         `json:"bucketUs"`
	FirstTim int64         `json:"firstTim"` // tim of bucket 0
	N        int           `json:"n"`
	CPU      []float64     `json:"cpu"`    // µs of CPU of top-level calls per bucket
	Events   []EventSeries `json:"events"` // events with at least one wait in scope
}

// EventSeries is the wait time of one event per bucket.
type EventSeries struct {
	Event model.ID  `json:"event"`
	Us    []float64 `json:"us"`
}

// MaxBuckets bounds a timeline.
const MaxBuckets = 100000

// SpreadTimeline buckets top-level call CPU and wait time. A call or wait that
// is longer than a bucket is spread evenly over the buckets it covers, then a
// bucket is clamped to 100 % busy: waits are scaled down if they alone exceed
// the bucket, CPU gets what the waits leave free (as derive.ts timeline()).
// It returns nil when the span or bucket is unknown or n exceeds MaxBuckets.
func SpreadTimeline(m *model.Model, bucketUs int64, f Filter) *SpanSeries {
	out, _ := SpreadTimelineOn(context.Background(), m, ModelFacts(m), bucketUs, f)
	return out
}

// SpreadTimelineOn is SpreadTimeline over any Facts.
func SpreadTimelineOn(ctx context.Context, m *model.Model, src Facts, bucketUs int64, f Filter) (*SpanSeries, error) {
	span := m.Span.LastTim - m.Span.FirstTim
	if bucketUs <= 0 || span <= 0 {
		return nil, nil
	}
	n64 := span/bucketUs + 1
	if n64 > MaxBuckets {
		return nil, nil
	}
	n := int(n64)
	base := m.Span.FirstTim
	mt := f.Matcher()
	add := func(arr []float64, tim, dur int64, v float64) {
		if dur <= bucketUs || v == 0 {
			b := floorDiv(tim-base, bucketUs)
			if b > int64(n-1) {
				b = int64(n - 1)
			}
			if b < 0 {
				b = 0
			}
			arr[b] += v
			return
		}
		b0 := floorDiv(tim-dur-base, bucketUs)
		if b0 < 0 {
			b0 = 0
		}
		b1 := floorDiv(tim-base, bucketUs)
		if b1 > int64(n-1) {
			b1 = int64(n - 1)
		}
		per := v / float64(b1-b0+1)
		for b := b0; b <= b1; b++ {
			arr[b] += per
		}
	}
	cpu := make([]float64, n)
	err := src.EachCall(ctx, f.Scan(), func(c *model.Call) bool {
		if (c.Parent != model.None && f.Keep == nil) || c.Tim == 0 || !mt.Call(c) {
			return true
		}
		add(cpu, c.Tim, c.E, float64(f.cpuOf(c)))
		return true
	})
	if err != nil {
		return nil, err
	}
	perEvent := make([][]float64, len(m.Events))
	totals := make([]float64, len(m.Events))
	err = src.EachWait(ctx, f.Scan(), func(w *model.Wait) bool {
		if w.Tim == 0 || w.Event < 0 || int(w.Event) >= len(perEvent) || !mt.Wait(w) {
			return true
		}
		arr := perEvent[w.Event]
		if arr == nil {
			arr = make([]float64, n)
			perEvent[w.Event] = arr
		}
		add(arr, w.Tim, w.Ela, float64(w.Ela))
		totals[w.Event] += float64(w.Ela)
		return true
	})
	if err != nil {
		return nil, err
	}
	bk := float64(bucketUs)
	for b := 0; b < n; b++ {
		waitUs := 0.0
		for _, arr := range perEvent {
			if arr != nil {
				waitUs += arr[b]
			}
		}
		if waitUs > bk {
			k := bk / waitUs
			for _, arr := range perEvent {
				if arr != nil {
					arr[b] *= k
				}
			}
			waitUs = bk
		}
		free := bk - waitUs
		if free < 0 {
			free = 0
		}
		if cpu[b] > free {
			cpu[b] = free
		}
	}
	out := &SpanSeries{BucketUs: bucketUs, FirstTim: base, N: n, CPU: cpu}
	for e, arr := range perEvent {
		if arr != nil && totals[e] > 0 {
			out.Events = append(out.Events, EventSeries{Event: model.ID(e), Us: arr})
		}
	}
	return out, nil
}

// HistBins is the number of log2 buckets of a wait-duration histogram.
const HistBins = 24

// LogHist is a histogram of wait durations: bin i holds waits with
// floor(log2(ela)) == i (bin 0 also takes ela <= 1, the last bin the rest).
type LogHist struct {
	Count  int64           `json:"count"`
	Us     int64           `json:"us"`
	Counts [HistBins]int64 `json:"counts"`
	Sums   [HistBins]int64 `json:"sums"`
}

// HistBin returns the bin of a duration in µs.
func HistBin(ela int64) int {
	if ela <= 1 {
		return 0
	}
	b := bits.Len64(uint64(ela)) - 1
	if b > HistBins-1 {
		b = HistBins - 1
	}
	return b
}

// WaitHist histograms the waits in scope.
func WaitHist(m *model.Model, f Filter) LogHist {
	h, _ := WaitHistOn(context.Background(), ModelFacts(m), f)
	return h
}

// WaitHistOn is WaitHist over any Facts.
func WaitHistOn(ctx context.Context, src Facts, f Filter) (LogHist, error) {
	var h LogHist
	mt := f.Matcher()
	err := src.EachWait(ctx, f.Scan(), func(w *model.Wait) bool {
		if !mt.Wait(w) {
			return true
		}
		b := HistBin(w.Ela)
		h.Count++
		h.Us += w.Ela
		h.Counts[b]++
		h.Sums[b] += w.Ela
		return true
	})
	return h, err
}

// ScopeProfile is the response-time ledger of a scope: CPU of the top-level
// calls plus the waits per event (web/src/data/derive.ts componentRows), the
// rows of PX slaves attached to a coordinator in scope left out (PXOut: their
// work runs in parallel with the coordinator's, as in TraceProfile), and
// the scope's response time the ledger is measured against (Response: Σ
// session spans over the window and the contexts; the row filters stmt,
// event and idle do not change it).
type ScopeProfile struct {
	Calls  int64      `json:"calls"` // calls in scope
	Waits  int64      `json:"waits"` // waits in scope
	CPUUs  int64      `json:"cpuUs"`
	Events []EventAgg `json:"events"`
	// Response of the scope
	ResponseUs int64 `json:"responseUs"`
	WallUs     int64 `json:"wallUs"`
	Sessions   int   `json:"sessions"`
}

// ProfileOf aggregates the calls and waits in scope.
func ProfileOf(m *model.Model, f Filter) ScopeProfile {
	p, _ := ProfileOfOn(context.Background(), m, ModelFacts(m), f)
	return p
}

// cpuOf is what call c adds to the CPU of a scope: a top-level call its c=,
// which has its recursive children's in it. With the event filter every kept
// call its own CPU (EventKeep).
func (f Filter) cpuOf(c *model.Call) int64 {
	switch {
	case f.Keep != nil:
		return c.SelfC
	case c.Parent == model.None:
		return c.C
	}
	return 0
}

// ProfileOfOn is ProfileOf over any Facts. With the event filter (f.Keep) the
// response time is that of the rows it keeps, not of the sessions' spans: the
// own elapsed time of the calls plus the waits between calls, or the ledger's
// sum (CPU + waits) when that is larger.
func ProfileOfOn(ctx context.Context, m *model.Model, src Facts, f Filter) (ScopeProfile, error) {
	r := ResponseOf(m, Contexts(m), f)
	p := ScopeProfile{ResponseUs: r.ResponseUs, WallUs: r.WallUs, Sessions: r.Sessions}
	mt := f.Matcher()
	px := PXOut(m, f)
	kept := newKeptResponse(m, f)
	err := src.EachCall(ctx, f.Scan(), func(c *model.Call) bool {
		if !mt.Call(c) || px(c.Context) {
			return true
		}
		p.Calls++
		p.CPUUs += f.cpuOf(c)
		kept.call(c)
		return true
	})
	if err != nil {
		return p, err
	}
	p.Events, err = WaitsByEventOn(ctx, m, src, f.Scan(), func(w *model.Wait) bool {
		if px(w.Context) {
			return false
		}
		kept.wait(w)
		return mt.Wait(w)
	})
	if err != nil {
		return p, err
	}
	ledger := p.CPUUs
	for _, e := range p.Events {
		p.Waits += e.Count
		ledger += e.Us
	}
	if f.Keep != nil {
		p.ResponseUs, p.Sessions = max(kept.us, ledger), kept.sessions()
	}
	return p, nil
}

// callHeap keeps the N calls with the largest elapsed time; the root is the
// worst of them (smallest e, then largest index).
type callHeap struct{ calls []model.Call }

func (h *callHeap) worse(a, b *model.Call) bool {
	if a.E != b.E {
		return a.E < b.E
	}
	return a.ID > b.ID
}
func (h *callHeap) Len() int           { return len(h.calls) }
func (h *callHeap) Less(i, j int) bool { return h.worse(&h.calls[i], &h.calls[j]) }
func (h *callHeap) Swap(i, j int)      { h.calls[i], h.calls[j] = h.calls[j], h.calls[i] }
func (h *callHeap) Push(x any)         { h.calls = append(h.calls, x.(model.Call)) }
func (h *callHeap) Pop() any {
	n := len(h.calls)
	v := h.calls[n-1]
	h.calls = h.calls[:n-1]
	return v
}

// TopCalls returns the indexes of the (at most) limit longest calls with a
// time stamp in scope, longest first (ties: file order), and the number of
// calls in scope.
func TopCalls(m *model.Model, f Filter, limit int) (ids []int32, total int64) {
	calls, total, _ := TopCallsOn(context.Background(), ModelFacts(m), f, limit)
	ids = make([]int32, len(calls))
	for i := range calls {
		ids[i] = int32(calls[i].ID)
	}
	return ids, total
}

// TopCallsOn is TopCalls over any Facts, returning the calls themselves.
func TopCallsOn(ctx context.Context, src Facts, f Filter, limit int) (out []model.Call, total int64, err error) {
	mt := f.Matcher()
	h := &callHeap{}
	err = src.EachCall(ctx, f.Scan(), func(c *model.Call) bool {
		if c.Tim == 0 || !mt.Call(c) {
			return true
		}
		total++
		if limit <= 0 {
			return true
		}
		if len(h.calls) < limit {
			heap.Push(h, *c)
		} else if h.worse(&h.calls[0], c) {
			h.calls[0] = *c
			heap.Fix(h, 0)
		}
		return true
	})
	if err != nil {
		return nil, 0, err
	}
	out = h.calls
	sort.Slice(out, func(a, b int) bool {
		if out[a].E != out[b].E {
			return out[a].E > out[b].E
		}
		return out[a].ID < out[b].ID
	})
	return out, total, nil
}

// TopWaits returns the (at most) limit waits in scope with the largest
// elapsed time (ties: file order) or, with byTim, the earliest ones, and the
// number of waits and their total time in scope.
func TopWaits(m *model.Model, f Filter, limit int, byTim bool) (ids []int32, total, sumUs int64) {
	waits, total, sumUs, _ := TopWaitsOn(context.Background(), ModelFacts(m), f, limit, byTim)
	ids = make([]int32, len(waits))
	for i := range waits {
		ids[i] = int32(waits[i].ID)
	}
	return ids, total, sumUs
}

// TopWaitsOn is TopWaits over any Facts, returning the waits themselves.
func TopWaitsOn(ctx context.Context, src Facts, f Filter, limit int, byTim bool) (out []model.Wait, total, sumUs int64, err error) {
	mt := f.Matcher()
	less := func(a, b *model.Wait) bool { // a ranks before b
		if byTim {
			if a.Tim != b.Tim {
				return a.Tim < b.Tim
			}
		} else if a.Ela != b.Ela {
			return a.Ela > b.Ela
		}
		return a.ID < b.ID
	}
	var cand []model.Wait
	err = src.EachWait(ctx, f.Scan(), func(w *model.Wait) bool {
		if !mt.Wait(w) {
			return true
		}
		total++
		sumUs += w.Ela
		cand = append(cand, *w)
		if len(cand) >= 4*limit+1024 { // keep the buffer bounded: trim to the best `limit`
			sort.Slice(cand, func(a, b int) bool { return less(&cand[a], &cand[b]) })
			cand = cand[:limit]
		}
		return true
	})
	if err != nil {
		return nil, 0, 0, err
	}
	sort.Slice(cand, func(a, b int) bool { return less(&cand[a], &cand[b]) })
	if len(cand) > limit {
		cand = cand[:limit]
	}
	return cand, total, sumUs, nil
}

// KeepSlowest is how many of the slowest waits ScatterWaits always keeps.
const KeepSlowest = 2000

// ScatterPoint is a wait picked for the scatter plot.
type ScatterPoint struct {
	ID   model.ID
	Tim  int64
	Ela  int64
	Line int32
	Stmt model.ID
	Ctx  model.ID
}

func pointOf(w *model.Wait) ScatterPoint {
	return ScatterPoint{ID: w.ID, Tim: w.Tim, Ela: w.Ela, Line: w.Line, Stmt: w.Statement, Ctx: w.Context}
}

// ScatterWaits picks at most max of the waits in scope that have a time
// stamp, for a scatter plot: the KeepSlowest slowest are kept, the rest is
// strided evenly (EventDetail.tsx sampleWaits). Result in file order; total is
// the number in scope.
func ScatterWaits(m *model.Model, f Filter, max int) (ids []int32, total int) {
	pts, total, _ := ScatterWaitsOn(context.Background(), ModelFacts(m), f, max)
	ids = make([]int32, len(pts))
	for i := range pts {
		ids[i] = int32(pts[i].ID)
	}
	return ids, total
}

// pointHeap keeps the n slowest points (the root is the worst: smallest ela,
// then largest index).
type pointHeap []ScatterPoint

func pointWorse(a, b ScatterPoint) bool {
	if a.Ela != b.Ela {
		return a.Ela < b.Ela
	}
	return a.ID > b.ID
}
func (h pointHeap) Len() int           { return len(h) }
func (h pointHeap) Less(i, j int) bool { return pointWorse(h[i], h[j]) }
func (h pointHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *pointHeap) Push(x any)        { *h = append(*h, x.(ScatterPoint)) }
func (h *pointHeap) Pop() any {
	old := *h
	v := old[len(old)-1]
	*h = old[:len(old)-1]
	return v
}

// ScatterWaitsOn is ScatterWaits over any Facts. The strided part picks the
// waits at fixed ranks of the list sorted by elapsed time (ties in file
// order), which a table of millions of waits cannot hold: the first pass
// keeps the slowest, counts the waits per elapsed time and finds the value of
// every wanted rank, the second pass collects the waits at those ranks.
func ScatterWaitsOn(ctx context.Context, src Facts, f Filter, max int) (out []ScatterPoint, total int, err error) {
	mt := f.Matcher()
	scan := func(fn func(w *model.Wait)) error {
		return src.EachWait(ctx, f.Scan(), func(w *model.Wait) bool {
			if w.Tim == 0 || !mt.Wait(w) {
				return true
			}
			fn(w)
			return true
		})
	}
	keepN := KeepSlowest
	if max < keepN {
		keepN = max
	}
	var all []ScatterPoint // while total <= max: every wait in scope
	top := pointHeap{}
	byEla := map[int64]int64{}
	err = scan(func(w *model.Wait) {
		total++
		p := pointOf(w)
		if total <= max {
			all = append(all, p)
		} else {
			all = nil
		}
		byEla[p.Ela]++
		if len(top) < keepN {
			heap.Push(&top, p)
		} else if keepN > 0 && pointWorse(top[0], p) {
			top[0] = p
			heap.Fix(&top, 0)
		}
	})
	if err != nil {
		return nil, 0, err
	}
	if total <= max {
		return all, total, nil
	}
	sort.Slice(top, func(a, b int) bool { return pointWorse(top[b], top[a]) }) // slowest first
	if max < KeepSlowest {
		return []ScatterPoint(top), total, nil
	}
	// ranks (0-based, slowest first) to fetch from the rest
	nrest := total - KeepSlowest
	want := max - KeepSlowest
	stride := float64(nrest) / float64(want)
	elas := make([]int64, 0, len(byEla))
	for e := range byEla {
		elas = append(elas, e)
	}
	sort.Slice(elas, func(a, b int) bool { return elas[a] > elas[b] })
	type need struct {
		js   []int64 // occurrences (0-based, file order) of this elapsed time to take
		next int
		seen int64
	}
	needs := map[int64]*need{}
	var cum int64 // waits slower than elas[ei]
	ei := 0
	for k := 0; k < want; k++ {
		rank := int64(KeepSlowest) + int64(float64(k)*stride)
		for ei < len(elas) && cum+byEla[elas[ei]] <= rank {
			cum += byEla[elas[ei]]
			ei++
		}
		if ei >= len(elas) {
			break
		}
		n := needs[elas[ei]]
		if n == nil {
			n = &need{}
			needs[elas[ei]] = n
		}
		n.js = append(n.js, rank-cum)
	}
	byEla = nil
	out = append(out, top...)
	err = scan(func(w *model.Wait) {
		n := needs[w.Ela]
		if n == nil {
			return
		}
		if n.next < len(n.js) && n.seen == n.js[n.next] {
			out = append(out, pointOf(w))
			n.next++
		}
		n.seen++
	})
	if err != nil {
		return nil, 0, err
	}
	sort.Slice(out, func(a, b int) bool { return out[a].ID < out[b].ID })
	return out, total, nil
}

// StmtClassWait is the wait time of one statement in one wait class.
type StmtClassWait struct {
	Statement model.ID
	Class     int // index into the class list returned with it
	Us        int64
}

// ClassOf is the wait class name a pivot groups an event under.
func ClassOf(ev *model.Event) string {
	if ev.Idle {
		return "Idle"
	}
	if ev.Class == "" {
		return "unknown"
	}
	return ev.Class
}

// WaitsByStmtClass sums the wait time of every statement per wait class (all
// waits, idle included, as derive.ts statementRoleUs); classes lists the
// class names the Class indexes refer to.
func WaitsByStmtClass(m *model.Model) (classes []string, rows []StmtClassWait) {
	classes, rows, _ = WaitsByStmtClassOn(context.Background(), m, ModelFacts(m), Filter{IncludeIdle: true})
	return classes, rows
}

// WaitsByStmtClassOn is WaitsByStmtClass over any Facts, for the waits in scope
// (f.Statement and f.Event are ignored; IncludeIdle false drops idle waits).
func WaitsByStmtClassOn(ctx context.Context, m *model.Model, src Facts, f Filter) (classes []string, rows []StmtClassWait, err error) {
	f.Statement, f.Event = nil, nil
	mt := f.Matcher()
	cls := newInterner[string]()
	classOf := make([]int, len(m.Events))
	for i := range m.Events {
		classOf[i] = int(cls.id(ClassOf(&m.Events[i])))
	}
	type key struct {
		s model.ID
		c int
	}
	acc := map[key]*StmtClassWait{}
	var order []*StmtClassWait
	err = src.EachWait(ctx, f.Scan(), func(w *model.Wait) bool {
		if w.Statement < 0 || w.Event < 0 || int(w.Event) >= len(classOf) || !mt.Wait(w) {
			return true
		}
		k := key{w.Statement, classOf[w.Event]}
		a := acc[k]
		if a == nil {
			a = &StmtClassWait{Statement: k.s, Class: k.c}
			acc[k] = a
			order = append(order, a)
		}
		a.Us += w.Ela
		return true
	})
	if err != nil {
		return nil, nil, err
	}
	rows = make([]StmtClassWait, len(order))
	for i, a := range order {
		rows[i] = *a
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Statement != rows[j].Statement {
			return rows[i].Statement < rows[j].Statement
		}
		return rows[i].Class < rows[j].Class
	})
	return cls.keys, rows, nil
}

// StmtEventWait is the top-waits row of a statement (derive.ts statementWaits).
type StmtEventWait struct {
	Event  model.ID `json:"event"`
	Us     int64    `json:"us"`
	Count  int64    `json:"count"`
	MaxUs  int64    `json:"maxUs"`
	Obj    int64    `json:"obj"`     // the object every wait named, else -1
	MaxLin int32    `json:"maxLine"` // trace line of the longest wait
	MaxCtx model.ID `json:"maxCtx"`  // context of that wait
}

// TopStmtWaits returns, for each statement in sids, its (at most) max events
// by wait time. Obj is the common obj# of all waits of the event (-1 when
// they differ or name none).
func TopStmtWaits(m *model.Model, sids []model.ID, max int) map[model.ID][]StmtEventWait {
	out, _ := TopStmtWaitsOn(context.Background(), ModelFacts(m), Filter{IncludeIdle: true}, sids, max)
	return out
}

// TopStmtWaitsOn is TopStmtWaits over any Facts, for the waits in scope (f.Statement and f.Event are ignored).
func TopStmtWaitsOn(ctx context.Context, src Facts, f Filter, sids []model.ID, max int) (map[model.ID][]StmtEventWait, error) {
	f.Statement, f.Event = nil, nil
	mt := f.Matcher()
	sc := f.Scan()
	sc.Statements = sids
	want := make(map[model.ID]bool, len(sids))
	for _, s := range sids {
		want[s] = true
	}
	type key struct{ s, e model.ID }
	type acc struct {
		StmtEventWait
		maxEla int64
		objSet bool
		obj    int64
		mixed  bool
	}
	byKey := map[key]*acc{}
	err := src.EachWait(ctx, sc, func(w *model.Wait) bool {
		if !want[w.Statement] || !mt.Wait(w) {
			return true
		}
		k := key{w.Statement, w.Event}
		a := byKey[k]
		if a == nil {
			a = &acc{StmtEventWait: StmtEventWait{Event: w.Event}, maxEla: -1}
			byKey[k] = a
		}
		a.Us += w.Ela
		a.Count++
		if w.Ela > a.MaxUs {
			a.MaxUs = w.Ela
		}
		if w.Ela > a.maxEla {
			a.maxEla = w.Ela
			a.MaxLin = w.Line
			a.MaxCtx = w.Context
		}
		if !a.objSet {
			a.objSet, a.obj = true, w.ObjID
		} else if a.obj != w.ObjID {
			a.mixed = true
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	out := make(map[model.ID][]StmtEventWait, len(sids))
	for k, a := range byKey {
		a.Obj = -1
		if !a.mixed && a.obj > 0 {
			a.Obj = a.obj
		}
		out[k.s] = append(out[k.s], a.StmtEventWait)
	}
	for s, l := range out {
		sort.Slice(l, func(i, j int) bool {
			if l[i].Us != l[j].Us {
				return l[i].Us > l[j].Us
			}
			return l[i].Event < l[j].Event
		})
		if len(l) > max {
			l = l[:max]
		}
		out[s] = l
	}
	return out, nil
}

// Interval is a [Start, End] range of tim values.
type Interval struct {
	Start int64 `json:"start"`
	End   int64 `json:"end"`
}

// StmtSpans returns, for each statement in sids, the time intervals its calls
// covered (tim-e .. tim), merged where they are at most gapUs apart.
func StmtSpans(m *model.Model, sids []model.ID, gapUs int64) map[model.ID][]Interval {
	out, _ := StmtSpansOn(context.Background(), ModelFacts(m), Filter{}, sids, gapUs)
	return out
}

// StmtSpansOn is StmtSpans over any Facts, for the calls in scope (f.Statement is ignored).
func StmtSpansOn(ctx context.Context, src Facts, f Filter, sids []model.ID, gapUs int64) (map[model.ID][]Interval, error) {
	f.Statement = nil
	mt := f.Matcher()
	sc := f.Scan()
	sc.Statements = sids
	want := make(map[model.ID]bool, len(sids))
	for _, s := range sids {
		want[s] = true
	}
	raw := map[model.ID][]Interval{}
	err := src.EachCall(ctx, sc, func(c *model.Call) bool {
		if c.Tim == 0 || !want[c.Statement] || !mt.Call(c) {
			return true
		}
		raw[c.Statement] = append(raw[c.Statement], Interval{c.Tim - c.E, c.Tim})
		return true
	})
	if err != nil {
		return nil, err
	}
	out := make(map[model.ID][]Interval, len(raw))
	for s, iv := range raw {
		sort.Slice(iv, func(a, b int) bool { return iv[a].Start < iv[b].Start })
		var merged []Interval
		for _, x := range iv {
			if n := len(merged); n > 0 && x.Start-merged[n-1].End <= gapUs {
				if x.End > merged[n-1].End {
					merged[n-1].End = x.End
				}
			} else {
				merged = append(merged, x)
			}
		}
		out[s] = merged
	}
	return out, nil
}

// Phase groups of a call, in the order used for ties and for PhaseSpan.Us.
const (
	PhaseParse = iota
	PhaseExec
	PhaseFetch
	PhaseClose
	PhaseOther // every other call kind (LOB, XCTEND, RPC, ...)
	NumPhases
)

// PhaseNames are the PhaseSpan.Kind strings, indexed by phase group.
var PhaseNames = [NumPhases]string{"parse", "exec", "fetch", "close", "other"}

// PhaseOf maps a call kind to its phase group.
func PhaseOf(k trace.CallKind) int {
	switch k {
	case trace.CallParse:
		return PhaseParse
	case trace.CallExec:
		return PhaseExec
	case trace.CallFetch:
		return PhaseFetch
	case trace.CallClose:
		return PhaseClose
	}
	return PhaseOther
}

// PhaseSpan is one stretch of a statement's wall-clock activity: the calls
// between Start and End, with the µs each phase group contributed and the
// dominant group as Kind.
type PhaseSpan struct {
	Start int64            `json:"start"`
	End   int64            `json:"end"`
	Kind  string           `json:"kind"`
	Us    [NumPhases]int64 `json:"us"` // elapsed µs per group: parse, exec, fetch, close, other
}

type phaseCall struct {
	start, end, e int64
	group         int
}

// dominant is the group with the most µs (ties: the earlier group); first when no call had any elapsed time.
func dominant(us *[NumPhases]int64, first int) int {
	best, bi := int64(0), first
	for g, v := range us {
		if v > best {
			best, bi = v, g
		}
	}
	return bi
}

// segmentPhases cuts one statement's calls into phase segments (the TS twin is
// statementPhases in web/src/lib/data/derive.ts; keep them identical). Calls,
// sorted by start, join the current segment when they begin at most gapUs after
// its end and either continue its dominant group, or the segment is still
// narrower than gapUs, or the call is shorter than gapUs. Segments therefore
// stay about gapUs wide (the count is bounded by ~2*span/gapUs) while long runs
// of one phase stay exact.
func segmentPhases(calls []phaseCall, gapUs int64) []PhaseSpan {
	sort.Slice(calls, func(a, b int) bool {
		x, y := calls[a], calls[b]
		if x.start != y.start {
			return x.start < y.start
		}
		if x.end != y.end {
			return x.end < y.end
		}
		return x.group < y.group
	})
	var out []PhaseSpan
	var cur PhaseSpan
	first := 0
	open := false
	flush := func() {
		cur.Kind = PhaseNames[dominant(&cur.Us, first)]
		out = append(out, cur)
	}
	for _, c := range calls {
		if open && c.start-cur.End <= gapUs &&
			(c.group == dominant(&cur.Us, first) || cur.End-cur.Start < gapUs || c.e < gapUs) {
			if c.end > cur.End {
				cur.End = c.end
			}
			cur.Us[c.group] += c.e
			continue
		}
		if open {
			flush()
		}
		cur = PhaseSpan{Start: c.start, End: c.end}
		cur.Us[c.group] = c.e
		first, open = c.group, true
	}
	if open {
		flush()
	}
	return out
}

// StmtPhasesOn is StmtSpansOn with phase segmentation (see segmentPhases): per
// statement, the stretches of its activity with the dominant call kind of each.
func StmtPhasesOn(ctx context.Context, src Facts, f Filter, sids []model.ID, gapUs int64) (map[model.ID][]PhaseSpan, error) {
	f.Statement = nil
	mt := f.Matcher()
	sc := f.Scan()
	sc.Statements = sids
	want := make(map[model.ID]bool, len(sids))
	for _, s := range sids {
		want[s] = true
	}
	raw := map[model.ID][]phaseCall{}
	err := src.EachCall(ctx, sc, func(c *model.Call) bool {
		if c.Tim == 0 || !want[c.Statement] || !mt.Call(c) {
			return true
		}
		raw[c.Statement] = append(raw[c.Statement], phaseCall{c.Tim - c.E, c.Tim, c.E, PhaseOf(c.Kind)})
		return true
	})
	if err != nil {
		return nil, err
	}
	out := make(map[model.ID][]PhaseSpan, len(raw))
	for s, calls := range raw {
		out[s] = segmentPhases(calls, gapUs)
	}
	return out, nil
}

// MaxWaitSpanTop is how many events a WaitSpan lists; the rest is folded into RestUs.
const MaxWaitSpanTop = 3

// WaitSpan is one stretch of a statement's waiting: the waits between Start and
// End (a WAIT line's tim is its end, so a wait covers [tim-ela, tim]), the event
// with the most time (Event) and the time of its top MaxWaitSpanTop events.
type WaitSpan struct {
	Start  int64      `json:"start"`
	End    int64      `json:"end"`
	Event  model.ID   `json:"event"`  // the dominant event (most µs; ties: the lower id; a segment of zero-elapsed waits: its first)
	Top    [][2]int64 `json:"top"`    // [event, µs] by µs descending (ties: lower id), at most MaxWaitSpanTop
	RestUs int64      `json:"restUs"` // µs of the other events
}

type waitCall struct {
	start, end, ela int64
	event           model.ID
}

// waitSeg is a WaitSpan under construction.
type waitSeg struct {
	start, end int64
	us         map[model.ID]int64
	dom        model.ID
	domUs      int64
}

func (g *waitSeg) add(w waitCall) {
	if w.end > g.end {
		g.end = w.end
	}
	v := g.us[w.event] + w.ela
	g.us[w.event] = v
	if v > g.domUs || (v == g.domUs && v > 0 && w.event < g.dom) {
		g.dom, g.domUs = w.event, v
	}
}

func (g *waitSeg) span() WaitSpan {
	type ev struct {
		id model.ID
		us int64
	}
	l := make([]ev, 0, len(g.us))
	for id, us := range g.us {
		l = append(l, ev{id, us})
	}
	sort.Slice(l, func(a, b int) bool {
		if l[a].us != l[b].us {
			return l[a].us > l[b].us
		}
		return l[a].id < l[b].id
	})
	ws := WaitSpan{Start: g.start, End: g.end, Event: g.dom, Top: [][2]int64{}}
	for k, e := range l {
		if k < MaxWaitSpanTop {
			ws.Top = append(ws.Top, [2]int64{int64(e.id), e.us})
		} else {
			ws.RestUs += e.us
		}
	}
	return ws
}

// segmentWaits cuts one statement's waits into segments (the TS twin is
// statementWaitSpans in web/src/lib/data/derive.ts; keep them identical), by
// the rule of segmentPhases with events instead of call groups: a wait, in
// start order, joins the current segment when it begins at most gapUs after
// its end and either has the segment's dominant event, or the segment is still
// narrower than gapUs, or the wait is shorter than gapUs.
func segmentWaits(waits []waitCall, gapUs int64) []WaitSpan {
	sort.Slice(waits, func(a, b int) bool {
		x, y := waits[a], waits[b]
		if x.start != y.start {
			return x.start < y.start
		}
		if x.end != y.end {
			return x.end < y.end
		}
		return x.event < y.event
	})
	var out []WaitSpan
	var cur *waitSeg
	for _, w := range waits {
		if cur != nil && w.start-cur.end <= gapUs && (w.event == cur.dom || cur.end-cur.start < gapUs || w.ela < gapUs) {
			cur.add(w)
			continue
		}
		if cur != nil {
			out = append(out, cur.span())
		}
		cur = &waitSeg{start: w.start, end: w.start, us: map[model.ID]int64{}, dom: w.event}
		cur.add(w)
	}
	if cur != nil {
		out = append(out, cur.span())
	}
	return out
}

// StmtWaitSpansOn is StmtSpansOn for waits: per statement, the stretches in
// which its waits (the attribution of TopStmtWaitsOn, idle waits only when
// f.IncludeIdle) happened, with the events they were on.
func StmtWaitSpansOn(ctx context.Context, src Facts, f Filter, sids []model.ID, gapUs int64) (map[model.ID][]WaitSpan, error) {
	f.Statement, f.Event = nil, nil
	mt := f.Matcher()
	sc := f.Scan()
	sc.Statements = sids
	want := make(map[model.ID]bool, len(sids))
	for _, s := range sids {
		want[s] = true
	}
	raw := map[model.ID][]waitCall{}
	err := src.EachWait(ctx, sc, func(w *model.Wait) bool {
		if w.Tim == 0 || !want[w.Statement] || !mt.Wait(w) {
			return true
		}
		raw[w.Statement] = append(raw[w.Statement], waitCall{w.Tim - w.Ela, w.Tim, w.Ela, w.Event})
		return true
	})
	if err != nil {
		return nil, err
	}
	out := make(map[model.ID][]WaitSpan, len(raw))
	for s, l := range raw {
		out[s] = segmentWaits(l, gapUs)
	}
	return out, nil
}

// CallPart sums the resources of the calls of one kind within an execution.
type CallPart struct {
	Calls int64 `json:"calls"`
	C     int64 `json:"c"`
	E     int64 `json:"e"`
	P     int64 `json:"p"`
	CR    int64 `json:"cr"`
	CU    int64 `json:"cu"`
	R     int64 `json:"r"`
}

func (p *CallPart) add(c *model.Call) {
	p.Calls++
	p.C += c.C
	p.E += c.E
	p.P += c.P
	p.CR += c.CR
	p.CU += c.CU
	p.R += c.R
}

// ExecDetail is one execution taken apart for the A/B comparison and the bind
// panel: call statistics per kind, waits per event and the bind set.
type ExecDetail struct {
	Cursor    model.ID   `json:"cursor"`
	ExecNo    int32      `json:"execNo"`
	Exec      model.ID   `json:"exec"` // call id of the EXEC
	Line      int32      `json:"line"`
	Ctx       model.ID   `json:"ctx"` // context of the EXEC (and of its BINDS)
	PLH       uint32     `json:"planHash"`
	Parse     CallPart   `json:"parse"`
	ExecPart  CallPart   `json:"execPart"`
	Fetch     CallPart   `json:"fetch"`
	Total     CallPart   `json:"total"`
	Waits     []WaitPart `json:"waits"`     // per event, over the parse, exec and fetch calls
	ExecWaits int64      `json:"execWaits"` // waits attached to the EXEC call itself
	BindSet   model.ID   `json:"bindSet"`
	BindLine  int        `json:"bindLine"`
}

// WaitPart is the wait time of one event within an execution.
type WaitPart struct {
	Event model.ID `json:"event"`
	Count int64    `json:"count"`
	Us    int64    `json:"us"`
}

// ExecutionDetail takes one execution apart (web/src/views/ExecCompare.tsx
// factsOf): the PARSE just before its EXEC on the same cursor, the EXEC and the
// FETCHes of the execution. ok is false when the statement has no such EXEC.
func ExecutionDetail(m *model.Model, sid, cursor model.ID, execNo int32) (d ExecDetail, ok bool) {
	d, ok, _ = ExecutionDetailOn(context.Background(), ModelFacts(m), sid, cursor, execNo)
	if ok && d.BindSet >= 0 && int(d.BindSet) < len(m.BindSets) {
		d.BindLine = m.BindSets[d.BindSet].Line
	}
	return d, ok
}

// ExecutionCallsOn returns the own calls of execution execNo of cursor in
// statement sid, in file order: the PARSE right before the EXEC (if any), the
// EXEC and its FETCHes. ok is false when the statement has no such EXEC.
func ExecutionCallsOn(ctx context.Context, src Facts, sid, cursor model.ID, execNo int32) (calls []model.Call, ok bool, err error) {
	// One pass over the calls of the statement in file order. Before the EXEC
	// only the latest call of the cursor matters (a PARSE right before the
	// EXEC belongs to it, anything else to the previous execution); after it
	// the calls of the cursor up to the next EXEC, CLOSE or PARSE.
	var prev model.Call
	havePrev, found := false, false
	err = src.EachCall(ctx, Scan{Statements: []model.ID{sid}}, func(c *model.Call) bool {
		if c.Statement != sid {
			return true
		}
		if !found {
			if c.Kind == trace.CallExec && c.Cursor == cursor && c.ExecNo == execNo {
				found = true
				if havePrev && prev.Kind == trace.CallParse {
					calls = append(calls, prev)
				}
				calls = append(calls, *c)
				return true
			}
			if c.Cursor == cursor {
				prev, havePrev = *c, true
			}
			return true
		}
		if c.Cursor != cursor {
			return true
		}
		if c.Kind != trace.CallFetch || c.ExecNo != execNo {
			if c.Kind == trace.CallExec || c.Kind == trace.CallClose || c.Kind == trace.CallParse {
				return false
			}
			return true
		}
		calls = append(calls, *c)
		return true
	})
	if err != nil || !found {
		return nil, false, err
	}
	return calls, true, nil
}

// ExecutionDetailOn is ExecutionDetail over any Facts. BindLine is left 0:
// bind sets are not part of Facts.
func ExecutionDetailOn(ctx context.Context, src Facts, sid, cursor model.ID, execNo int32) (d ExecDetail, ok bool, err error) {
	calls, found, err := ExecutionCallsOn(ctx, src, sid, cursor, execNo)
	if err != nil {
		return d, false, err
	}
	if !found {
		return d, false, nil
	}
	var ex model.Call
	picked := make([]model.ID, 0, len(calls)) // ascending
	for i := range calls {
		c := &calls[i]
		picked = append(picked, c.ID)
		switch c.Kind {
		case trace.CallParse:
			d.Parse.add(c)
		case trace.CallExec:
			d.ExecPart.add(c)
			ex = *c
		default:
			d.Fetch.add(c)
		}
		d.Total.add(c)
	}
	d.Cursor, d.ExecNo, d.Exec, d.Line, d.Ctx, d.PLH, d.BindSet = cursor, execNo, ex.ID, ex.Line, ex.Context, ex.PLH, ex.BindSet
	in := func(id model.ID) bool {
		i := sort.Search(len(picked), func(i int) bool { return picked[i] >= id })
		return i < len(picked) && picked[i] == id
	}
	byEvent := map[model.ID]*WaitPart{}
	err = src.EachWait(ctx, Scan{Statements: []model.ID{sid}}, func(w *model.Wait) bool {
		if w.Call < 0 || !in(w.Call) {
			return true
		}
		if w.Call == ex.ID {
			d.ExecWaits++
		}
		a := byEvent[w.Event]
		if a == nil {
			a = &WaitPart{Event: w.Event}
			byEvent[w.Event] = a
		}
		a.Count++
		a.Us += w.Ela
		return true
	})
	if err != nil {
		return d, false, err
	}
	for _, a := range byEvent {
		d.Waits = append(d.Waits, *a)
	}
	sort.Slice(d.Waits, func(i, j int) bool { return d.Waits[i].Event < d.Waits[j].Event })
	return d, true, nil
}
