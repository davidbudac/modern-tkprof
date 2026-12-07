package report

import (
	"context"
	"fmt"
	"strings"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"github.com/davidbudac/modern-tkprof/internal/model"
)

// The user experiences of the text report (docs/DESIGN.md § User experiences):
// the list of the longest, or (TextOptions.Experience) the report of one.

func (t *textWriter) expLines(e *analyze.Experience) string {
	if len(t.m.File.Files) < 2 {
		return fmt.Sprintf("%d-%d", e.FirstLine, e.LastLine)
	}
	if e.LastFile == e.File {
		return fmt.Sprintf("%d:%d-%d", e.File, e.FirstLine, e.LastLine)
	}
	return fmt.Sprintf("%d:%d-%d:%d", e.File, e.FirstLine, e.LastFile, e.LastLine)
}

func (t *textWriter) expSession(e *analyze.Experience) string {
	s := analyze.SessionName(&t.m.Contexts[e.Context])
	if len(s) > 14 {
		s = s[:14]
	}
	return s
}

func thinkLabel(us int64) string {
	switch {
	case us >= 1_000_000 && us%1000 == 0:
		return secs(us) + " s"
	case us >= 1000:
		return ms(float64(us)) + " ms"
	}
	return fmt.Sprintf("%d µs", us)
}

// experiences lists the longest user experiences (TextOptions.ExpList).
func (t *textWriter) experiences() {
	x, n := t.o.Experiences, t.o.ExpList
	if x == nil || n == 0 || x.Count == 0 {
		return
	}
	t.rule('=')
	t.p("USER EXPERIENCES  (a session cut where it waits for the client %s or more between calls; %s in %d session(s))\n",
		thinkLabel(x.ThinkUs), commas(int64(x.Count)), len(x.Sessions))
	t.p("Σ response %s s = %s of the response time; the rest is think time.", secs(x.ResponseUs), strings.TrimSpace(pct(x.ResponseUs, t.prof.TotalUs)))
	idx := x.Longest(n)
	if len(idx) < x.Count {
		t.p(" The %d longest (-experiences -1: all; -experience ID: the report of one).\n", len(idx))
	} else {
		t.p(" -experience ID: the report of one.\n")
	}
	t.rule('-')
	textW := max(t.o.Width-124, 20)
	t.p("%5s %-14s %-12s %10s %6s %10s %9s %-15s %-26s %-13s  %s\n", "#", "session", "start", "response s", "%", "think s", "calls", "lines", "largest", "SQL ID", "entry statement")
	for _, k := range idx {
		e := &x.List[k]
		gap := "-"
		if e.GapUs > 0 {
			gap = secs(e.GapUs)
		}
		comp := fmt.Sprintf("%s %s", e.Component.Name, strings.TrimSpace(pct(e.Component.Us, e.ResponseUs)))
		if len(comp) > 26 {
			comp = comp[:23] + "..."
		}
		sql, text := "-", ""
		if e.Entry.Statement != model.None {
			st := &t.m.Statements[e.Entry.Statement]
			sql, text = t.sqlID(st), preview(st.Text, textW)
		}
		t.p("%5d %-14s %-12s %10s %6s %10s %9s %-15s %-26s %-13s  %s\n", e.ID, t.expSession(e), t.clock(e.StartTim), secs(e.ResponseUs),
			pct(e.ResponseUs, t.prof.TotalUs), gap, commas(e.Calls), t.expLines(e), comp, sql, text)
	}
	t.nl()
}

// experienceReport is the report of experience TextOptions.Experience: its
// scope's profile and statements.
func (t *textWriter) experienceReport() error {
	x := t.o.Experiences
	e := x.ByID(t.o.Experience)
	if e == nil {
		return fmt.Errorf("experience %d: the trace has %d at think time %s", t.o.Experience, x.Count, thinkLabel(x.ThinkUs))
	}
	m := t.m
	f := x.Scope(e)
	stats, err := analyze.StatementsOn(context.Background(), m, analyze.ModelFacts(m), f)
	if err != nil {
		return err
	}
	sp := analyze.ProfileOf(m, f)
	t.rule('=')
	t.p("USER EXPERIENCE %d of %d  (a session cut where it waits for the client %s or more between calls)\n", e.ID, x.Count, thinkLabel(x.ThinkUs))
	c := &m.Contexts[e.Context]
	t.p("session %s, lines %s, %s - %s, response %s s, think time before it %s s\n", analyze.SessionName(c), t.expLines(e),
		t.clock(e.StartTim), t.clock(e.EndTim), secs(e.ResponseUs), secs(e.GapUs))
	if attrs := strings.Join(nonEmpty(c.Module, c.Action, c.ClientID), " / "); attrs != "" {
		t.p("module / action / client id: %s\n", attrs)
	}
	ids := make([]string, len(f.Contexts))
	for i, id := range f.Contexts {
		ids[i] = fmt.Sprint(id)
	}
	t.p("scope: window tim %d - %d, contexts %s (mtkprof brief|pivot -experience %d)\n\n", f.StartTim, f.EndTim, strings.Join(ids, ","), e.ID)
	// a call's idle is the client wait before it: for the experience's first
	// call that is the think time before the experience, so the statements
	// are ranked by the elapsed time of their calls alone
	for i := range stats {
		stats[i].IdleUs = 0
	}
	t.stats, t.prof = stats, scopeProfile(m, sp)
	t.profileTable(t.prof, fmt.Sprintf("RESOURCE PROFILE - user experience %d (response time = its span; CPU of top-level calls; every wait)", e.ID))
	t.ranking()
	return nil
}

func nonEmpty(v ...string) []string {
	var out []string
	for _, s := range v {
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

// scopeProfile is the profile table of a scope's ledger.
func scopeProfile(m *model.Model, sp analyze.ScopeProfile) analyze.Profile {
	p := analyze.Profile{Label: "scope", TotalUs: sp.ResponseUs, CPUUs: sp.CPUUs, ResponseUs: sp.ResponseUs, WallUs: sp.WallUs, Sessions: sp.Sessions}
	p.Rows = append(p.Rows, analyze.ProfileRow{Component: "CPU", Kind: "cpu", Us: sp.CPUUs})
	waits := int64(0)
	for _, ev := range sp.Events {
		kind := "wait"
		if ev.Idle {
			kind = "idle"
		}
		waits += ev.Us
		p.Rows = append(p.Rows, analyze.ProfileRow{Component: ev.Name, Kind: kind, Class: ev.Class, Us: ev.Us, Count: ev.Count,
			AvgUs: float64(ev.Us) / float64(max(ev.Count, 1)), MinUs: ev.MinUs, MaxUs: ev.MaxUs})
	}
	p.UnaccountedUs = sp.ResponseUs - sp.CPUUs - waits
	p.Rows = append(p.Rows, analyze.ProfileRow{Component: "unaccounted-for", Kind: "unaccounted", Us: p.UnaccountedUs})
	for i := 1; i < len(p.Rows); i++ { // by time, desc (stable)
		for j := i; j > 0 && p.Rows[j].Us > p.Rows[j-1].Us; j-- {
			p.Rows[j], p.Rows[j-1] = p.Rows[j-1], p.Rows[j]
		}
	}
	if p.TotalUs > 0 {
		for i := range p.Rows {
			p.Rows[i].Pct = 100 * float64(p.Rows[i].Us) / float64(p.TotalUs)
		}
	}
	return p
}
