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

// TestCursorLives: /api/cursors/lives answers what analyze.CursorLivesOn gives for the same scope, reads limit and stmt,
// does not apply the event filter, and rejects bad parameters with a reason.
func TestCursorLives(t *testing.T) {
	t.Parallel()
	m, err := model.Build(traces+"cursor_cache.trc", model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	h := New(m).Handler()
	src := analyze.ModelFacts(m)
	mid := m.Span.FirstTim + (m.Span.LastTim-m.Span.FirstTim)/2
	var b1v4 model.ID = -1
	for i := range m.Statements {
		if m.Statements[i].SQLID == "b1v4pxf9jszu1" {
			b1v4 = model.ID(i)
		}
	}
	if b1v4 < 0 {
		t.Fatal("no statement b1v4pxf9jszu1")
	}
	for _, c := range []struct {
		q     string
		f     analyze.Filter
		limit int
	}{
		{"/api/cursors/lives", analyze.Filter{}, 0},
		{"/api/cursors/lives?limit=5", analyze.Filter{}, 5},
		{fmt.Sprintf("/api/cursors/lives?stmt=%d&from=%d", b1v4, mid), analyze.Filter{Statement: &b1v4, StartTim: mid}, 0},
		{"/api/cursors/lives?contexts=-", analyze.Filter{NoContexts: true}, 0},
		{"/api/cursors/lives?events=0&idle=0", analyze.Filter{}, 0}, // accepted, not applied
	} {
		want, err := analyze.CursorLivesOn(context.Background(), m, src, c.f, c.limit)
		if err != nil {
			t.Fatal(err)
		}
		var got analyze.CursorLives
		if code := get(t, h, c.q, &got); code != 200 || !reflect.DeepEqual(&got, want) {
			t.Errorf("%s: %d\n got %+v\nwant %+v", c.q, code, got, want)
		}
	}
	var all, one, five analyze.CursorLives
	get(t, h, "/api/cursors/lives", &all)
	get(t, h, fmt.Sprintf("/api/cursors/lives?stmt=%d", b1v4), &one)
	get(t, h, "/api/cursors/lives?limit=5", &five)
	if all.Total != 46 || all.Partial || len(all.Rows) != 46 {
		t.Errorf("all: total %d, %d rows, partial %v; want the 46 lives", all.Total, len(all.Rows), all.Partial)
	}
	if one.Total != 20 || len(one.Stmts) != 1 || one.Stmts[0].Close != [4]int{2, 1, 0, 17} {
		t.Errorf("stmt: total %d stmts %+v; want 20 lives closed 2 / 1 / 0 / 17", one.Total, one.Stmts)
	}
	if !five.Partial || len(five.Rows) != 5 || five.Total != 46 || !reflect.DeepEqual(five.Stmts, all.Stmts) || !reflect.DeepEqual(five.Rows, all.Rows[:5]) {
		t.Errorf("limit 5: partial %v, %d rows, total %d", five.Partial, len(five.Rows), five.Total)
	}
	for _, p := range []string{"/api/cursors/lives?limit=0", "/api/cursors/lives?limit=200001", "/api/cursors/lives?stmt=9999", "/api/cursors/lives?contexts=99",
		"/api/cursors/lives?event=0", "/api/cursors/lives?from=5&to=1"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", p, nil))
		if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) == "" {
			t.Errorf("%s: status %d (%s), want 400 with a reason", p, rec.Code, strings.TrimSpace(rec.Body.String()))
		}
	}
}
