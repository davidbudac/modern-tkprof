package slice

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"github.com/davidbudac/modern-tkprof/internal/model"
)

func eventNamed(t testing.TB, m *model.Model, name string) model.ID {
	t.Helper()
	for i := range m.Events {
		if m.Events[i].Name == name {
			return model.ID(i)
		}
	}
	t.Fatalf("no event %q in the trace", name)
	return model.None
}

func getEvents(t testing.TB, s *Server, path string, out any) {
	t.Helper()
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	if rec.Code != 200 {
		t.Fatalf("%s: %d %s", path, rec.Code, rec.Body)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
}

// Every view answers from the same kept rows: the calls an event happened in,
// whole, and the events' own waits. The cases are an event of recursive calls
// only, a frequent one, one between calls only, and two together.
func TestEventFilterViewsAgree(t *testing.T) {
	t.Parallel()
	e := newStmtEnv(t, []string{"../../testdata/traces/19c/io_waits.trc"})
	m := e.m
	for _, names := range [][]string{
		{"db file sequential read"}, {"direct path read temp"}, {"SQL*Net message from client"},
		{"db file sequential read", "SQL*Net message from client"},
	} {
		t.Run(fmt.Sprint(names), func(t *testing.T) {
			set := map[model.ID]bool{}
			param := ""
			for _, n := range names {
				id := eventNamed(t, m, n)
				set[id] = true
				param += fmt.Sprintf(",%d", id)
			}
			param = param[1:]

			// the rule, spelled out over the model
			calls := map[model.ID]bool{}
			for i := range m.Waits {
				if w := &m.Waits[i]; set[w.Event] && !w.Between && w.Call != model.None {
					calls[w.Call] = true
				}
			}
			var waitUs, betweenUs, cpuUs, selfUs, matches, kept int64
			lines := map[int]bool{}
			for i := range m.Waits {
				w := &m.Waits[i]
				if !set[w.Event] && (w.Between || !calls[w.Call]) {
					continue
				}
				kept++
				waitUs += w.Ela
				lines[int(w.Line)] = true
				if set[w.Event] {
					matches++
				}
				if w.Between || w.Call == model.None {
					betweenUs += w.Ela
					lines[int(w.Line)-1], lines[int(w.Line)+1] = true, true
				}
			}
			for id := range calls {
				cpuUs += m.Calls[id].SelfC
				selfUs += m.Calls[id].SelfE
				lines[int(m.Calls[id].Line)] = true
			}

			var p analyze.ScopeProfile
			getEvents(t, e.s, "/api/profile?events="+param, &p)
			if p.Calls != int64(len(calls)) || p.Waits != kept || p.CPUUs != cpuUs {
				t.Errorf("profile: %d calls, %d waits, cpu %d; want %d, %d, %d", p.Calls, p.Waits, p.CPUUs, len(calls), kept, cpuUs)
			}
			var ledger, found int64 = p.CPUUs, 0
			for _, ev := range p.Events {
				ledger += ev.Us
				if set[ev.Event] {
					found += ev.Count
				}
			}
			if found != matches {
				t.Errorf("profile: %d waits of the events, want all %d", found, matches)
			}
			if want := max(selfUs+betweenUs, ledger); p.ResponseUs != want || want <= 0 {
				t.Errorf("responseUs %d, want %d", p.ResponseUs, want)
			}

			var st struct{ Statements []analyze.StmtStats }
			getEvents(t, e.s, "/api/statements?events="+param, &st)
			var sCalls, sCPU, sEla, sWait, sIdle int64
			for _, s := range st.Statements {
				sCalls += s.AllCalls.Count
				sCPU += s.CPU
				sEla += s.Elapsed
				sWait += s.WaitUs
				sIdle += s.IdleUs
			}
			if sCalls != p.Calls || sCPU != p.CPUUs || sEla != selfUs || sIdle != betweenUs || sWait+sIdle != waitUs {
				t.Errorf("statements: %d calls, cpu %d, elapsed %d, waits %d, idle %d; want %d, %d, %d, %d, %d",
					sCalls, sCPU, sEla, sWait, sIdle, p.Calls, p.CPUUs, selfUs, waitUs-betweenUs, betweenUs)
			}

			var tl analyze.SpanSeries
			getEvents(t, e.s, "/api/timeline?events="+param, &tl)
			var tCPU float64
			for _, v := range tl.CPU {
				tCPU += v
			}
			// (a bucket's CPU is capped at the time its waits leave, so a dense event shows less)
			if tCPU > float64(cpuUs)+1 || (cpuUs > 0 && tCPU <= 0) {
				t.Errorf("timeline: cpu %.1f, want at most %d and some", tCPU, cpuUs)
			}
			if names[0] == "db file sequential read" && len(names) == 1 && tCPU < float64(cpuUs)-1 {
				t.Errorf("timeline: cpu %.1f, want %d (nothing to cap)", tCPU, cpuUs)
			}
			var cr CallRows
			getEvents(t, e.s, "/api/calls?events="+param, &cr)
			if cr.Total > p.Calls || (p.Calls > 0 && cr.Total == 0) {
				t.Errorf("calls: %d of %d kept", cr.Total, p.Calls)
			}
			for s := range st.Statements {
				var er ExecResponse
				getEvents(t, e.s, fmt.Sprintf("/api/executions?stmt=%d&events=%s&limit=5000", s, param), &er)
				if int64(er.Total) != st.Statements[s].Executions {
					t.Errorf("statement %d: %d executions listed, %d counted", s, er.Total, st.Statements[s].Executions)
				}
			}

			// the trace lines: every kept row's, and only BINDS blocks besides
			var le linesEventsResponse
			getEvents(t, e.s, "/api/lines/events?ids="+param, &le)
			got := map[int]bool{}
			n := 0
			for i, r := range le.Runs {
				if i > 0 && r[0] <= le.Runs[i-1][1]+1 {
					t.Fatalf("runs %v and %v are not apart", le.Runs[i-1], r)
				}
				for l := r[0]; l <= r[1]; l++ {
					got[l] = true
					n++
				}
			}
			if n != le.Lines || int64(le.Matches) != matches || le.Calls != len(calls) || le.Total != e.lis[0].Lines() {
				t.Errorf("lines: %+v, want %d lines, %d matches, %d calls", le, n, matches, len(calls))
			}
			for l := range lines {
				if !got[l] {
					t.Errorf("line %d of a kept row is not listed", l)
				}
			}
			_, kinds := e.annotStmtsKinds(t, 0)
			for l := range got {
				switch k := kinds[l-1]; {
				case lines[l], k == "BINDS", k == "BIND", k == "BLANK", k == "UNKNOWN":
				default:
					t.Errorf("line %d (%s) belongs to no kept row", l, k)
				}
			}
		})
	}
}

// Without the parameter nothing changes; with every event all calls that
// waited are there; a bad id is refused, and cut says it cannot.
func TestEventFilterParam(t *testing.T) {
	t.Parallel()
	e := newStmtEnv(t, []string{"../../testdata/traces/19c/io_waits.trc"})
	for _, path := range []string{"/api/profile?events=9999", "/api/profile?events=x", "/api/lines/events", "/api/lines/events?ids=9999", "/api/cut?events=0"} {
		rec := httptest.NewRecorder()
		e.s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != 400 {
			t.Errorf("%s: %d, want 400", path, rec.Code)
		}
	}
	a, err := e.s.scope(url.Values{"events": {"2,1,2"}})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := e.s.scope(url.Values{"events": {"1,2"}})
	if a.Keep == nil || a.Keep != b.Keep {
		t.Error("the same events in another order are compiled again")
	}
	var with, without struct{ Findings []analyze.Finding }
	getEvents(t, e.s, "/api/findings", &without)
	getEvents(t, e.s, "/api/findings?events=1", &with)
	if !reflect.DeepEqual(with, without) {
		t.Error("findings follow the event filter: the rules compare whole executions")
	}
	plain, err := analyze.StatementsOn(context.Background(), e.m, e.s.src, analyze.Filter{IncludeIdle: true})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(plain, analyze.Statements(e.m)) {
		t.Error("StatementsOn without a filter differs from Statements")
	}
}
