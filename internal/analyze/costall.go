package analyze

import (
	"cmp"
	"fmt"
	"math"
	"math/bits"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"weak"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// Sessions stalled together: the co-stall rule (docs/DESIGN.md § Session lanes; the concept, its validation and the
// pre-registered lock-episode run in docs/viz-concepts/session-lanes, whose validate.py is the reference).
//
//   - Stall: a session's non-idle waits, and its calls' unaccounted time (self elapsed minus self CPU minus the call's
//     in-call waits) spread over the parts of the call's window that neither its waits nor its children cover. Kept per
//     1 ms bin of tim.
//   - Stalling stretch: the bins with stall whose surrounding window of CoStallWindowMs bins holds at least
//     CoStallShare of the window in stall; stretches closer than costallGap bins join.
//   - Co-stall: a stretch of time in which at least CoStallMinSessions sessions are in a stalling stretch.
//   - Chance test: each session's stretches rotated by a random offset within its own lifetime (its first to its last
//     row), CoStallRotations times. A co-stall is reported when the widest co-stall of a rotation is at least as wide
//     in fewer than CoStallGate rotations (a max statistic: under chance a whole set gets a reported co-stall in
//     about CoStallGate / CoStallRotations of runs).
//
// A session is a process of the set (SessionsOf); PX slaves attached to a coordinator are its work and left out. Each
// tim clock of a set is tested on its own (tims of two clocks do not compare). An aggregation-only build computes the
// result while it streams (Accumulator); a model holding its facts computes it on first use (CoStallsOf).

// RuleCoStall is the rule id of the co-stall finding.
const RuleCoStall = "sessions-stalled-together"

const (
	stallBin   = 1000 // µs
	costallGap = 2    // bins: stretches this close join
	chunkBits  = 12
	chunkLen   = 1 << chunkBits
	// costallWork bounds the chance test: stretch boundaries × rotations; above it the rotations (and the gate with
	// them) are scaled down, to no fewer than costallMinRotations.
	costallWork         = 400_000_000
	costallMinRotations = 100
	costallSeed         = 7
	unaccountedEv       = -1
)

// CoStalls is the co-stall rule's result over a set, per tim clock with at least CoStallMinSessions sessions.
type CoStalls struct {
	WindowMs    int64          `json:"windowMs"`
	Share       float64        `json:"share"`
	MinSessions int            `json:"minSessions"`
	Clocks      []CoStallClock `json:"clocks"`
}

// CoStallClock is the result of one tim clock.
type CoStallClock struct {
	Clock     int       `json:"clock"`     // FileEntry.Clock
	FirstTim  int64     `json:"firstTim"`  // tim (µs) of the first row of its sessions
	Sessions  int       `json:"sessions"`  // sessions with a row on this clock
	Stalling  int       `json:"stalling"`  // ... with a stalling stretch
	Rotations int       `json:"rotations"` // rotations of the chance test (fewer when the work bound scaled them down)
	Gate      int       `json:"gate"`      // a co-stall is reported when beaten in fewer rotations than this
	Ran       int       `json:"ran"`       // rotations run: the test stops once no co-stall can be reported
	At        []int64   `json:"at"`        // tim (µs) of each change of the number of sessions in a stalling stretch
	N         []int32   `json:"n"`         // that number from At[i] on
	Found     []CoStall `json:"found"`     // every co-stall, in time order
}

// CoStall is one stretch of time with at least MinSessions sessions stalling at once.
type CoStall struct {
	From     int64          `json:"from"`     // tim µs
	To       int64          `json:"to"`       // tim µs
	Sessions int            `json:"sessions"` // sessions with a stalling stretch within half a window of it
	Beaten   int            `json:"beaten"`   // rotations whose widest co-stall was at least as wide (counted up to the gate)
	Reported bool           `json:"reported"` // Beaten < Gate after every rotation
	StallUs  int64          `json:"stallUs"`  // stall of those sessions within half a window of it
	Causes   []CoStallCause `json:"causes"`   // that stall by event, most first (at most 3)
}

// CoStallCause is stall time of one event (-1: unaccounted call time). Each 1 ms bin of a session counts for the
// event that put the most stall into it.
type CoStallCause struct {
	Event model.ID `json:"event"`
	Us    int64    `json:"us"`
}

// ---- tracking stall while the calls and waits go by ----------------------------

type stallChunk struct {
	us  [chunkLen]int32 // stall µs in the bin
	ev  [chunkLen]int32 // the event of the bin's largest single contribution (unaccountedEv: unaccounted time)
	top [chunkLen]int32 // that contribution
}

type ctxStall struct {
	chunks map[int64]*stallChunk
	lo, hi int64 // lifetime in bins, [lo, hi)
	seen   bool
}

type tspan struct{ a, b int64 }

// stallTrack gathers the stall of every context: fed every wait (with whether it is inside its call), every
// recursive call with its parent, and every completed call after its waits and children.
type stallTrack struct {
	ctx    []ctxStall
	covers map[model.ID][]tspan // call -> its in-call waits and its children, until the call completes
}

func newStallTrack() *stallTrack { return &stallTrack{covers: map[model.ID][]tspan{}} }

func (t *stallTrack) at(ctx model.ID) *ctxStall {
	if ctx < 0 {
		return nil
	}
	for int(ctx) >= len(t.ctx) {
		t.ctx = append(t.ctx, ctxStall{})
	}
	return &t.ctx[ctx]
}

// live extends the context's lifetime by a row from `from` to `to` (µs).
func (s *ctxStall) live(from, to int64) {
	lo, hi := floorDiv(from, stallBin), floorDiv(to, stallBin)+1
	if !s.seen {
		s.lo, s.hi, s.seen = lo, hi, true
		return
	}
	s.lo, s.hi = min(s.lo, lo), max(s.hi, hi)
}

func (s *ctxStall) addBin(bin int64, v int64, ev int32) {
	if v <= 0 {
		return
	}
	if s.chunks == nil {
		s.chunks = map[int64]*stallChunk{}
	}
	k := bin >> chunkBits
	ch := s.chunks[k]
	if ch == nil {
		ch = &stallChunk{}
		s.chunks[k] = ch
	}
	i := bin & (chunkLen - 1)
	ch.us[i] += int32(v)
	if int32(v) > ch.top[i] || int32(v) == ch.top[i] && ev < ch.ev[i] { // a tie: the lower event, whatever the order of the rows
		ch.top[i], ch.ev[i] = int32(v), ev
	}
}

// spread adds the µs of [a, b) to the bins it covers, all of it (a wait).
func (s *ctxStall) spread(a, b int64, ev int32) {
	for x := a; x < b; {
		bin := floorDiv(x, stallBin)
		e := min(b, (bin+1)*stallBin)
		s.addBin(bin, e-x, ev)
		x = e
	}
}

// mulDiv is a*b/c without overflow (a, b, c >= 0, a*b/c < 2^63).
func mulDiv(a, b, c int64) int64 {
	hi, lo := bits.Mul64(uint64(a), uint64(b))
	q, _ := bits.Div64(hi, lo, uint64(c))
	return int64(q)
}

// wait takes a wait; inCall: it is inside the window of its call (not a between-call wait).
func (t *stallTrack) wait(w *model.Wait, call model.ID, inCall bool) {
	s := t.at(w.Context)
	if s == nil {
		return
	}
	s.live(w.Tim-w.Ela, w.Tim)
	if inCall && call != model.None && w.Ela > 0 {
		t.covers[call] = append(t.covers[call], tspan{w.Tim - w.Ela, w.Tim})
	}
	if !w.Idle && w.Ela > 0 {
		s.spread(w.Tim-w.Ela, w.Tim, int32(w.Event))
	}
}

// child takes a recursive call whose parent is known.
func (t *stallTrack) child(parent model.ID, tim, e int64, kind trace.CallKind) {
	if kind == trace.CallXctend || parent == model.None {
		return
	}
	t.covers[parent] = append(t.covers[parent], tspan{tim - e, tim})
}

// call takes a completed call: its waits and children are in covers.
func (t *stallTrack) call(c *model.Call) {
	cov := t.covers[c.ID]
	delete(t.covers, c.ID)
	s := t.at(c.Context)
	if s == nil {
		return
	}
	start, end := c.Tim-c.E, c.Tim
	s.live(start, end)
	if c.Kind == trace.CallXctend {
		return
	}
	un := c.SelfE - c.SelfC - c.WaitEla
	if un <= 0 || end <= start {
		return
	}
	parts := uncovered(start, end, cov)
	var free int64
	for _, p := range parts {
		free += p.b - p.a
	}
	if free <= 0 {
		return
	}
	// un spread over the free parts in proportion to their length, in whole µs: the bin of the free µs from
	// done to done+l gets un*(done+l)/free - un*done/free
	var done int64
	for _, p := range parts {
		for x := p.a; x < p.b; {
			bin := floorDiv(x, stallBin)
			e := min(p.b, (bin+1)*stallBin)
			v := mulDiv(un, done+e-x, free) - mulDiv(un, done, free)
			s.addBin(bin, v, unaccountedEv)
			done += e - x
			x = e
		}
	}
}

// uncovered returns the parts of [a, b) no span of cover covers.
func uncovered(a, b int64, cover []tspan) []tspan {
	slices.SortFunc(cover, func(x, y tspan) int { return cmp.Or(cmp.Compare(x.a, y.a), cmp.Compare(x.b, y.b)) })
	var parts []tspan
	cur := a
	for _, c := range cover {
		if c.a > cur {
			parts = append(parts, tspan{cur, min(c.a, b)})
		}
		cur = max(cur, c.b)
		if cur >= b {
			break
		}
	}
	if b > cur {
		parts = append(parts, tspan{cur, b})
	}
	return slices.DeleteFunc(parts, func(p tspan) bool { return p.b <= p.a })
}

// stallOfModel feeds the facts of a model that holds them.
func stallOfModel(m *model.Model) *stallTrack {
	t := newStallTrack()
	for i := range m.Waits {
		w := &m.Waits[i]
		t.wait(w, w.Call, w.Call != model.None && !w.Between)
	}
	for i := range m.Calls {
		c := &m.Calls[i]
		t.child(c.Parent, c.Tim, c.E, c.Kind)
	}
	for i := range m.Calls {
		t.call(&m.Calls[i])
	}
	return t
}

// ---- from stall to co-stalls -----------------------------------------------------

type session struct {
	lo, hi    int64   // lifetime, bins
	bins      []int64 // bins with stall, ascending
	us        []int64 // their stall
	ev        []int32 // their dominant event
	stretches []tspan // bins
}

// stallSessions merges the contexts' stall into sessions (SessionsOf, attached PX slaves left out), grouped by tim
// clock; sessions without a row are left out.
func stallSessions(m *model.Model, t *stallTrack) map[int][]*session {
	of, n := SessionsOf(m)
	type acc struct {
		bins   map[int64]*[2]int64 // bin -> us, and the dominant contribution as (top<<32 | ev+1)
		lo, hi int64
		seen   bool
		clock  int
	}
	ss := make([]*acc, n)
	for id := range m.Contexts {
		if id >= len(t.ctx) || !t.ctx[id].seen || m.PXChild(model.ID(id)) {
			continue
		}
		cs := &t.ctx[id]
		k := of[id]
		a := ss[k]
		if a == nil {
			a = &acc{bins: map[int64]*[2]int64{}, lo: cs.lo, hi: cs.hi}
			if fi := m.Contexts[id].FileIdx; fi >= 0 && fi < len(m.File.Files) {
				a.clock = m.File.Files[fi].Clock
			}
			ss[k] = a
		}
		a.lo, a.hi = min(a.lo, cs.lo), max(a.hi, cs.hi)
		a.seen = true
		for key, ch := range cs.chunks {
			for i := range chunkLen {
				if ch.us[i] == 0 {
					continue
				}
				bin := key<<chunkBits | int64(i)
				v := a.bins[bin]
				if v == nil {
					v = &[2]int64{}
					a.bins[bin] = v
				}
				v[0] += int64(ch.us[i])
				if top, ev := int64(ch.top[i]), int64(ch.ev[i]+1); top > v[1]>>32 || top == v[1]>>32 && ev < v[1]&0xffffffff {
					v[1] = top<<32 | ev
				}
			}
		}
	}
	out := map[int][]*session{}
	for _, a := range ss {
		if a == nil || !a.seen {
			continue
		}
		s := &session{lo: a.lo, hi: a.hi}
		s.bins = make([]int64, 0, len(a.bins))
		for b := range a.bins {
			s.bins = append(s.bins, b)
		}
		slices.Sort(s.bins)
		s.us, s.ev = make([]int64, len(s.bins)), make([]int32, len(s.bins))
		for i, b := range s.bins {
			v := a.bins[b]
			s.us[i], s.ev[i] = v[0], int32(v[1]&0xffffffff)-1
		}
		out[a.clock] = append(out[a.clock], s)
	}
	return out
}

// stretchesOf finds the session's stalling stretches: a bin with stall whose window [i-W/2, i-W/2+W) holds at
// least need µs of stall.
func (s *session) stretchesOf(w, need int64) {
	half := w / 2
	var sum int64
	l, r := 0, 0 // the bins in the window: [l, r)
	for i, bin := range s.bins {
		a, b := bin-half, bin-half+w
		for r < len(s.bins) && s.bins[r] < b {
			sum += s.us[r]
			r++
		}
		for l < r && s.bins[l] < a {
			sum -= s.us[l]
			l++
		}
		if s.us[i] <= 0 || sum < need {
			continue
		}
		if n := len(s.stretches); n > 0 && s.stretches[n-1].b >= bin-costallGap {
			s.stretches[n-1].b = bin + 1
		} else {
			s.stretches = append(s.stretches, tspan{bin, bin + 1})
		}
	}
}

type sweepEv struct {
	t int64
	d int8 // +1 start, -1 end
	s int32
}

// costalls sweeps the stretches of every session: the spans with at least k sessions in a stretch.
func costalls(per [][]tspan, k int, evs []sweepEv, inside []int32) ([]tspan, []sweepEv) {
	evs = evs[:0]
	for s, ss := range per {
		for _, x := range ss {
			evs = append(evs, sweepEv{x.a, 1, int32(s)}, sweepEv{x.b, -1, int32(s)})
		}
	}
	slices.SortFunc(evs, func(x, y sweepEv) int { return cmp.Or(cmp.Compare(x.t, y.t), cmp.Compare(x.d, y.d)) }) // ends first
	clear(inside)
	var res []tspan
	n, cur, open := 0, int64(0), false
	for _, e := range evs {
		if e.d > 0 {
			if inside[e.s] == 0 {
				n++
			}
			inside[e.s]++
		} else {
			inside[e.s]--
			if inside[e.s] == 0 {
				n--
			}
		}
		if n >= k && !open {
			cur, open = e.t, true
		} else if open && n < k {
			res = append(res, tspan{cur, e.t})
			open = false
		}
	}
	return res, evs
}

// splitmix64: the chance test's random numbers (fixed seed: the same set gives the same result).
type splitmix struct{ x uint64 }

func (r *splitmix) next() uint64 {
	r.x += 0x9e3779b97f4a7c15
	z := r.x
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}

func rotate(dst []tspan, ss []tspan, lo, hi, off int64) []tspan {
	L := max(1, hi-lo)
	for _, x := range ss {
		a2, b2 := lo+(x.a-lo+off)%L, lo+(x.b-lo+off)%L
		if b2 > a2 {
			dst = append(dst, tspan{a2, b2})
		} else {
			dst = append(dst, tspan{a2, hi}, tspan{lo, b2})
		}
	}
	return dst
}

// computeCoStalls runs the rule over the stall of a set.
func computeCoStalls(m *model.Model, t *stallTrack, th Thresholds) *CoStalls {
	out := &CoStalls{WindowMs: th.CoStallWindowMs, Share: th.CoStallShare, MinSessions: th.CoStallMinSessions, Clocks: []CoStallClock{}}
	k, w := th.CoStallMinSessions, th.CoStallWindowMs
	if k < 1 || w < 1 || th.CoStallRotations < 1 {
		return out
	}
	need := int64(math.Ceil(th.CoStallShare*float64(w)*stallBin - 1e-6))
	byClock := stallSessions(m, t)
	clocks := make([]int, 0, len(byClock))
	for c := range byClock {
		clocks = append(clocks, c)
	}
	slices.Sort(clocks)
	rng := splitmix{costallSeed}
	for _, clock := range clocks {
		ss := byClock[clock]
		if len(ss) < k {
			continue
		}
		first := ss[0].lo
		for _, s := range ss {
			first = min(first, s.lo)
		}
		cc := CoStallClock{Clock: clock, FirstTim: first * stallBin, Sessions: len(ss), Rotations: th.CoStallRotations, Gate: th.CoStallGate, At: []int64{}, N: []int32{}, Found: []CoStall{}}
		per := make([][]tspan, len(ss))
		bounds := 0
		for i, s := range ss {
			s.stretchesOf(w, need)
			per[i] = s.stretches
			bounds += 2 * len(s.stretches)
			if len(s.stretches) > 0 {
				cc.Stalling++
			}
		}
		// the strip: the number of sessions in a stretch over time
		var evs []sweepEv
		for s, x := range per {
			for _, y := range x {
				evs = append(evs, sweepEv{y.a, 1, int32(s)}, sweepEv{y.b, -1, int32(s)})
			}
		}
		sort.Slice(evs, func(i, j int) bool { return evs[i].t < evs[j].t })
		n := int32(0)
		for i, e := range evs {
			n += int32(e.d)
			if i+1 < len(evs) && evs[i+1].t == e.t {
				continue
			}
			if l := len(cc.N); l > 0 && cc.N[l-1] == n {
				continue
			}
			cc.At, cc.N = append(cc.At, e.t*stallBin), append(cc.N, n)
		}
		inside := make([]int32, len(ss))
		obs, evs := costalls(per, k, evs, inside)
		if len(obs) == 0 {
			out.Clocks = append(out.Clocks, cc)
			continue
		}
		if bounds > 0 && int64(bounds)*int64(cc.Rotations) > costallWork {
			r := max(costallMinRotations, int(costallWork/int64(bounds)))
			if r < cc.Rotations {
				cc.Gate = max(1, cc.Gate*r/cc.Rotations)
				cc.Rotations = r
			}
		}
		beat := make([]int, len(obs))
		left := len(obs)
		rot := make([][]tspan, len(ss))
		for r := 0; r < cc.Rotations && left > 0; r++ {
			for i, s := range ss {
				L := max(1, s.hi-s.lo)
				off := int64(rng.next() % uint64(L))
				rot[i] = rotate(rot[i][:0], per[i], s.lo, s.hi, off)
			}
			var got []tspan
			got, evs = costalls(rot, k, evs, inside)
			var widest int64
			for _, g := range got {
				widest = max(widest, g.b-g.a)
			}
			for i, o := range obs {
				if beat[i] < cc.Gate && widest >= o.b-o.a {
					beat[i]++
					if beat[i] == cc.Gate {
						left--
					}
				}
			}
			cc.Ran = r + 1
		}
		half := w / 2
		for i, o := range obs {
			x := CoStall{From: o.a * stallBin, To: o.b * stallBin, Beaten: beat[i], Reported: beat[i] < cc.Gate}
			lo, hi := o.a-half, o.b+half
			by := map[int32]int64{}
			for _, s := range ss {
				if !slices.ContainsFunc(s.stretches, func(y tspan) bool { return y.a < hi && y.b > lo }) {
					continue
				}
				x.Sessions++
				j, _ := slices.BinarySearch(s.bins, lo)
				for ; j < len(s.bins) && s.bins[j] < hi; j++ {
					by[s.ev[j]] += s.us[j]
					x.StallUs += s.us[j]
				}
			}
			for ev, us := range by {
				x.Causes = append(x.Causes, CoStallCause{Event: model.ID(ev), Us: us})
			}
			slices.SortFunc(x.Causes, func(a, b CoStallCause) int { return cmp.Or(cmp.Compare(b.Us, a.Us), cmp.Compare(a.Event, b.Event)) })
			if len(x.Causes) > 3 {
				x.Causes = x.Causes[:3]
			}
			cc.Found = append(cc.Found, x)
		}
		out.Clocks = append(out.Clocks, cc)
	}
	return out
}

// ---- the result of a model ------------------------------------------------------

type costallKey struct {
	m  weak.Pointer[model.Model]
	th [5]float64
}

var costallMemo sync.Map // costallKey -> *CoStalls

func costallThKey(th Thresholds) [5]float64 {
	return [5]float64{float64(th.CoStallWindowMs), th.CoStallShare, float64(th.CoStallMinSessions), float64(th.CoStallRotations), float64(th.CoStallGate)}
}

// CoStallsOf is the co-stall rule's result for the model: the one an aggregation-only build computed (with the
// thresholds it was built with), else computed from the model's calls and waits (once per model and thresholds);
// nil when the model has neither.
func CoStallsOf(m *model.Model, th Thresholds) *CoStalls {
	if a := AggOf(m); a != nil {
		return a.costall
	}
	if len(m.Calls) == 0 && len(m.Waits) == 0 {
		return nil
	}
	key := costallKey{weak.Make(m), costallThKey(th)}
	if v, ok := costallMemo.Load(key); ok {
		return v.(*CoStalls)
	}
	cs := computeCoStalls(m, stallOfModel(m), th)
	if _, loaded := costallMemo.LoadOrStore(key, cs); !loaded {
		runtime.AddCleanup(m, func(k costallKey) { costallMemo.Delete(k) }, key)
	}
	return cs
}

// ---- the finding -----------------------------------------------------------------

func (f *finder) coStalls() {
	cs := CoStallsOf(f.m, f.th)
	if cs == nil {
		return
	}
	for _, cc := range cs.Clocks {
		var rep []CoStall
		for _, x := range cc.Found {
			if x.Reported {
				rep = append(rep, x)
			}
		}
		if len(rep) == 0 {
			continue
		}
		base := cc.FirstTim
		widest := rep[0]
		var impact int64
		for _, x := range rep {
			impact += x.StallUs
			if x.To-x.From > widest.To-widest.From {
				widest = x
			}
		}
		times := "1 stretch"
		if len(rep) > 1 {
			times = fmt.Sprintf("%d stretches", len(rep))
		}
		clock := ""
		if len(cs.Clocks) > 1 {
			clock = fmt.Sprintf(" (tim clock %d)", cc.Clock)
		}
		x := Finding{Rule: RuleCoStall, Title: "Sessions stalled together", Statement: model.None, ImpactUs: impact,
			Severity: SeverityNotable,
			Summary: fmt.Sprintf("%s in which %d or more of %d sessions%s stalled at once lasted longer than the widest such stretch in at least %d of %d rotations of each session's stalls within its lifetime; the widest: %s, %d sessions, mostly %s",
				times, cs.MinSessions, cc.Sessions, clock, cc.Rotations-cc.Gate+1, cc.Rotations, fmtUs(widest.To-widest.From), widest.Sessions, f.causeName(widest))}
		for i, c := range rep {
			if i >= f.th.MaxEvidenceRows {
				break
			}
			parts := make([]string, 0, len(c.Causes))
			for _, k := range c.Causes {
				parts = append(parts, f.evName(k.Event)+" "+fmtUs(k.Us))
			}
			r := row(fmt.Sprintf("+%.3f s", float64(c.From-base)/1e6), // from the first row of the clock's sessions
				fmt.Sprintf("%s, %d sessions: %s; as wide in %d of %d rotations", fmtUs(c.To-c.From), c.Sessions, strings.Join(parts, ", "), c.Beaten, cc.Rotations))
			r.Us, r.FromTim, r.ToTim = c.To-c.From, c.From, c.To
			x.Evidence = append(x.Evidence, r)
		}
		f.add(x)
	}
}

func (f *finder) evName(ev model.ID) string {
	if ev == unaccountedEv {
		return "unaccounted time"
	}
	if ev >= 0 && int(ev) < len(f.m.Events) {
		return f.m.Events[ev].Name
	}
	return fmt.Sprintf("event %d", ev)
}

func (f *finder) causeName(c CoStall) string {
	if len(c.Causes) == 0 {
		return "no stall"
	}
	return f.evName(c.Causes[0].Event)
}
