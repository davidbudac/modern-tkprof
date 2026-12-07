package model

import (
	"math"
	"math/rand"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/deepcopy"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// recSink records the Child calls of a drain.
type recSink struct {
	nopSink
	got    []ChildRec
	parent []*Call
}

func (s *recSink) Child(ch *ChildRec, p *Call) {
	s.got = append(s.got, *ch)
	s.parent = append(s.parent, p)
}

func randChild(r *rand.Rand, prev ChildRec) ChildRec {
	pick := func(vals ...int64) int64 { return vals[r.Intn(len(vals))] }
	c := ChildRec{
		ID:      prev.ID + 1,
		Cursor:  prev.Cursor,
		Context: prev.Context,
		Tim:     prev.Tim + r.Int63n(200),
		E:       r.Int63n(100),
		C:       r.Int63n(100),
		R:       r.Int63n(2),
		Kind:    trace.CallKind(r.Intn(int(trace.CallXctend) + 1)),
	}
	switch r.Intn(10) { // the unusual cases
	case 0:
		c.ID = ID(pick(0, -1, math.MaxInt32, math.MinInt32, int64(prev.ID)-5, int64(prev.ID)+1000))
	case 1:
		c.Cursor, c.Context = ID(r.Int31()), ID(pick(-1, 0, math.MaxInt32))
	case 2:
		c.Tim = pick(0, -1, math.MaxInt64, math.MinInt64, prev.Tim-1e9)
	case 3:
		c.E, c.C, c.R = pick(-1, math.MaxInt64, math.MinInt64), pick(-7, 1<<40), pick(math.MinInt64, 1<<62)
	case 4:
		c.Kind = trace.CallKind(pick(31, 32, 200, 255))
	}
	return c
}

func TestChildQueueRoundTrip(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	var q childQueue
	parent := &Call{ID: 7}
	for round, n := range []int{0, 1, 3, 70000, 5, 20000} { // 70000 records span several chunks
		var want []ChildRec
		var prev ChildRec
		for i := 0; i < n; i++ {
			c := randChild(r, prev)
			want = append(want, c)
			q.push(&c)
			prev = c
		}
		if q.n != n {
			t.Fatalf("round %d: n %d, want %d", round, q.n, n)
		}
		// a deep copy (a live snapshot) drains the same records
		cp := deepcopy.Of(&q)
		var s, sc recSink
		cp.drain(&sc, nil)
		q.drain(&s, parent)
		if len(s.got) != n || len(sc.got) != n {
			t.Fatalf("round %d: drained %d / copy %d, want %d", round, len(s.got), len(sc.got), n)
		}
		for i := range want {
			if s.got[i] != want[i] || sc.got[i] != want[i] {
				t.Fatalf("round %d rec %d: got %+v / copy %+v, want %+v", round, i, s.got[i], sc.got[i], want[i])
			}
			if s.parent[i] != parent || sc.parent[i] != nil {
				t.Fatalf("round %d rec %d: wrong parent", round, i)
			}
		}
		if q.n != 0 || len(q.chunks) > 1 {
			t.Fatalf("round %d: not reset: n %d, %d chunks", round, q.n, len(q.chunks))
		}
		// pushing to the drained copy works too
		c := randChild(r, ChildRec{})
		cp.push(&c)
		var s2 recSink
		cp.drain(&s2, nil)
		if len(s2.got) != 1 || s2.got[0] != c {
			t.Fatalf("round %d: copy after drain: %+v, want %+v", round, s2.got, c)
		}
	}
}

// The encoding is what makes the queue small: a batch loop's calls (one
// cursor after another, ids in sequence, short calls) take a few bytes each.
func TestChildQueueSize(t *testing.T) {
	var q childQueue
	tim := int64(1_000_000_000)
	for i := 0; i < 100000; i++ {
		tim += 25
		q.push(&ChildRec{ID: ID(i), Cursor: ID(3 + i%2), Context: 1, Tim: tim, E: 18, C: 17, R: int64(i % 2), Kind: trace.CallExec + trace.CallKind(i%2)})
	}
	bytes := 0
	for _, c := range q.chunks {
		bytes += len(c)
	}
	if per := float64(bytes) / float64(q.n); per > 8 {
		t.Fatalf("%.1f bytes per record, want <= 8", per)
	}
}
