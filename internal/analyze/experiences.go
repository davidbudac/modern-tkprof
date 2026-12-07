package analyze

import (
	"context"
	"sort"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

// User experiences ("islands", Method R's first step: scope the trace to one
// experience before profiling it; docs/DESIGN.md § User experiences).
//
// A session's trace is cut at its long idle stretches: an *ocean* is a stretch
// of at least ThinkUs in which the session runs no database call and waits for
// nothing but the client. With waits traced it is the between-call SQL*Net
// message from client wait (plus the µs of message to client), the rule of
// Method R's mrcrop island; it also cuts where waits were not traced (level 1)
// or tracing paused. An idle wait inside a call (a dblink's SQL*Net message
// from dblink, a PL/SQL sleep) is the call's time and never cuts (HANDOFF:
// in-call waits belong to the call); neither does a non-idle wait between
// calls (the log file sync of a commit), which is the database working.
// An *experience* is what lies between two oceans in one session: its calls,
// their waits and the short think time between them.
//
//   - Activity: every call with a clock, over [tim-e, tim] (an XCTEND, which
//     has no window of its own, over [tim, tim+e]: the log file sync after it),
//     and every wait that is not an idle-class wait between calls, over
//     [tim-ela, tim]. The think time (idle-class waits between calls) counts in
//     the experience it overlaps, as a window counts the rows that overlap it;
//     one in an ocean, before the first or after the last experience is in
//     none. (A think wait overlaps an experience only inside it, or when Oracle
//     records a wait inside another: a PGA memory operation during a PL/SQL
//     lock timer; one that overlaps two experiences counts in the first.)
//   - A session is analyze.SessionsOf's: the contexts of one server process in
//     one file chain (a chained file is one stream). PX slaves attached to a
//     coordinator in scope are left out (their time is the coordinator's, as in
//     ResponseOf); rows without a clock (tim=0) are skipped, so a trace without
//     timed statistics has none.
//   - Response of an experience = its span (start of the first call, clipped to
//     the file's first tim as ResponseOf clips a context, to the end of the
//     last call): the response time (ResponseOf) of the scope "window
//     [StartTim, EndTim] + the session's contexts" (Experience.Scope).
//
// Three paths compute it: ExperiencesOn scans the facts (the full model, the
// spill of serve -spill and the engine); an aggregation-only build feeds an
// ExperienceSink while it reads (Accumulator.WithExperiences) at one fixed
// threshold. The builder below takes calls and waits in any order a build or a
// scan delivers them: activity merges by time, waits wait at a session's tail
// until the activity around them is known.

// DefaultThinkUs is the default ocean: 1 s, Method R's default (mrcrop island --thinktime).
const DefaultThinkUs int64 = 1_000_000

// ExpStmt is a statement and its time in an experience.
type ExpStmt struct {
	Statement model.ID `json:"stmt"`
	Us        int64    `json:"us"`
}

// ExpEvent is a wait event and its time in an experience.
type ExpEvent struct {
	Event model.ID `json:"event"`
	Us    int64    `json:"us"`
	Count int64    `json:"count"`
}

// ExpComponent is the largest row of an experience's profile: CPU, a wait
// event or the unaccounted-for time (Kind cpu | wait | idle | unaccounted, as
// ProfileRow.Kind; Event is set for a wait).
type ExpComponent struct {
	Name  string   `json:"name"`
	Kind  string   `json:"kind"`
	Event model.ID `json:"event"`
	Us    int64    `json:"us"`
}

// Experience is one user experience of a session.
type Experience struct {
	ID      int      `json:"id"`      // 1.., in session then start order (stable for a trace set and a threshold)
	Session int      `json:"session"` // SessionsOf index
	Context model.ID `json:"context"` // the context of its first line (module, action)
	File    int      `json:"file"`    // input file of its first line
	// FirstLine and LastLine are the first and last trace lines of its calls and
	// waits, in File and LastFile (a session's chain can continue in another file).
	FirstLine   int   `json:"firstLine"`
	LastFile    int   `json:"lastFile"`
	LastLine    int   `json:"lastLine"`
	StartTim    int64 `json:"startTim"`
	EndTim      int64 `json:"endTim"`
	StartWallUs int64 `json:"startWallUs"` // 0 without a wall-clock anchor
	ResponseUs  int64 `json:"responseUs"`  // EndTim - StartTim
	// GapUs is the ocean before it (the think time since the session's previous
	// experience); 0 for the session's first.
	GapUs    int64 `json:"gapUs"`
	Calls    int64 `json:"calls"`    // every call, recursive ones included
	TopCalls int64 `json:"topCalls"` // top-level calls (no parent)
	CPUUs    int64 `json:"cpuUs"`    // Σ c of the top-level calls
	// WaitUs are the waits inside calls (whatever their class), IdleUs the
	// between-call waits (the short think time); the profile's waitUs / idleUs.
	WaitUs        int64        `json:"waitUs"`
	IdleUs        int64        `json:"idleUs"`
	UnaccountedUs int64        `json:"unaccountedUs"` // ResponseUs - CPU - waits - idle
	Entry         ExpStmt      `json:"entry"`         // the top-level statement with the most elapsed time: what the client ran (Statement None: none)
	Stmts         []ExpStmt    `json:"stmts"`         // the statements with the most self time, at most ExpTop
	Events        []ExpEvent   `json:"events"`        // the wait events with the most time, at most ExpTop
	Component     ExpComponent `json:"component"`
}

// ExpTop is how many statements and events an experience lists.
const ExpTop = 3

// ExpSession is a session of the experiences: its contexts are the scope of
// any of its experiences (with the PX slaves attached to them).
type ExpSession struct {
	Session    int        `json:"session"`
	Contexts   []model.ID `json:"contexts"`
	Count      int        `json:"count"`      // experiences
	ResponseUs int64      `json:"responseUs"` // Σ of their response times
}

// Experiences is the segmentation of a scope's sessions at one threshold.
type Experiences struct {
	ThinkUs    int64        `json:"thinkUs"`
	Count      int          `json:"count"`
	ResponseUs int64        `json:"responseUs"` // Σ experience response times
	Sessions   []ExpSession `json:"sessions"`   // the sessions with experiences, by session index
	List       []Experience `json:"list"`       // by id
}

// Scope is the filter of an experience: its window and its session's contexts.
func (x *Experiences) Scope(e *Experience) Filter {
	f := Filter{StartTim: e.StartTim, EndTim: e.EndTim, IncludeIdle: true}
	for i := range x.Sessions {
		if x.Sessions[i].Session == e.Session {
			f.Contexts = append([]model.ID(nil), x.Sessions[i].Contexts...)
		}
	}
	return f
}

// ByID returns experience id (nil if there is none).
func (x *Experiences) ByID(id int) *Experience {
	if x == nil || id < 1 || id > len(x.List) {
		return nil
	}
	return &x.List[id-1]
}

// Longest returns the indexes of the n longest experiences (response time
// desc, then id), n <= 0: all.
func (x *Experiences) Longest(n int) []int {
	idx := make([]int, len(x.List))
	for i := range idx {
		idx[i] = i
	}
	sort.SliceStable(idx, func(a, b int) bool { return x.List[idx[a]].ResponseUs > x.List[idx[b]].ResponseUs })
	if n > 0 && n < len(idx) {
		idx = idx[:n]
	}
	return idx
}

// ExperiencesOf is ExperiencesOn over the model's own facts; for an
// aggregation-only model, the experiences its build computed if they are of
// thinkUs, else nil.
func ExperiencesOf(m *model.Model, thinkUs int64) *Experiences {
	if m.Aggregate {
		if a, ok := m.Agg.(*Accumulator); ok && a.exp != nil && a.exp.z == thinkUs {
			return a.exp.result()
		}
		return nil
	}
	x, _ := ExperiencesOn(context.Background(), m, ModelFacts(m), Filter{}, thinkUs)
	return x
}

// ExperiencesOn segments the sessions of f's contexts (the window and the row
// selectors of f are ignored) at thinkUs, from the calls and waits of src.
func ExperiencesOn(ctx context.Context, m *model.Model, src Facts, f Filter, thinkUs int64) (*Experiences, error) {
	b := newExpBuilder(m, thinkUs, false)
	if f.NoContexts {
		return b.result(), nil
	}
	f = Filter{Contexts: f.Contexts}
	mt := f.Matcher()
	px := PXOut(m, f)
	b.skip = func(ctx model.ID) bool { return (mt.ctxs != nil && !mt.ctxs[ctx]) || px(ctx) }
	b.sel = mt.ctxs
	err := src.EachCall(ctx, f.Scan(), func(c *model.Call) bool {
		b.call(c, c.Parent == model.None)
		return true
	})
	if err != nil {
		return nil, err
	}
	err = src.EachWait(ctx, f.Scan(), func(w *model.Wait) bool {
		b.wait(w)
		return true
	})
	if err != nil {
		return nil, err
	}
	return b.result(), nil
}

// ---- the builder ----------------------------------------------------------------

type expEv struct {
	ev    model.ID
	us, n int64
}

// expAcc is an experience while it is built.
type expAcc struct {
	start, end int64 // activity: first call start .. last call end

	first, last  lineAt // first and last trace line of its rows
	firstCtx     model.ID
	calls, top   int64
	cpu          int64
	wait, idle   int64
	stmts, entry map[model.ID]int64 // self elapsed, top-level elapsed by statement (nil once sealed)
	tStmts       []ExpStmt          // sealed: the top of stmts
	tEntry       ExpStmt            // sealed: the top of entry
	events       []expEv
	sealed       bool
}

type lineAt struct{ file, line int32 }

func (a lineAt) less(b lineAt) bool { return a.file < b.file || (a.file == b.file && a.line < b.line) }

type expPend struct {
	from, to int64 // the wait's clock
	ctx      model.ID
	line     lineAt
	ev       model.ID
	ela      int64
	idle     bool // between calls: think time
}

type expSession struct {
	list   []*expAcc // by start; consecutive ones are at least z apart
	sealed int       // list[:sealed] are sealed
	pend   []expPend // waits after the last experience's end, until more activity shows where they belong
	// think time that overlaps no experience yet: activity that comes later
	// (a non-idle wait the scan of the waits reaches after it, or in a build
	// another context of the session) may still reach it; placed for good by
	// result. Mostly the oceans' own waits: about one per experience.
	keep []expPend
	// seal: experiences far behind the newest keep only their tops (the
	// streaming build, where a trace can hold millions; a scan keeps them all,
	// so its numbers do not depend on the order it reads the rows in)
	seal bool
}

type expBuilder struct {
	m    *model.Model
	z    int64
	of   []int32             // session of every context (SessionsOf); nil: byCtx
	sess []*expSession       // by session, or (byCtx) by context
	skip func(model.ID) bool // context left out (nil: none)
	sel  map[model.ID]bool   // the scope's contexts (nil: all), for ExpSession.Contexts
	// byCtx: the contexts are still being read (an aggregation-only build), so
	// the sessions are not known yet: each context is segmented on its own and
	// result regroups them by session (an experience across a context change
	// merges there).
	byCtx bool
}

func newExpBuilder(m *model.Model, z int64, byCtx bool) *expBuilder {
	if z < 1 {
		z = 1
	}
	b := &expBuilder{m: m, z: z, byCtx: byCtx}
	if !byCtx {
		of, n := SessionsOf(m)
		b.of, b.sess = of, make([]*expSession, n)
	}
	return b
}

func (b *expBuilder) session(ctx model.ID) *expSession {
	if ctx < 0 || int(ctx) >= len(b.m.Contexts) {
		return nil
	}
	if b.skip != nil && b.skip(ctx) {
		return nil
	}
	k := int(ctx)
	if !b.byCtx {
		if k >= len(b.of) {
			return nil
		}
		k = int(b.of[ctx])
	}
	for len(b.sess) <= k {
		b.sess = append(b.sess, nil)
	}
	s := b.sess[k]
	if s == nil {
		s = &expSession{seal: b.byCtx}
		b.sess[k] = s
	}
	return s
}

func (b *expBuilder) lineOf(ctx model.ID, line int32) lineAt {
	return lineAt{file: int32(b.m.Contexts[ctx].FileIdx), line: line}
}

// call takes a call; top: it has no parent (a top-level call, or an orphan).
func (b *expBuilder) call(c *model.Call, top bool) {
	if c.Tim == 0 {
		return
	}
	s := b.session(c.Context)
	if s == nil {
		return
	}
	from, to := c.Tim-c.E, c.Tim
	if c.Synthetic {
		from, to = c.Tim, c.Tim+c.E
	}
	k := s.insert(from, to, b.z)
	e := s.list[k]
	e.note(b.lineOf(c.Context, c.Line), c.Context)
	e.calls++
	e.addStmt(c.Statement, c.SelfE)
	if top {
		e.addTop(c.Statement, c.E, c.C)
	}
	s.trim(k)
	s.settle()
}

// expOpen is how many experiences of a session keep their statement maps in
// the streaming build: older ones keep only their tops (seal). Activity reaches back only as far as
// a late recursive call's parent or a wait folded at its cursor's next call, so
// a sealed experience is final in practice; if one merges after all, its
// statement totals are those of its tops.
const expOpen = 1024

// trim seals the experiences more than expOpen before index k.
func (s *expSession) trim(k int) {
	if !s.seal {
		return
	}
	for ; s.sealed < k-expOpen; s.sealed++ {
		s.list[s.sealed].seal()
	}
}

// orphan makes a recursive call whose parent never came top level (the
// aggregation-only build tells it apart only at the end: Sink.Child, nil).
func (b *expBuilder) orphan(ch *model.ChildRec) {
	if ch.Tim == 0 {
		return
	}
	s := b.session(ch.Context)
	if s == nil {
		return
	}
	if e := s.at(ch.Tim); e != nil {
		e.addTop(b.m.Cursors[ch.Cursor].Statement, ch.E, ch.C)
	}
}

// wait takes a wait. An idle-class wait between calls is think time: it counts
// in the experience it overlaps, or in none (an ocean); any other wait (inside
// a call, or work between calls such as the log file sync of a commit) is
// activity like a call.
func (b *expBuilder) wait(w *model.Wait) {
	if w.Tim == 0 {
		return
	}
	s := b.session(w.Context)
	if s == nil {
		return
	}
	p := expPend{from: w.Tim - w.Ela, to: w.Tim, ctx: w.Context, line: b.lineOf(w.Context, w.Line), ev: w.Event, ela: w.Ela, idle: w.Between}
	if !(w.Between && w.Idle) {
		k := s.insert(p.from, p.to, b.z)
		s.add(s.list[k], p)
		s.trim(k)
		s.settle()
		return
	}
	if n := len(s.list); n == 0 || p.from > s.list[n-1].end {
		s.pend = append(s.pend, p)
		return
	}
	s.place(p)
}

// insert adds activity [from, to] and returns the index of its experience:
// every experience less than z away from it merges with it.
func (s *expSession) insert(from, to, z int64) int {
	n := len(s.list)
	if n > 0 { // fast path: at or after the last one
		if l := s.list[n-1]; from >= l.start && from-l.end < z {
			if to > l.end {
				l.end = to
			}
			return n - 1
		} else if from-l.end >= z {
			s.list = append(s.list, &expAcc{start: from, end: to, firstCtx: model.None})
			return n
		}
	}
	i := sort.Search(n, func(k int) bool { return s.list[k].end > from-z })
	j := sort.Search(n, func(k int) bool { return s.list[k].start >= to+z }) - 1
	if i > j {
		e := &expAcc{start: from, end: to, firstCtx: model.None}
		s.list = append(s.list, nil)
		copy(s.list[i+1:], s.list[i:])
		s.list[i] = e
		s.sealed = min(s.sealed, i)
		return i
	}
	e := s.list[i]
	e.start = min(e.start, from)
	e.end = max(e.end, to)
	for k := i + 1; k <= j; k++ {
		e.merge(s.list[k])
	}
	if j > i {
		s.list = append(s.list[:i+1], s.list[j+1:]...)
	}
	s.sealed = min(s.sealed, i)
	return i
}

// insertAcc adds a whole experience (byCtx regrouping): the ones less than z
// away from it merge with it.
func (s *expSession) insertAcc(a *expAcc, z int64) {
	n := len(s.list)
	i := sort.Search(n, func(k int) bool { return s.list[k].end > a.start-z })
	j := sort.Search(n, func(k int) bool { return s.list[k].start >= a.end+z }) - 1
	if i > j {
		s.list = append(s.list, nil)
		copy(s.list[i+1:], s.list[i:])
		s.list[i] = a
		return
	}
	e := s.list[i]
	e.merge(a)
	for k := i + 1; k <= j; k++ {
		e.merge(s.list[k])
	}
	s.list = append(s.list[:i+1], s.list[j+1:]...)
}

// at is the experience whose span holds tim (nil: none).
func (s *expSession) at(tim int64) *expAcc { return s.over(tim, tim) }

// over is the first experience whose span overlaps [from, to] (nil: none).
func (s *expSession) over(from, to int64) *expAcc {
	k := sort.Search(len(s.list), func(k int) bool { return s.list[k].end >= from })
	if k < len(s.list) && s.list[k].start <= to {
		return s.list[k]
	}
	return nil
}

// settle places the waits that the activity now reaches.
func (s *expSession) settle() {
	if len(s.pend) == 0 {
		return
	}
	end := s.list[len(s.list)-1].end
	keep := s.pend[:0]
	for _, p := range s.pend {
		if p.from > end {
			keep = append(keep, p)
			continue
		}
		s.place(p)
	}
	s.pend = keep
}

func (s *expSession) place(p expPend) {
	if e := s.over(p.from, p.to); e != nil {
		s.add(e, p)
	} else {
		s.keep = append(s.keep, p)
	}
}

// final places the think time still unplaced: in an ocean, before the first
// or after the last experience it is in none.
func (s *expSession) final() {
	keep := s.keep
	s.keep = nil
	for _, p := range keep {
		if e := s.over(p.from, p.to); e != nil {
			s.add(e, p)
		}
	}
}

// add counts wait p in experience e.
func (s *expSession) add(e *expAcc, p expPend) {
	e.note(p.line, p.ctx)
	if p.idle {
		e.idle += p.ela
	} else {
		e.wait += p.ela
	}
	for i := range e.events {
		if e.events[i].ev == p.ev {
			e.events[i].us += p.ela
			e.events[i].n++
			return
		}
	}
	e.events = append(e.events, expEv{ev: p.ev, us: p.ela, n: 1})
}

func (e *expAcc) note(at lineAt, ctx model.ID) {
	if e.firstCtx == model.None || at.less(e.first) {
		e.first, e.firstCtx = at, ctx
	}
	if e.last.less(at) {
		e.last = at
	}
}

func (e *expAcc) addStmt(sid model.ID, us int64) {
	if sid == model.None {
		return
	}
	if e.sealed {
		e.unseal()
	}
	if e.stmts == nil {
		e.stmts = map[model.ID]int64{}
	}
	e.stmts[sid] += us
}

func (e *expAcc) addTop(sid model.ID, ela, cpu int64) {
	e.top++
	e.cpu += cpu
	if sid == model.None {
		return
	}
	if e.sealed {
		e.unseal()
	}
	if e.entry == nil {
		e.entry = map[model.ID]int64{}
	}
	e.entry[sid] += ela
}

// seal keeps only the top statements of a final experience.
func (e *expAcc) seal() {
	if e.sealed {
		return
	}
	e.tStmts = topStmts(e.stmts, ExpTop)
	if t := topStmts(e.entry, 1); len(t) > 0 {
		e.tEntry = t[0]
	} else {
		e.tEntry = ExpStmt{Statement: model.None}
	}
	e.stmts, e.entry, e.sealed = nil, nil, true
}

// unseal turns a sealed experience back into maps (only when activity reaches
// one after all: the statement totals are then those of its tops).
func (e *expAcc) unseal() {
	e.stmts, e.entry = map[model.ID]int64{}, map[model.ID]int64{}
	for _, t := range e.tStmts {
		e.stmts[t.Statement] += t.Us
	}
	if e.tEntry.Statement != model.None {
		e.entry[e.tEntry.Statement] += e.tEntry.Us
	}
	e.tStmts, e.sealed = nil, false
}

func (e *expAcc) merge(o *expAcc) {
	e.start = min(e.start, o.start)
	e.end = max(e.end, o.end)
	if o.firstCtx != model.None {
		e.note(o.first, o.firstCtx)
		e.note(o.last, o.firstCtx)
	}
	e.calls += o.calls
	e.top += o.top
	e.cpu += o.cpu
	e.wait += o.wait
	e.idle += o.idle
	if e.sealed {
		e.unseal()
	}
	if o.sealed {
		o.unseal()
	}
	for sid, us := range o.stmts {
		e.addStmt(sid, us)
	}
	for sid, us := range o.entry {
		if e.entry == nil {
			e.entry = map[model.ID]int64{}
		}
		e.entry[sid] += us
	}
	for _, x := range o.events {
		found := false
		for i := range e.events {
			if e.events[i].ev == x.ev {
				e.events[i].us += x.us
				e.events[i].n += x.n
				found = true
				break
			}
		}
		if !found {
			e.events = append(e.events, x)
		}
	}
}

// topStmts is the n statements of the largest time (then lowest id).
func topStmts(by map[model.ID]int64, n int) []ExpStmt {
	out := make([]ExpStmt, 0, len(by))
	for sid, us := range by {
		out = append(out, ExpStmt{Statement: sid, Us: us})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Us != out[j].Us {
			return out[i].Us > out[j].Us
		}
		return out[i].Statement < out[j].Statement
	})
	if len(out) > n {
		out = out[:n]
	}
	return out
}

// result finishes the segmentation: the waits still at a session's tail are
// after its last experience (the closing think time) and in none.
func (b *expBuilder) result() *Experiences {
	m := b.m
	x := &Experiences{ThinkUs: b.z, List: []Experience{}, Sessions: []ExpSession{}}
	of, n := SessionsOf(m)
	if b.byCtx {
		b.regroup(of, n)
	}
	ctxsOf := make([][]model.ID, n)
	for i := range m.Contexts {
		id := model.ID(i)
		if b.sel != nil && !b.sel[id] && !(m.PXChild(id) && b.sel[m.Contexts[i].Parent]) {
			continue
		}
		s := of[i]
		if m.PXChild(id) { // with its coordinator's session
			if p := m.Contexts[i].Parent; p >= 0 && int(p) < len(of) {
				s = of[p]
			}
		}
		ctxsOf[s] = append(ctxsOf[s], id)
	}
	for si, s := range b.sess {
		if s == nil || len(s.list) == 0 || si >= n {
			continue
		}
		s.final()
		es := ExpSession{Session: si, Contexts: ctxsOf[si]}
		var prevEnd int64
		for k, a := range s.list {
			if a.firstCtx == model.None {
				continue
			}
			a.seal()
			e := Experience{
				ID: len(x.List) + 1, Session: si, Context: a.firstCtx,
				File: int(a.first.file), FirstLine: int(a.first.line), LastFile: int(a.last.file), LastLine: int(a.last.line),
				StartTim: a.start, EndTim: a.end,
				Calls: a.calls, TopCalls: a.top, CPUUs: a.cpu, WaitUs: a.wait, IdleUs: a.idle,
				Entry: a.tEntry, Stmts: a.tStmts,
			}
			if fi := m.Contexts[a.firstCtx].FileIdx; fi >= 0 && fi < len(m.File.Files) {
				if f := &m.File.Files[fi]; f.FirstTim > 0 && e.StartTim < f.FirstTim && f.FirstTim <= e.EndTim {
					e.StartTim = f.FirstTim // a call that started before the file: as ResponseOf clips a context
				}
			}
			e.ResponseUs = e.EndTim - e.StartTim
			if k > 0 && prevEnd > 0 {
				e.GapUs = e.StartTim - prevEnd
			}
			prevEnd = e.EndTim
			e.StartWallUs = m.WallOf(e.StartTim)
			e.UnaccountedUs = e.ResponseUs - e.CPUUs - e.WaitUs - e.IdleUs
			evs := append([]expEv(nil), a.events...)
			sort.Slice(evs, func(i, j int) bool {
				if evs[i].us != evs[j].us {
					return evs[i].us > evs[j].us
				}
				return evs[i].ev < evs[j].ev
			})
			e.Component = ExpComponent{Name: "CPU", Kind: "cpu", Event: model.None, Us: e.CPUUs}
			if len(evs) > 0 && evs[0].us > e.Component.Us {
				ev := &m.Events[evs[0].ev]
				kind := "wait"
				if ev.Idle {
					kind = "idle"
				}
				e.Component = ExpComponent{Name: ev.Name, Kind: kind, Event: evs[0].ev, Us: evs[0].us}
			}
			if e.UnaccountedUs > e.Component.Us {
				e.Component = ExpComponent{Name: "unaccounted-for", Kind: "unaccounted", Event: model.None, Us: e.UnaccountedUs}
			}
			if len(evs) > ExpTop {
				evs = evs[:ExpTop]
			}
			e.Events = make([]ExpEvent, len(evs))
			for i, v := range evs {
				e.Events[i] = ExpEvent{Event: v.ev, Us: v.us, Count: v.n}
			}
			if e.Stmts == nil {
				e.Stmts = []ExpStmt{}
			}
			x.List = append(x.List, e)
			x.ResponseUs += e.ResponseUs
			es.Count++
			es.ResponseUs += e.ResponseUs
		}
		if es.Count > 0 {
			x.Sessions = append(x.Sessions, es)
		}
	}
	x.Count = len(x.List)
	return x
}

// regroup turns the per-context segmentation of a build into per-session
// lists: the experiences of a session's contexts merge where they are less
// than z apart (a module change inside an experience), and the waits left at a
// context's tail find their place in the session. PX slaves attached to a
// coordinator are left out: the build learns of them only at its end.
func (b *expBuilder) regroup(of []int32, n int) {
	out := make([]*expSession, n)
	for ctx, s := range b.sess {
		if s == nil || ctx >= len(of) || b.m.PXChild(model.ID(ctx)) {
			continue
		}
		t := out[of[ctx]]
		if t == nil {
			t = &expSession{}
			out[of[ctx]] = t
		}
		for _, a := range s.list {
			t.insertAcc(a, b.z)
		}
		t.pend = append(t.pend, s.pend...)
		t.keep = append(t.keep, s.keep...)
	}
	for _, t := range out {
		if t != nil && len(t.list) > 0 {
			t.settle()
		}
	}
	b.sess, b.byCtx = out, false
}

// ---- the aggregation-only build ---------------------------------------------------

// expSink is the segmentation an Accumulator does while the trace is read
// (WithExperiences).
type expSink struct {
	*expBuilder
	res *Experiences
}

// WithExperiences makes the accumulator segment the sessions at thinkUs while
// the trace is read (ExperiencesOf answers from it): the aggregation-only
// build keeps no facts to scan afterwards. Call before the build.
func (a *Accumulator) WithExperiences(thinkUs int64) *Accumulator {
	a.exp = &expSink{expBuilder: newExpBuilder(a.m, thinkUs, true)}
	return a
}

func (x *expSink) result() *Experiences {
	if x.res == nil {
		x.res = x.expBuilder.result()
	}
	return x.res
}
