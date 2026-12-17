package analyze

import (
	"slices"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// The pre-registered lock-episode run (docs/viz-concepts/session-lanes/README.md): the two episodes with three or
// more waiters at once are reported, nothing else; the control set (each worker its own row) reports nothing. The
// in-memory model and the aggregation-only build give the same result.
func TestCoStallLockEpisodes(t *testing.T) {
	for _, tc := range []struct {
		set   string
		wants []int64 // widths (µs) of the reported co-stalls
	}{
		{"../../testdata/sets/lock_episodes", []int64{350_000, 309_000}},
		{"../../testdata/sets/lock_episodes_ctl", nil},
		{"../../testdata/sets/workload", nil},
	} {
		t.Run(tc.set, func(t *testing.T) {
			th := DefaultThresholds()
			full, err := model.BuildFiles([]string{tc.set}, model.Options{})
			if err != nil {
				t.Fatal(err)
			}
			_, agg := buildPair(t, []string{tc.set}, th)
			a, b := CoStallsOf(full, th), CoStallsOf(agg, th)
			if x, y := j(t, a), j(t, b); x != y {
				t.Fatalf("full and aggregate differ\nfull %s\nagg  %s", x, y)
			}
			var got []int64
			for _, cc := range a.Clocks {
				for _, x := range cc.Found {
					if x.Reported {
						got = append(got, x.To-x.From)
						if len(x.Causes) == 0 || full.Events[x.Causes[0].Event].Name != "enq: TX - row lock contention" {
							t.Errorf("co-stall at %d: causes %+v, want enq: TX first", x.From, x.Causes)
						}
					}
				}
			}
			if !slices.Equal(got, tc.wants) {
				t.Errorf("reported widths %v, want %v", got, tc.wants)
			}
			n := 0
			for _, f := range Findings(full, Statements(full)) {
				if f.Rule == RuleCoStall {
					n++
					if len(f.Evidence) != len(tc.wants) || f.Evidence[0].FromTim == 0 || f.Evidence[0].ToTim <= f.Evidence[0].FromTim {
						t.Errorf("evidence %+v", f.Evidence)
					}
				}
			}
			if want := min(1, len(tc.wants)); n != want {
				t.Errorf("%d co-stall findings, want %d", n, want)
			}
		})
	}
}

// Unaccounted call time goes to the parts of the call's window its waits and children leave free, in proportion,
// in whole µs that add up to it.
func TestStallUnaccountedSpread(t *testing.T) {
	tr := newStallTrack()
	call := model.Call{ID: 1, Context: 0, Tim: 10_000, E: 10_000, SelfE: 6_000, SelfC: 1_000, WaitEla: 2_000, Kind: trace.CallExec}
	tr.wait(&model.Wait{Context: 0, Tim: 3_000, Ela: 2_000, Event: 4}, call.ID, true) // 1000..3000, in the call
	tr.child(call.ID, 9_000, 4_000, trace.CallExec)                                   // 5000..9000
	tr.call(&call)
	s := &tr.ctx[0]
	var bins []int64
	var total int64
	for b := int64(0); b < 10; b++ {
		ch := s.chunks[b>>chunkBits]
		if ch == nil {
			continue
		}
		v := int64(ch.us[b&(chunkLen-1)])
		bins = append(bins, v)
		total += v
	}
	// the wait: 1000 µs in bins 1 and 2; unaccounted 6000-1000-2000 = 3000 µs over the free 0..1000, 3000..5000,
	// 9000..10000 (4000 µs): 750 per free ms
	want := []int64{750, 1000, 1000, 750, 750, 0, 0, 0, 0, 750}
	if !slices.Equal(bins, want) || total != 5000 {
		t.Errorf("bins %v (total %d), want %v", bins, total, want)
	}
	if s.lo != 0 || s.hi != 11 {
		t.Errorf("lifetime [%d, %d), want [0, 11)", s.lo, s.hi)
	}
}

// A session's stretch needs the share of stall in the window around a bin; stretches two bins apart join.
func TestStallStretches(t *testing.T) {
	s := &session{bins: []int64{100, 101, 102, 104, 200}, us: []int64{1000, 1000, 600, 1000, 900}}
	s.stretchesOf(25, 2500)
	want := []tspan{{100, 105}}
	if !slices.Equal(s.stretches, want) {
		t.Errorf("stretches %v, want %v", s.stretches, want)
	}
}
