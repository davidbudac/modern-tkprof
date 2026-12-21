package diag

import (
	"fmt"
	"io"
	"strings"
)

// The text of the memory readings an out-of-memory error leaves, for the digest: the SGA memory summary
// (ORA-04031) and the lines about pga_aggregate_limit (ORA-04036).

const (
	digestSGAUses  = 10
	digestSGANames = 20
	digestSGAState = 8
)

// poolName is the pool of a "TOP n MEMORY USES FOR ..." table in the words of V$SGASTAT.
func poolName(printed string) string {
	if printed == "SGA HEAP" {
		return "shared pool"
	}
	return strings.ToLower(printed)
}

func pdbText(p *int) string {
	if p == nil {
		return "-"
	}
	return fmt.Sprint(*p)
}

func sizeText(s *PGASize) string {
	if s == nil {
		return "-"
	}
	return s.Text
}

// writeMemError prints the error a memory dump was written for.
func writeMemError(p func(string, ...any), e *MemError) {
	if e == nil {
		return
	}
	p("  %s (line %d)", e.Text, e.Line)
}

func writeSGAText(w io.Writer, ind string, s *SGASummary) {
	p := func(f string, a ...any) { fmt.Fprintf(w, ind+f+"\n", a...) }
	p("Reading: SGA memory summary")
	writeMemError(p, s.Error)
	if q := s.Request; q != nil {
		at := ""
		if q.Subpool != nil {
			at = fmt.Sprintf(", which takes its memory from sub-pool %d, duration %d", *q.Subpool, *q.Duration)
		}
		p("  request (line %d): %s bytes for %q from heap %q%s", q.Line, th64(q.Bytes), q.Comment, q.Heap, at)
	}
	if len(s.Settings) > 0 {
		var f []string
		for _, k := range s.Settings {
			f = append(f, k.Name+" "+k.Value)
		}
		p("  the dump's settings: %s", strings.Join(f, "; "))
	}
	if s.NamesLine > 0 {
		p("  Shared pool by name (line %d): %s bytes, %s free (%s)", s.NamesLine, th64(s.Bytes), th64(s.Free), pct(s.Free, s.Bytes))
		rows := [][]string{{"name", "container", "bytes", "share", "most", "chunks"}}
		shown := min(digestSGANames, len(s.Names))
		for _, x := range s.Names[:shown] {
			rows = append(rows, []string{x.Name, pdbText(x.PDB), th64(x.Bytes), pct(x.Bytes, s.Bytes), th64(x.Max), th64(int64(x.Chunks))})
		}
		table(w, ind+"    ", rows, false, true, true, true, true, true)
		if rest := len(s.Names) - shown + s.NamesOmitted; rest > 0 {
			p("    %s more names, and %s bytes in smaller allocations", thousands(rest), th64(s.Smaller))
		}
	}
	for _, c := range s.Checks {
		switch c.State {
		case CheckMatch:
			p("  check: %s: %s, matches (line %d)", c.What, th64(c.Computed), c.Line)
		case CheckDiffer:
			p("  check: %s: %s against %s, differs by %s (line %d)", c.What, th64(c.Computed), th64(*c.Printed), signed(c.Diff), c.Line)
		default:
			p("  check: %s: not made, %s", c.What, c.Reason)
		}
	}
	if s.Note != "" {
		p("  %s", s.Note)
	}
	for _, x := range s.Pools {
		if len(x.Rows) == 0 {
			p("  %s (line %d): nothing listed", poolName(x.Name), x.Line)
			continue
		}
		if s.NamesLine > 0 && x.Name == "SGA HEAP" { // the exact list above has all of it
			p("  %s (line %d): %s free, %s allocated, %s in all", poolName(x.Name), x.Line, sizeText(x.Free), sizeText(x.Alloc), sizeText(x.Total))
			continue
		}
		p("  %s (line %d): %s free, %s allocated, %s in all; largest uses:", poolName(x.Name), x.Line, sizeText(x.Free), sizeText(x.Alloc), sizeText(x.Total))
		rows := [][]string{{"name", "container", "now", "most"}}
		for i, u := range x.Rows {
			if i >= digestSGAUses {
				break
			}
			rows = append(rows, []string{u.Name, pdbText(u.PDB), sizeText(u.Size), sizeText(u.Max)})
		}
		table(w, ind+"    ", rows, false, true, true, true)
	}
	if len(s.PDBs) > 0 {
		p("  Shared pool by container (line %d):", s.PDBs[0].Line)
		rows := [][]string{{"container", "total", "uncached", "cached", "listed by name"}}
		for _, x := range s.PDBs {
			rows = append(rows, []string{fmt.Sprint(x.ID), x.Total.Text, x.Uncached.Text, x.Cached.Text, th64(x.Listed)})
		}
		table(w, ind+"    ", rows, true, true, true, true, true)
	}
	if len(s.Extents) > 0 {
		var f []string
		for _, e := range s.Extents {
			f = append(f, fmt.Sprintf("sub-pool %d duration %d: %d", e.Subpool, e.Duration, e.Count))
		}
		g := ""
		if s.GranuleSize > 0 {
			g = " of " + humanBytes(s.GranuleSize) + " each"
		}
		p("  Extents%s: %s", g, strings.Join(f, "; "))
	}
	for _, x := range s.Reserved {
		if x.Memory != nil {
			p("  sub-pool %d duration %d (line %d): %s bytes, %s free; reserved lists %s, %s free", x.Subpool, x.Duration, x.Line, th64(*x.Memory), th64(*x.Free), th64(x.Reserved), th64(x.ReservedFree))
		}
	}
	if len(s.Components) > 0 {
		p("  SGA components:")
		rows := [][]string{{"component", "granules", "target", "at start", "now", "grows", "shrinks"}}
		for _, c := range s.Components {
			g := []string{c.Name, "-", "-", sizeText(c.Start), sizeText(c.Now), "-", "-"}
			if c.Granules != nil {
				g[1], g[2] = fmt.Sprint(*c.Granules), fmt.Sprint(*c.Target)
			}
			if c.ResizeLine > 0 {
				g[5], g[6] = fmt.Sprint(c.Grows), fmt.Sprint(c.Shrinks)
			}
			rows = append(rows, g)
		}
		table(w, ind+"    ", rows, false, true, true, true, true, true, true)
	}
	if o := s.StateObj; o != nil {
		p("  State objects (line %d): %s in %s; the most:", o.Line, thousands(o.Total.Count), o.Total.Size.Text)
		rows := [][]string{{"type", "in use", "not in use", "free", "size"}}
		for i, x := range o.Rows {
			if i >= digestSGAState {
				break
			}
			rows = append(rows, []string{x.Type, thousands(x.InUse), thousands(x.NotInUse), thousands(x.Free), x.Size.Text})
		}
		table(w, ind+"    ", rows, false, true, true, true, true)
	}
	if s.Cut {
		p("  the dump is cut short")
	}
}

// writePGALimit prints what a PGA summary says about pga_aggregate_limit.
func writePGALimit(p func(string, ...any), s *PGASummary) {
	writeMemError(p, s.Error)
	l := s.Limit
	if l == nil {
		return
	}
	p("  %s (line %d)", l.Text, l.Line)
	if l.Used != nil {
		p("  the instance uses %s of PGA, its limit is %s, the most allocated was %s", l.Used.Text, sizeText(l.Limit), sizeText(l.MaxAlloc))
	}
	if l.Allocated > 0 {
		p("  the process had just allocated %s bytes", th64(l.Allocated))
	}
	if l.Untunable != nil {
		p("  process %s holds %s tunable, %s untunable, %s freeable", l.OSPid, sizeText(l.Tunable), l.Untunable.Text, sizeText(l.Freeable))
	}
	if l.SignalLine > 0 {
		p("  ORA-04036 was signalled to it (line %d)", l.SignalLine)
	}
	if l.ShortStack != "" {
		p("  short stack (line %d): %s", l.StackLine, l.ShortStack)
	}
}
