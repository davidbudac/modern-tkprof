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

// TestGaps: /api/gaps answers what analyze.GapsOn gives for the same scope,
// reads top, takes idle and events without applying them, and rejects bad
// parameters with a reason.
func TestGaps(t *testing.T) {
	t.Parallel()
	m, err := model.Build(traces+"think_time.trc", model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	h := New(m).Handler()
	src := analyze.ModelFacts(m)
	mid := m.Span.FirstTim + (m.Span.LastTim-m.Span.FirstTim)/2
	for _, c := range []struct {
		q        string
		f        analyze.Filter
		top, bin int
	}{
		{"/api/gaps", analyze.Filter{}, 0, -1},
		{"/api/gaps?top=4", analyze.Filter{}, 4, -1},
		{fmt.Sprintf("/api/gaps?from=%d&contexts=3,4", mid), analyze.Filter{StartTim: mid, Contexts: []model.ID{3, 4}}, 0, -1},
		{"/api/gaps?idle=0&events=0", analyze.Filter{}, 0, -1},
		{"/api/gaps?contexts=-", analyze.Filter{NoContexts: true}, 0, -1},
		{"/api/gaps?bin=22&top=2", analyze.Filter{}, 2, 22},
	} {
		want, err := analyze.GapsOn(context.Background(), m, src, c.f, c.top, c.bin)
		if err != nil {
			t.Fatal(err)
		}
		var got analyze.Gaps
		if code := get(t, h, c.q, &got); code != 200 || !reflect.DeepEqual(&got, want) {
			t.Errorf("%s: %d\n got %+v\nwant %+v", c.q, code, got, want)
		}
	}
	var g analyze.Gaps
	if get(t, h, "/api/gaps", &g); g.N != 26 || g.Us != 10023212 || len(g.Top) != 26 || g.Top[0].Ela != 4003074 {
		t.Errorf("think_time.trc: %d gaps, %d µs, %d rows", g.N, g.Us, len(g.Top))
	}
	if get(t, h, "/api/gaps?top=4", &g); g.N != 26 || len(g.Top) != 4 || len(g.Cells) == 0 {
		t.Errorf("top=4: %d gaps, %d rows, %d cells", g.N, len(g.Top), len(g.Cells))
	}
	if get(t, h, "/api/gaps?bin=22&top=2", &g); g.N != 26 || len(g.Top) != 2 || g.Top[0].Ela < 158 || g.Top[0].Ela > 199 {
		t.Errorf("bin=22: %d gaps, rows %+v", g.N, g.Top)
	}
	for _, p := range []string{"/api/gaps?top=0", "/api/gaps?top=5001", "/api/gaps?top=x", "/api/gaps?contexts=999", "/api/gaps?from=10&to=5", "/api/gaps?idle=2", "/api/gaps?events=999", "/api/gaps?bin=-1", "/api/gaps?bin=190"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", p, nil))
		if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) == "" {
			t.Errorf("%s: status %d (%s), want 400 with a reason", p, rec.Code, strings.TrimSpace(rec.Body.String()))
		}
	}
}
