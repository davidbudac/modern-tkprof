package analyze

import (
	"context"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

// EventKeep is the app-wide event filter compiled for one set of facts: the
// rows that belong to a set of wait events with their immediate surroundings.
//
//   - A call is kept when a wait of one of the events happened inside it
//     (Wait.Between false).
//   - A wait is kept when it is one of the events, or when it happened inside
//     a kept call. So a between-call wait (think time) is kept only for itself:
//     it belongs to no call, and keeps none.
//
// It depends on the events only, not on the window, the contexts or the idle
// toggle: those narrow the kept rows further (Filter).
//
// A kept call counts its own time. Its recursive children are calls of their
// own, kept only when the event happened in them, so CPU and response time are
// sums of SelfC and SelfE and nothing is counted twice.
type EventKeep struct {
	events []bool   // by event id
	calls  []uint64 // bit set by call id
}

// KeepEvents scans the waits of src once for the calls the events keep. Ids
// that are no event of the model keep nothing.
func KeepEvents(ctx context.Context, m *model.Model, src Facts, events []model.ID) (*EventKeep, error) {
	k := &EventKeep{events: make([]bool, len(m.Events)), calls: make([]uint64, (src.NumCalls()+63)/64)}
	for _, e := range events {
		if e >= 0 && int(e) < len(k.events) {
			k.events[e] = true
		}
	}
	err := src.EachWait(ctx, Scan{}, func(w *model.Wait) bool {
		if !w.Between && w.Call >= 0 && k.Event(w.Event) && int(w.Call>>6) < len(k.calls) {
			k.calls[w.Call>>6] |= 1 << (w.Call & 63)
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	return k, nil
}

// Event reports whether id is one of the events filtered to.
func (k *EventKeep) Event(id model.ID) bool {
	return id >= 0 && int(id) < len(k.events) && k.events[id]
}

// Call reports whether the call with this id is kept.
func (k *EventKeep) Call(id model.ID) bool {
	return id >= 0 && int(id>>6) < len(k.calls) && k.calls[id>>6]&(1<<(id&63)) != 0
}

// Wait reports whether the wait is kept.
func (k *EventKeep) Wait(w *model.Wait) bool {
	return k.Event(w.Event) || (!w.Between && k.Call(w.Call))
}

// keptResponse adds up the response time of the rows an event filter keeps
// (ProfileOfOn). Idle waits count whether or not the scope hides them, as they
// do in the sessions' spans ResponseOf measures. It does nothing without one.
type keptResponse struct {
	mt   *Matcher
	of   []int32 // context -> session
	seen []bool  // sessions with a kept row
	us   int64
}

func newKeptResponse(m *model.Model, f Filter) *keptResponse {
	if f.Keep == nil {
		return &keptResponse{}
	}
	f.IncludeIdle, f.Event = true, nil
	of, n := SessionsOf(m)
	return &keptResponse{mt: f.Matcher(), of: of, seen: make([]bool, n)}
}

// call adds a call already known to be in scope.
func (k *keptResponse) call(c *model.Call) {
	if k.mt == nil {
		return
	}
	k.us += c.SelfE
	k.mark(c.Context)
}

// wait adds a between-call wait; one inside a call is in the call's time.
func (k *keptResponse) wait(w *model.Wait) {
	if k.mt == nil || !k.mt.Wait(w) {
		return
	}
	if w.Between || w.Call == model.None {
		k.us += w.Ela
	}
	k.mark(w.Context)
}

func (k *keptResponse) mark(ctx model.ID) {
	if ctx >= 0 && int(ctx) < len(k.of) {
		k.seen[k.of[ctx]] = true
	}
}

func (k *keptResponse) sessions() (n int) {
	for _, s := range k.seen {
		if s {
			n++
		}
	}
	return n
}
