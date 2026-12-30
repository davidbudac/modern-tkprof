package slice

import (
	"context"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"github.com/davidbudac/modern-tkprof/internal/model"
)

const lockSet = "../../testdata/sets/lock_episodes_big"

// TestLockWaits: /api/locks/waits answers what analyze gives for the same
// query, reads its parameters and rejects bad ones with a reason
// (docs/PLAN-VIEWS-2.md § 2 "Queue": 123 waits, 36,443,068 µs).
func TestLockWaits(t *testing.T) {
	t.Parallel()
	m, err := model.BuildFiles([]string{lockSet}, model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	h := New(m).Handler()
	src := analyze.ModelFacts(m)
	enq := analyze.EnqueueEvents(m.Events)
	mid := m.Span.FirstTim + (m.Span.LastTim-m.Span.FirstTim)/2
	tx := eventID(t, m, "enq: TX - row lock contention")
	idle := eventID(t, m, "SQL*Net message from client")
	keep, err := analyze.KeepEvents(context.Background(), m, src, []model.ID{idle})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		q     string
		f     analyze.Filter
		limit int
	}{
		{"/api/locks/waits", analyze.Filter{IncludeIdle: true}, DefaultLockWaitRows},
		{"/api/locks/waits?limit=7&idle=0", analyze.Filter{}, 7},
		{fmt.Sprintf("/api/locks/waits?from=%d&contexts=3,21", mid), analyze.Filter{IncludeIdle: true, StartTim: mid, Contexts: []model.ID{3, 21}}, DefaultLockWaitRows},
		{fmt.Sprintf("/api/locks/waits?event=%d", tx), analyze.Filter{IncludeIdle: true, Event: &tx}, DefaultLockWaitRows},
		{fmt.Sprintf("/api/locks/waits?events=%d", idle), analyze.Filter{IncludeIdle: true, Keep: keep}, DefaultLockWaitRows},
		{"/api/locks/waits?contexts=-", analyze.Filter{IncludeIdle: true, NoContexts: true}, DefaultLockWaitRows},
	} {
		want, err := analyze.LockWaitsOn(context.Background(), src, c.f, enq, c.limit)
		if err != nil {
			t.Fatal(err)
		}
		var got analyze.LockWaits
		if code := get(t, h, c.q, &got); code != 200 || !reflect.DeepEqual(&got, want) {
			t.Errorf("%s: %d\n got %+v\nwant %+v", c.q, code, got, want)
		}
	}
	var all, some, none analyze.LockWaits
	if get(t, h, "/api/locks/waits", &all); all.Total != 123 || all.Us != 36443068 || all.Partial || len(all.Rows) != 123 {
		t.Errorf("total %d us %d partial %v rows %d, want 123 waits of 36,443,068 µs", all.Total, all.Us, all.Partial, len(all.Rows))
	}
	if get(t, h, "/api/locks/waits?limit=7", &some); some.Total != 123 || !some.Partial || len(some.Rows) != 7 {
		t.Errorf("limit=7: total %d partial %v rows %d", some.Total, some.Partial, len(some.Rows))
	}
	// the event filter on think time keeps no call, so no enqueue wait: they are all inside calls
	if get(t, h, fmt.Sprintf("/api/locks/waits?events=%d", idle), &none); none.Total != 0 || none.Rows == nil {
		t.Errorf("events=%d: %+v, want no wait and an empty list", idle, none)
	}
	for _, p := range []string{"/api/locks/waits?limit=0", "/api/locks/waits?limit=200001", "/api/locks/waits?limit=x", "/api/locks/waits?stmt=99999",
		"/api/locks/waits?event=9999", "/api/locks/waits?contexts=999", "/api/locks/waits?idle=2", "/api/locks/waits?from=5&to=1"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", p, nil))
		if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) == "" {
			t.Errorf("%s: status %d (%s), want 400 with a reason", p, rec.Code, strings.TrimSpace(rec.Body.String()))
		}
	}
}

// TestLockWaitsSpill: the lock set served from spill files gives the model's answers.
func TestLockWaitsSpill(t *testing.T) {
	t.Parallel()
	compareSources(t, []string{lockSet})
}
