package diag

import (
	"fmt"
	"io"
	"strings"
)

// The text of a parallel execution trace's reading, for the digest.

// PXWorkNote says what the trace does not hold.
const PXWorkNote = "The trace counts the work of scans only (granules). It does not say how many rows a server that joins, sorts or groups received: V$PQ_TQSTAT, or event 10046 in the servers' traces, does."

func msText(p *int64) string {
	if p == nil {
		return "-"
	}
	return th64(*p) + " ms"
}

// pxOutcome is a run's outcome in words.
func pxOutcome(r *PXRun) string {
	sets := ""
	if r.Sets > 1 {
		sets = fmt.Sprintf(" in each of %d sets", r.Sets)
	}
	switch r.Outcome {
	case PXParallel:
		return fmt.Sprintf("ran with the degree requested, %d%s", *r.DOP, sets)
	case PXDowngraded:
		return fmt.Sprintf("downgraded: %d requested, ran with %d%s", *r.Requested, *r.DOP, sets)
	case PXSerial:
		if r.Requested != nil {
			return fmt.Sprintf("downgraded to serial: %d requested, no server obtained", *r.Requested)
		}
		return "ran serially: no server obtained"
	case PXRefused:
		return "refused: fewer servers than parallel_min_percent allows (ORA-12827)"
	}
	return ""
}

func writePXText(w io.Writer, indent string, x *PXReading) {
	p := func(format string, a ...any) { fmt.Fprintf(w, indent+format+"\n", a...) }
	switch x.Role {
	case "coordinator":
		p("trace of the coordinator, %s", pluralN(len(x.Runs)+x.RunsOmitted, "parallelizer"))
	case "server":
		p("trace of a parallel execution server, %s", pluralN(len(x.Runs)+x.RunsOmitted, "parallelizer"))
	}
	if x.BlackboxLines > 0 {
		p("%s lines of the PX Blackbox left out: they repeat lines printed before", thousands(x.BlackboxLines))
	}
	note := false
	for i := range x.Runs {
		r := &x.Runs[i]
		fmt.Fprintln(w)
		what := "statement"
		if r.SameStatement {
			what = "further parallelizer of statement"
		}
		p("line %d: %s %s, pxid %d, started %s, %s ms", r.Line, what, r.SQLID, r.PXID, r.Start, th64(r.Elapsed))
		if r.SQL != "" {
			p("  %s", trunc(strings.Join(strings.Fields(r.SQL), " "), 160))
		}
		if o := pxOutcome(r); o != "" {
			p("  %s", o)
		}
		if r.Reason != "" {
			p("  reason: %s (code %d)", r.Reason, r.ReasonCode)
		}
		if q := r.Queue; q != nil && q.Queuable {
			p("  queuable (line %d); the parallelizer started %s ms later", q.Line, th64(q.Waited))
		}
		if r.MaxServers > 0 {
			p("  instance: parallel_max_servers %d, parallel_servers_target %d, cpus %d", r.MaxServers, r.TargetServers, r.CPUs)
		}
		if len(r.Steps) > 0 && r.Role != "server" {
			p("  how the degree was decided (lines of the trace):")
			for _, s := range r.Steps {
				p("    %d: %s", s.Line, s.Text)
			}
		}
		if len(r.Servers) > 0 {
			by := map[int][]string{}
			top := 0
			for _, s := range r.Servers {
				by[s.Set] = append(by[s.Set], fmt.Sprintf("%s (%d)", s.Name, s.Spid))
				top = max(top, s.Set)
			}
			for k := 0; k <= top; k++ {
				if len(by[k]) > 0 {
					p("  server set %d: %s", k, strings.Join(by[k], ", "))
				}
			}
		}
		if r.QCSpid > 0 {
			p("  coordinator: OS process %d of instance %d", r.QCSpid, r.QCInst)
		}
		if r.PGAPeak > 0 {
			p("  PGA in use, largest seen: %s", humanBytes(r.PGAPeak))
		}
		for _, o := range r.Objects {
			p("  object %s: %s blocks in %s (line %d)", o.Name, th64(o.Blocks), pluralN(o.Extents, "extent"), o.Line)
		}
		for j := range r.Work {
			wk := &r.Work[j]
			set := ""
			if wk.Set > 0 {
				set = fmt.Sprintf(" (server set %d)", wk.Set)
			}
			if wk.Granules == 0 {
				note = true
				p("  DFO %d%s: no scan of its own", wk.DFO, set)
			} else {
				ob := ""
				if wk.Object != "" {
					ob = " of " + wk.Object
				}
				p("  DFO %d%s: %s, %s blocks%s", wk.DFO, set, pluralN(wk.Granules, "granule"), th64(wk.Blocks), ob)
			}
			if wk.Granules == 0 {
				rows := [][]string{{"server", "execute sent", "done"}}
				for _, s := range wk.Shares {
					rows = append(rows, []string{s.Name, msText(s.First), msText(s.Done)})
				}
				if r.Role != "server" {
					table(w, indent+"    ", rows, false, true, true)
				}
				continue
			}
			rows := [][]string{{"server", "granules", "blocks", "share", "execute sent", "last granule", "done"}}
			for _, s := range wk.Shares {
				name := s.Name
				if name == "" && r.Role == "server" {
					name = "this server"
				}
				rows = append(rows, []string{name, th64(int64(s.Granules)), th64(s.Blocks), pct(s.Blocks, wk.Blocks), msText(s.First), msText(s.Last), msText(s.Done)})
			}
			table(w, indent+"    ", rows, false, true, true, true, true, true, true)
		}
		for _, c := range r.Checks {
			switch c.State {
			case "match":
				p("  check: %s: %s, matches", c.What, th64(c.Computed))
			case "differ":
				p("  check: %s: %s against %s, differs by %s", c.What, th64(c.Computed), th64(*c.Printed), th64(c.Diff))
			default:
				p("  check: %s: %s of %s; %s", c.What, th64(c.Computed), th64(*c.Printed), c.Reason)
			}
		}
	}
	if x.RunsOmitted > 0 {
		p("%s more parallelizers not listed", thousands(x.RunsOmitted))
	}
	if note {
		fmt.Fprintln(w)
		p("%s", PXWorkNote)
	}
}
