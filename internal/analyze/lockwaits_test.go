package analyze

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

const lockSet = "../../testdata/sets/lock_episodes_big"

func lockWaits(t *testing.T, m *model.Model, f Filter, limit int) *LockWaits {
	t.Helper()
	r, err := LockWaitsOn(context.Background(), ModelFacts(m), f, EnqueueEvents(m.Events), limit)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// lockDecodes are name|mode values and what they decode to: the fixtures'
// TX mode 6, KO and PS, and the ones no fixture has: TM, a TX in mode 4, a p1
// above 2^31 (not two printable characters: the hex of the two bytes), one
// above 2^32 (only the low 32 bits count) and 0.
var lockDecodes = []lockDecode{
	{P1: 1415053318, Type: "TX", Mode: 6},     // 0x54580006: enq: TX - row lock contention
	{P1: 1415053316, Type: "TX", Mode: 4},     // 0x54580004: a TX in share mode (ITL, unique key)
	{P1: 1414332419, Type: "TM", Mode: 3},     // 0x544d0003: enq: TM - contention, row exclusive
	{P1: 1263468550, Type: "KO", Mode: 6},     // io_waits.trc
	{P1: 1347616774, Type: "PS", Mode: 6},     // parallel.trc
	{P1: 3562536966, Type: "0xd458", Mode: 6}, // 0xd4580006
	{P1: 5710020614, Type: "TX", Mode: 6},     // 0x1_5458_0006
	{P1: 0, Type: "0x0000", Mode: 0},
}

type lockDecode struct {
	P1   int64  `json:"p1"`
	Type string `json:"type"`
	Mode int    `json:"mode"`
}

func TestEnqueueOf(t *testing.T) {
	for _, d := range lockDecodes {
		if typ, mode := EnqueueOf(d.P1); typ != d.Type || mode != d.Mode {
			t.Errorf("EnqueueOf(%d) = %s, %d; want %s, %d", d.P1, typ, mode, d.Type, d.Mode)
		}
	}
}

// TestIsEnqueue: the parameter name decides, not the event's name.
func TestIsEnqueue(t *testing.T) {
	for _, c := range []struct {
		e    model.Event
		want bool
	}{
		{model.Event{Name: "enq: TX - row lock contention", P1Name: "name|mode", P2Name: "usn<<16 | slot", P3Name: "sequence"}, true},
		{model.Event{Name: "enqueue", P1Name: "name|mode", P2Name: "id1", P3Name: "id2"}, true},
		{model.Event{Name: "enq: of a release without names"}, false},
		{model.Event{Name: "latch: enqueue hash chains", P1Name: "address", P2Name: "number", P3Name: "why"}, false},
		{model.Event{Name: "db file sequential read", P1Name: "file#", P2Name: "block#", P3Name: "blocks"}, false},
	} {
		if got := IsEnqueue(&c.e); got != c.want {
			t.Errorf("%s: %v, want %v", c.e.Name, got, c.want)
		}
	}
}

// TestLockWaitsLockEpisodesBig: docs/PLAN-VIEWS-2.md § 2 "Queue".
func TestLockWaitsLockEpisodesBig(t *testing.T) {
	m, err := model.BuildFiles([]string{lockSet}, model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	r := lockWaits(t, m, all(), 20000)
	if r.Total != 123 || r.Us != 36443068 || r.Partial || len(r.Rows) != 123 {
		t.Fatalf("total %d us %d partial %v rows %d, want 123 waits of 36,443,068 µs", r.Total, r.Us, r.Partial, len(r.Rows))
	}
	type res struct{ id1, id2 int64 }
	sessions := map[res]map[string]bool{}
	us := map[res]int64{}
	var longest LockWait
	for i, w := range r.Rows {
		if w.Type != "TX" || w.Mode != 6 || m.Events[w.Event].Name != "enq: TX - row lock contention" {
			t.Fatalf("row %d: %s mode %d of %s, want TX mode 6", i, w.Type, w.Mode, m.Events[w.Event].Name)
		}
		if i > 0 && w.Tim-w.Ela < r.Rows[i-1].Tim-r.Rows[i-1].Ela {
			t.Fatalf("row %d starts before row %d", i, i-1)
		}
		k := res{w.ID1, w.ID2}
		if sessions[k] == nil {
			sessions[k] = map[string]bool{}
		}
		sessions[k][m.Contexts[w.Ctx].SessionID] = true
		us[k] += w.Ela
		if w.Ela > longest.Ela {
			longest = w
		}
	}
	queues, perDepth := 0, map[int]int{}
	for _, s := range sessions {
		perDepth[len(s)]++
		if len(s) >= 2 {
			queues++
		}
	}
	if len(sessions) != 42 || queues != 18 {
		t.Errorf("%d resources, %d with 2 or more waiting sessions; want 42 and 18", len(sessions), queues)
	}
	if want := map[int]int{1: 24, 2: 3, 3: 4, 5: 2, 6: 2, 7: 1, 8: 3, 9: 2, 10: 1}; !reflect.DeepEqual(perDepth, want) {
		t.Errorf("waiters per resource %v, want %v", perDepth, want)
	}
	tx := func(usn, slot, wrap int64) res { return res{usn<<16 | slot, wrap} }
	for _, c := range []struct {
		k        res
		sessions int
		us       int64
	}{{tx(9, 1, 26468), 10, 3305916}, {tx(5, 32, 25930), 9, 7525564}, {tx(4, 7, 22193), 9, 4745848}, {tx(10, 26, 21562), 8, 5339208}} {
		if len(sessions[c.k]) != c.sessions || us[c.k] != c.us {
			t.Errorf("TX %d.%d.%d: %d sessions, %d µs; want %d and %d", c.k.id1>>16, c.k.id1&0xffff, c.k.id2, len(sessions[c.k]), us[c.k], c.sessions, c.us)
		}
	}
	if longest.Ela != 1163376 || (res{longest.ID1, longest.ID2}) != tx(5, 32, 25930) {
		t.Errorf("longest wait %d µs on %d.%d, want 1,163,376 µs on TX 5.32.25930", longest.Ela, longest.ID1, longest.ID2)
	}

	// over the limit: the longest, still by start, with the totals of all
	p := lockWaits(t, m, all(), 10)
	if p.Total != 123 || p.Us != 36443068 || !p.Partial || len(p.Rows) != 10 {
		t.Fatalf("limit 10: total %d us %d partial %v rows %d", p.Total, p.Us, p.Partial, len(p.Rows))
	}
	byEla := append([]LockWait(nil), r.Rows...)
	sort.SliceStable(byEla, func(a, b int) bool { return byEla[a].Ela > byEla[b].Ela })
	shortest := byEla[9].Ela
	for i, w := range p.Rows {
		if w.Ela < shortest {
			t.Errorf("limit 10: row %d is %d µs, shorter than the 10th longest (%d)", i, w.Ela, shortest)
		}
		if i > 0 && w.Tim-w.Ela < p.Rows[i-1].Tim-p.Rows[i-1].Ela {
			t.Errorf("limit 10: row %d starts before row %d", i, i-1)
		}
	}

	// the scope narrows it: one session's waits, a window, the event filter on another event
	one := lockWaits(t, m, Filter{IncludeIdle: true, Contexts: []model.ID{longest.Ctx}}, 20000)
	if one.Total == 0 || one.Total >= 123 {
		t.Errorf("one context: %d waits", one.Total)
	}
	for _, w := range one.Rows {
		if w.Ctx != longest.Ctx {
			t.Errorf("one context: a wait of context %d", w.Ctx)
		}
	}
	win := lockWaits(t, m, Filter{IncludeIdle: true, StartTim: longest.Tim - longest.Ela, EndTim: longest.Tim}, 20000)
	if win.Total != 9 { // the nine waiters of TX 5.32.25930 overlap its longest wait
		t.Errorf("the window of the longest wait: %d waits, want 9", win.Total)
	}
}

// TestLockWaitsOtherFixtures: a single session's enqueue waits, and a trace without any.
func TestLockWaitsOtherFixtures(t *testing.T) {
	r := lockWaits(t, loadModel(t, "io_waits.trc"), all(), 20000)
	if r.Total != 3 || r.Us != 631705+2323426+1793 {
		t.Fatalf("io_waits.trc: %d enqueue waits, %d µs; want the 3 of enq: KO - fast object checkpoint", r.Total, r.Us)
	}
	for _, w := range r.Rows {
		if w.Type != "KO" || w.Mode != 6 || w.ID1 != 65604 || w.ID2 != 1 {
			t.Errorf("io_waits.trc: %+v, want KO mode 6 on 65604.1", w)
		}
	}
	if w := r.Rows[1]; w.Line != 263 || w.Obj != 108611 || w.Tim != 10807468202 || w.Ela != 2323426 {
		t.Errorf("io_waits.trc: the second wait is %+v", w)
	}
	if r := lockWaits(t, loadModel(t, "level_8.trc"), all(), 20000); r.Total != 0 || r.Rows == nil || len(r.Rows) != 0 {
		t.Errorf("level_8.trc: %+v, want no enqueue wait and an empty list", r)
	}
}

// ---- the shared case of the TS twin (web/src/lib/data/lockqueue.ts lockWaitsOf, enqueueOf) ----

var updateLockWaitsCase = flag.Bool("update-lockwaits-case", false, "rewrite web/src/lib/data/testdata/lockwaits-case.json from testdata/sets/lock_episodes_big")

const lockWaitsCasePath = "../../web/src/lib/data/testdata/lockwaits-case.json"

// lockWaitsCase is web/src/lib/data/testdata/lockwaits-case.json: the name|mode
// values with their decodes, an excerpt of the lock set in the document's
// shapes (events = doc.events, waits = doc.facts.waits columns) and the
// LockWaitsOn answers for some queries.
type lockWaitsCase struct {
	Comment string          `json:"_comment"`
	Decode  []lockDecode    `json:"decode"`
	Events  []model.Event   `json:"events"`
	Waits   ioMapCaseWaits  `json:"waits"`
	Cases   []lockWaitQuery `json:"cases"`
}

// lockWaitQuery is one question: limit, optional contexts and window [from, to] (0 = open).
type lockWaitQuery struct {
	Limit    int        `json:"limit"`
	From     int64      `json:"from,omitempty"`
	To       int64      `json:"to,omitempty"`
	Contexts []model.ID `json:"contexts,omitempty"`
	Expect   *LockWaits `json:"expect"`
}

func (q lockWaitQuery) filter() Filter {
	return Filter{StartTim: q.From, EndTim: q.To, Contexts: q.Contexts, IncludeIdle: true}
}

func (c *lockWaitsCase) model() *model.Model {
	return (&ioMapCase{Events: c.Events, Waits: c.Waits}).model()
}

// lockWaitsCaseOf cuts the case out of the lock set: every enqueue wait with
// the wait before and the wait after it in the trace (so waits that are not
// enqueue waits, idle ones among them, are part of it), the whole events
// table, and four queries: everything, the 10 longest (partial), a window
// that cuts the queue of TX 5.32.25930, and two sessions' waits at limit 5.
func lockWaitsCaseOf(t *testing.T) *lockWaitsCase {
	full, err := model.BuildFiles([]string{lockSet}, model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	enq := EnqueueEvents(full.Events)
	c := &lockWaitsCase{
		Comment: "Shared by internal/analyze/lockwaits_test.go (EnqueueOf, LockWaitsOn) and web/src/lib/data/lockqueue.test.ts (enqueueOf, lockWaitsOf). " +
			"Generated from testdata/sets/lock_episodes_big by `go test ./internal/analyze -run LockWaitsSharedCase -update-lockwaits-case`, do not edit: " +
			"decode = name|mode values (p1) and the lock type and mode they decode to; events = the set's doc.events, waits = the doc.facts.waits " +
			"columns of every enqueue wait with the wait before and after it (flags bit0 between, bit1 idle); each case is a query (limit, optional " +
			"contexts, window from/to with 0 = open) and the /api/locks/waits answer expected for it.",
		Decode: lockDecodes,
		Events: full.Events,
	}
	keep := map[int]bool{}
	var first *model.Wait
	for i := range full.Waits {
		if w := &full.Waits[i]; enq[w.Event] {
			keep[i] = true
			if i > 0 {
				keep[i-1] = true
			}
			if i+1 < len(full.Waits) {
				keep[i+1] = true
			}
			if first == nil || w.Ela > first.Ela {
				first = w
			}
		}
	}
	wc := &c.Waits
	ctxs := map[model.ID]bool{}
	for i := range full.Waits {
		if !keep[i] {
			continue
		}
		w := &full.Waits[i]
		var flags int64
		if w.Between {
			flags |= 1
		}
		if w.Idle {
			flags |= 2
		}
		for j, v := range []int64{int64(w.Line), int64(w.Cursor), int64(w.Statement), int64(w.Call), int64(w.Event), w.Ela,
			w.P1, w.P2, w.P3, w.ObjID, w.Tim, int64(w.Context), int64(w.Dep), flags} {
			col := wc.cols()[j].v
			*col = append(*col, v)
		}
		wc.N++
		if enq[w.Event] {
			ctxs[w.Context] = true
		}
	}
	var two []model.ID
	for id := range ctxs {
		two = append(two, id)
	}
	sort.Slice(two, func(a, b int) bool { return two[a] < two[b] })
	two = []model.ID{two[0], two[len(two)-1]}
	// first is the longest wait: 1,163,376 µs on TX 5.32.25930
	c.Cases = []lockWaitQuery{
		{Limit: 20000},
		{Limit: 10},
		{Limit: 20000, From: first.Tim - 1100000, To: first.Tim - 900000},
		{Limit: 5, Contexts: two},
	}
	m := c.model()
	for i := range c.Cases {
		c.Cases[i].Expect = lockWaits(t, m, c.Cases[i].filter(), c.Cases[i].Limit)
	}
	return c
}

// encode writes the case with one decode, table column, event or row per line.
func (c *lockWaitsCase) encode() []byte {
	js := func(v any) string {
		b, err := json.Marshal(v)
		if err != nil {
			panic(err)
		}
		return string(b)
	}
	sep := func(i, n int) string {
		if i < n-1 {
			return ","
		}
		return ""
	}
	var b bytes.Buffer
	fmt.Fprintf(&b, "{\n  \"_comment\": %s,\n  \"decode\": [\n", js(c.Comment))
	for i, d := range c.Decode {
		fmt.Fprintf(&b, "    %s%s\n", js(d), sep(i, len(c.Decode)))
	}
	b.WriteString("  ],\n  \"events\": [\n")
	for i, e := range c.Events {
		fmt.Fprintf(&b, "    %s%s\n", js(e), sep(i, len(c.Events)))
	}
	fmt.Fprintf(&b, "  ],\n  \"waits\": {\n    \"n\": %d,\n", c.Waits.N)
	cols := c.Waits.cols()
	for i, col := range cols {
		fmt.Fprintf(&b, "    %q: %s%s\n", col.name, js(*col.v), sep(i, len(cols)))
	}
	b.WriteString("  },\n  \"cases\": [\n")
	for i, q := range c.Cases {
		b.WriteString("    {\n")
		fmt.Fprintf(&b, "      \"limit\": %d,\n", q.Limit)
		if q.From != 0 {
			fmt.Fprintf(&b, "      \"from\": %d,\n", q.From)
		}
		if q.To != 0 {
			fmt.Fprintf(&b, "      \"to\": %d,\n", q.To)
		}
		if q.Contexts != nil {
			fmt.Fprintf(&b, "      \"contexts\": %s,\n", js(q.Contexts))
		}
		e := q.Expect
		fmt.Fprintf(&b, "      \"expect\": {\n        \"total\": %d,\n        \"us\": %d,\n        \"partial\": %v,\n        \"rows\": [\n", e.Total, e.Us, e.Partial)
		for j, r := range e.Rows {
			fmt.Fprintf(&b, "          %s%s\n", js(r), sep(j, len(e.Rows)))
		}
		fmt.Fprintf(&b, "        ]\n      }\n    }%s\n", sep(i, len(c.Cases)))
	}
	b.WriteString("  ]\n}\n")
	return b.Bytes()
}

// TestLockWaitsSharedCase: LockWaitsOn over the case's waits gives its
// answers, and the case is still the excerpt the lock set gives today.
func TestLockWaitsSharedCase(t *testing.T) {
	if *updateLockWaitsCase {
		if err := os.WriteFile(filepath.FromSlash(lockWaitsCasePath), lockWaitsCaseOf(t).encode(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(lockWaitsCasePath)
	if err != nil {
		t.Fatalf("%v (go test ./internal/analyze -run LockWaitsSharedCase -update-lockwaits-case)", err)
	}
	var c lockWaitsCase
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	for _, col := range c.Waits.cols() {
		if len(*col.v) != c.Waits.N {
			t.Fatalf("waits.%s has %d values, n is %d", col.name, len(*col.v), c.Waits.N)
		}
	}
	m := c.model()
	for i, q := range c.Cases {
		if got := lockWaits(t, m, q.filter(), q.Limit); !reflect.DeepEqual(got, q.Expect) {
			t.Errorf("case %d (%+v)\n got %+v\nwant %+v", i, q.filter(), got, q.Expect)
		}
	}
	// the excerpt holds every enqueue wait of the set, waits that are none, and the cases cut it as said
	enq, other := 0, 0
	for _, e := range c.Waits.Event {
		if IsEnqueue(&c.Events[e]) {
			enq++
		} else {
			other++
		}
	}
	if len(c.Cases) != 4 || enq != 123 || other == 0 || c.Cases[0].Expect.Total != 123 || c.Cases[0].Expect.Us != 36443068 || c.Cases[0].Expect.Partial {
		t.Fatalf("%d cases, %d enqueue waits and %d others, the first case %d waits: want the 123 of the set, unsampled", len(c.Cases), enq, other, c.Cases[0].Expect.Total)
	}
	if e := c.Cases[1].Expect; !e.Partial || len(e.Rows) != 10 || e.Total != 123 {
		t.Errorf("the second case: partial %v, %d rows of %d; want the 10 longest of 123", e.Partial, len(e.Rows), e.Total)
	}
	if e := c.Cases[2].Expect; e.Total == 0 || e.Total >= 123 || e.Partial {
		t.Errorf("the window case: %d waits", e.Total)
	}
	if e := c.Cases[3].Expect; !e.Partial || len(e.Rows) != 5 {
		t.Errorf("the contexts case: partial %v, %d rows", e.Partial, len(e.Rows))
	}
	if !reflect.DeepEqual(c.Decode, lockDecodes) {
		t.Errorf("%s: decode is not the test's table: go test ./internal/analyze -run LockWaitsSharedCase -update-lockwaits-case", lockWaitsCasePath)
	}
	if !reflect.DeepEqual(lockWaitsCaseOf(t), &c) {
		t.Errorf("%s is stale: go test ./internal/analyze -run LockWaitsSharedCase -update-lockwaits-case", lockWaitsCasePath)
	}
}
