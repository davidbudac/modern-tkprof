package analyze

import (
	"bufio"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

// traceLines reads a fixture's lines (1-based: lines[n] is line n).
func traceLines(t *testing.T, path string) []string {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	out := []string{""}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<24)
	for sc.Scan() {
		out = append(out, sc.Text())
	}
	return out
}

var reWaitEla = regexp.MustCompile(`^WAIT #\d+: nam='([^']+)' ela= (\d+)`)

func buildExp(t *testing.T, files ...string) *model.Model {
	t.Helper()
	m, err := model.BuildFiles(files, model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// basic_binds.trc at a 1 ms threshold: the boundaries read off the file. The
// session runs one SQL*Plus script; its client waits are under 5 ms, so 1 ms
// cuts it at the five ~5 ms waits between the sections of the script (lines
// 1693, 1699, 1793, ...). Line 205 (a log file sync of 3.4 ms between two
// calls, then 195 µs from the client) is database work, not think time: the
// first experience runs on over it.
func TestExperiencesBasicBinds(t *testing.T) {
	path := filepath.Join(fixtures, "basic_binds.trc")
	m := buildExp(t, path)
	x := ExperiencesOf(m, 1000)
	want := [][2]int{{32, 1692}, {1694, 1698}, {1700, 1792}, {1794, 1798}, {1800, 1892}, {1894, 1898}, {1900, 1992}, {1994, 1998}, {2000, 2091}, {2093, 2097}, {2099, 3059}}
	if len(x.List) != len(want) {
		t.Fatalf("%d experiences, want %d", len(x.List), len(want))
	}
	lines := traceLines(t, path)
	for i, e := range x.List {
		if e.ID != i+1 || e.FirstLine != want[i][0] || e.LastLine != want[i][1] {
			t.Errorf("experience %d: #%d lines %d-%d, want %d-%d", i, e.ID, e.FirstLine, e.LastLine, want[i][0], want[i][1])
		}
		if i == 0 {
			continue
		}
		// what lies between two experiences is one client wait of at least 1 ms
		between := lines[want[i-1][1]+1 : want[i][0]]
		ocean := 0
		for _, l := range between {
			if mt := reWaitEla.FindStringSubmatch(l); mt != nil && mt[1] == "SQL*Net message from client" {
				if ela, _ := strconv.Atoi(mt[2]); ela >= 1000 {
					ocean++
				}
			}
		}
		if ocean != 1 {
			t.Errorf("between experiences %d and %d (lines %d-%d): %d client waits of 1 ms or more, want 1", i, i+1, want[i-1][1]+1, want[i][0]-1, ocean)
		}
		if e.GapUs < 1000 {
			t.Errorf("experience %d: gap %d µs below the threshold", e.ID, e.GapUs)
		}
	}
	if l := lines[205]; !strings.Contains(l, "log file sync") {
		t.Fatalf("line 205 is %q, the fixture changed", l)
	}
	if x.Sessions[0].Count != len(want) || len(x.Sessions) != 1 {
		t.Errorf("sessions: %+v", x.Sessions)
	}
	// the defaults: one experience; the trace starts with its first call and
	// ends with its last (no client wait before or after), so its response is
	// the session's
	one := ExperiencesOf(m, DefaultThinkUs)
	if one.Count != 1 || one.List[0].ResponseUs != TraceResponse(m).ResponseUs {
		t.Errorf("at 1 s: %d experiences, response %d (trace %d)", one.Count, one.List[0].ResponseUs, TraceResponse(m).ResponseUs)
	}
}

// A gap of exactly the threshold is an ocean; one µs more and it is not.
func TestExperiencesThresholdEdge(t *testing.T) {
	m := buildExp(t, filepath.Join(fixtures, "basic_binds.trc"))
	x := ExperiencesOf(m, 1000)
	gap := x.List[1].GapUs // between experiences 1 and 2: the 4,960 µs client wait of line 1693 and the µs around it
	if gap < 4960 || gap > 5100 {
		t.Fatalf("gap %d", gap)
	}
	at := ExperiencesOf(m, gap)
	above := ExperiencesOf(m, gap+1)
	if at.List[0].EndTim != x.List[0].EndTim || at.List[1].StartTim != x.List[1].StartTim {
		t.Errorf("threshold = gap: experiences 1 and 2 should stay apart")
	}
	if above.List[0].StartTim != x.List[0].StartTim || above.List[0].EndTim < x.List[1].EndTim {
		t.Errorf("threshold = gap+1: experiences 1 and 2 should merge (first ends %d, want %d or later)", above.List[0].EndTim, x.List[1].EndTim)
	}
}

// The scope of an experience (its window and its session's contexts) has the
// experience's numbers: response time, CPU, waits; no ocean wait leaks in.
func TestExperiencesScopeProfile(t *testing.T) {
	for name, files := range fixtureSets(t) {
		m := buildExp(t, files...)
		for _, z := range []int64{1000, 100000, DefaultThinkUs} {
			x := ExperiencesOf(m, z)
			for i := range x.List {
				e := &x.List[i]
				p := ProfileOf(m, x.Scope(e))
				var waits int64
				for _, ev := range p.Events {
					waits += ev.Us
				}
				if p.ResponseUs != e.ResponseUs || p.CPUUs != e.CPUUs || waits != e.WaitUs+e.IdleUs || p.Calls != e.Calls {
					t.Errorf("%s z=%d #%d: scope response %d cpu %d waits %d calls %d, experience %d %d %d+%d %d", name, z, e.ID,
						p.ResponseUs, p.CPUUs, waits, p.Calls, e.ResponseUs, e.CPUUs, e.WaitUs, e.IdleUs, e.Calls)
				}
				if e.ResponseUs < 0 || e.StartTim > e.EndTim {
					t.Errorf("%s #%d: %d..%d", name, e.ID, e.StartTim, e.EndTim)
				}
			}
		}
	}
}

// The aggregation-only build segments while it reads, context by context, and
// regroups by session at the end: the same experiences as the scan of the facts.
func TestExperiencesAggregate(t *testing.T) {
	for name, files := range fixtureSets(t) {
		full := buildExp(t, files...)
		for _, z := range []int64{1000, DefaultThinkUs} {
			agg, err := model.BuildFiles(files, model.Options{Aggregate: true, NewSink: func(m *model.Model) model.Sink {
				return NewAccumulator(m, DefaultThresholds()).WithExperiences(z)
			}})
			if err != nil {
				t.Fatal(err)
			}
			a, f := ExperiencesOf(agg, z), ExperiencesOf(full, z)
			if a == nil {
				t.Fatalf("%s: no experiences from the aggregate build", name)
			}
			if j(t, a) != j(t, f) {
				t.Errorf("%s z=%d: aggregate\n%s\nfull\n%s", name, z, j(t, a), j(t, f))
			}
			if ExperiencesOf(agg, z+1) != nil {
				t.Errorf("%s: another threshold than the build's has no answer", name)
			}
		}
	}
}

// Sessions: a chain is one stream, PX slaves attached to their coordinator are
// part of its experience (and of its scope's contexts), a trace without waits
// (level 1) is cut by its calls alone, waits without a clock (tim=0) count in none.
func TestExperiencesSessions(t *testing.T) {
	m := buildExp(t, "../../testdata/sets/workload")
	x := ExperiencesOf(m, DefaultThinkUs)
	_, n := SessionsOf(m)
	px := 0
	for i := range m.Contexts {
		if m.PXChild(model.ID(i)) {
			px++
		}
	}
	if px == 0 {
		t.Fatal("no attached PX slave in the workload set")
	}
	seen := map[model.ID]bool{}
	for _, s := range x.Sessions {
		for _, c := range s.Contexts {
			seen[c] = true
		}
	}
	for i := range m.Contexts {
		if m.PXChild(model.ID(i)) && !seen[model.ID(i)] {
			t.Errorf("attached slave context %d is in no session's scope", i)
		}
	}
	for _, e := range x.List {
		if m.PXChild(e.Context) {
			t.Errorf("#%d starts in an attached slave context", e.ID)
		}
		if strings.Contains(m.File.Files[e.File].Name, "batch") && e.LastFile == e.File {
			t.Errorf("#%d: the batch session's experience stops in its first file (%s)", e.ID, m.File.Files[e.LastFile].Name)
		}
	}
	if len(x.Sessions) >= n {
		t.Errorf("%d sessions with experiences of %d: the attached slaves' sessions should have none", len(x.Sessions), n)
	}

	l1 := buildExp(t, filepath.Join(fixtures, "level_1.trc"))
	if len(l1.Waits) != 0 {
		t.Fatal("level_1 has waits")
	}
	if x := ExperiencesOf(l1, DefaultThinkUs); x.Count != 1 {
		t.Errorf("level_1 at 1 s: %d experiences", x.Count)
	}
	if x := ExperiencesOf(l1, 100); x.Count < 2 {
		t.Errorf("level_1 at 100 µs: %d experiences, want its calls' gaps to cut it", x.Count)
	}

	sb := buildExp(t, filepath.Join(fixtures, "stats_basic.trc"))
	x = ExperiencesOf(sb, DefaultThinkUs)
	var timed int64
	for i := range sb.Waits {
		if sb.Waits[i].Tim != 0 {
			timed += sb.Waits[i].Ela
		}
	}
	if x.Count != 1 || x.List[0].WaitUs+x.List[0].IdleUs > timed {
		t.Errorf("stats_basic: %d experiences, waits %d (timed waits %d)", x.Count, x.List[0].WaitUs+x.List[0].IdleUs, timed)
	}

	// an empty context set: nothing; one session's contexts: its experiences only
	if x, _ := ExperiencesOn(t.Context(), m, ModelFacts(m), Filter{NoContexts: true}, DefaultThinkUs); x.Count != 0 {
		t.Errorf("no contexts: %d experiences", x.Count)
	}
	all := ExperiencesOf(m, DefaultThinkUs)
	one, _ := ExperiencesOn(t.Context(), m, ModelFacts(m), Filter{Contexts: all.Sessions[1].Contexts}, DefaultThinkUs)
	if one.Count != all.Sessions[1].Count || len(one.Sessions) != 1 || one.List[0].StartTim != all.List[all.Sessions[0].Count].StartTim {
		t.Errorf("one session's scope: %d experiences (want %d)", one.Count, all.Sessions[1].Count)
	}
}
