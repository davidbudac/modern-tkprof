package model

import (
	"fmt"
	"slices"
	"strings"
	"time"
)

// Clocks of a trace set.
//
// A tim is microseconds on the clock of the host that wrote the line; it is
// reset when the host boots. Tim values of two files compare only when both
// were written on one clock. Every `*** timestamp` line followed by a tim gives
// a lower bound of the file's wall-minus-tim offset (the stamp is written
// before the line that carries the tim): the largest of these bounds is the
// file's offset. Files of one clock have offsets within a few milliseconds of
// each other; files of different hosts or boots differ by the clocks' drift or
// by the time between the boots.
//
// The tims are not shifted onto one clock: a spilled session cannot be
// rewritten, and an offset estimated from one stamp is only as good as that
// stamp. Instead every file carries its clock number (FileEntry.Clock), the
// set check says when there is more than one, and PX slaves attach only to a
// coordinator on their own clock.

// SetNotePrefix starts every note of the set check (setCheck): the text report
// shows these notes; other Diag.Notes are details.
const SetNotePrefix = "set: "

const (
	// clockTolUs is how far apart the offsets of files written on one clock may
	// be. Measured on the lab sets: within 3.3 ms (300 sessions), and within
	// 0.5 s for a trcsess-merged file, whose stamps come from several processes.
	clockTolUs = 1_000_000
	// staleUs: an anchor whose offset is this much below the offset of the next
	// anchor of its file came from a stale stamp. Oracle writes a stamp when it
	// opens the file; a process that then stays idle (a PX slave waiting for
	// work) writes its next line hours later, and that line's tim is paired
	// with the old stamp.
	staleUs = 60_000_000
)

// fixStaleAnchors gives a stale anchor the offset of the next anchor of its
// process (its file, then the next file of its chain), and recomputes the wall
// clock of the files it changed. An anchor is stale when its offset is more
// than staleUs below the next anchor's and it is the first anchor of its
// process or also that far below the one before it: a forward step of the wall
// clock (a clock set) lowers every anchor before the step against the ones
// after it, but not against its predecessor. Offsets are compared as parsed.
func (m *Model) fixStaleAnchors() {
	a, fs := m.anchors, m.File.Files
	if len(a) < 2 {
		return
	}
	orig := make([]int64, len(a))
	for i := range a {
		orig[i] = a[i].off
	}
	same := func(i, j int) bool { return fs[a[i].file].Chain == fs[a[j].file].Chain }
	type fix struct {
		n   int
		gap int64
	}
	fixed := map[int32]*fix{}
	var order []int32
	for i := 0; i+1 < len(a); i++ {
		if !same(i, i+1) || orig[i+1]-orig[i] <= staleUs {
			continue
		}
		if i > 0 && same(i-1, i) && orig[i-1]-orig[i] <= staleUs {
			continue // as high as its predecessor: the clock stepped forward after it
		}
		a[i].off = orig[i+1]
		f := fixed[a[i].file]
		if f == nil {
			f = &fix{}
			fixed[a[i].file] = f
			order = append(order, a[i].file)
		}
		f.n++
		f.gap = max(f.gap, orig[i+1]-orig[i])
	}
	for _, fi := range order {
		f, fe := fixed[fi], &m.File.Files[fi]
		stamps := "a time stamp " + fmtGap(f.gap)
		if f.n > 1 {
			stamps = fmt.Sprintf("%d time stamps up to %s", f.n, fmtGap(f.gap))
		}
		m.Diag.Notes = append(m.Diag.Notes, fmt.Sprintf("%s: %s behind the next stamp for the same tims; wall clock from the next stamp", fe.Name, stamps))
		first, last, ok := m.fileOffsets(fi)
		if !ok {
			continue
		}
		fe.offsetUs, fe.offsetSet = first, true
		if fe.FirstTim != 0 {
			fe.FirstWallUs = fe.FirstTim + first
		}
		if fe.LastTim != 0 {
			fe.LastWallUs = fe.LastTim + last
		}
	}
	if len(order) > 0 && len(m.File.Files) == 1 && m.Span.FirstTim != 0 {
		m.Span.FirstWallUs = m.Span.FirstTim + a[0].off
	}
}

// fileOffsets returns the offsets of the first and the last anchor of a file.
func (m *Model) fileOffsets(f int32) (first, last int64, ok bool) {
	for _, x := range m.anchors {
		if x.file == f {
			if !ok {
				first, ok = x.off, true
			}
			last = x.off
		}
	}
	return first, last, ok
}

// setClocks numbers the tim clocks of a set (FileEntry.Clock) and anchors the
// span's wall clock with the offsets of the files that hold its first and last
// tim. The files of a chain are one process and share a clock; a chain without
// any time stamp joins the first file's clock.
func (m *Model) setClocks() {
	fs := m.File.Files
	type unit struct {
		off int64 // the largest anchor offset of the unit's files
		ok  bool
	}
	var units []unit
	byChain := map[int]int{}
	for i := range fs {
		u, seen := byChain[fs[i].Chain]
		if !seen {
			u = len(units)
			byChain[fs[i].Chain] = u
			units = append(units, unit{})
		}
	}
	for _, a := range m.anchors {
		u := &units[byChain[fs[a.file].Chain]]
		if !u.ok || a.off > u.off {
			u.off, u.ok = a.off, true
		}
	}
	// single linkage over the sorted offsets: neighbours within clockTolUs share a clock
	order := make([]int, 0, len(units))
	for i := range units {
		if units[i].ok {
			order = append(order, i)
		}
	}
	slices.SortFunc(order, func(x, y int) int {
		if units[x].off < units[y].off {
			return -1
		}
		if units[x].off > units[y].off {
			return 1
		}
		return 0
	})
	group := make([]int, len(units))
	for i := range group {
		group[i] = -1
	}
	g := -1
	for k, u := range order {
		if k == 0 || units[u].off-units[order[k-1]].off > clockTolUs {
			g++
		}
		group[u] = g
	}
	// number the clocks in parse order: clock 0 is the clock of the first file
	// with a stamp; units without a stamp join clock 0
	num := map[int]int{}
	clockOf := func(u int) int {
		if group[u] < 0 {
			return 0
		}
		c, ok := num[group[u]]
		if !ok {
			c = len(num)
			num[group[u]] = c
		}
		return c
	}
	clockOff := map[int]int64{} // the largest offset of each clock: for a file without a stamp of its own
	for i := range fs {
		u := byChain[fs[i].Chain]
		fs[i].Clock = clockOf(u)
		if units[u].ok {
			if o, ok := clockOff[fs[i].Clock]; !ok || units[u].off > o {
				clockOff[fs[i].Clock] = units[u].off
			}
		}
	}
	// the span's walls: the offsets of the files that hold its first and last tim
	for i := range fs {
		if fe := &fs[i]; fe.FirstTim == m.Span.FirstTim {
			if fe.offsetSet {
				m.Span.FirstWallUs = m.Span.FirstTim + fe.offsetUs
			} else if o, ok := clockOff[fe.Clock]; ok {
				m.Span.FirstWallUs = m.Span.FirstTim + o
			}
			break
		}
	}
	for i := range fs {
		if fe := &fs[i]; fe.LastTim == m.Span.LastTim {
			if _, last, ok := m.fileOffsets(int32(i)); ok {
				m.Span.LastWallUs = m.Span.LastTim + last
			} else if o, ok := clockOff[fe.Clock]; ok {
				m.Span.LastWallUs = m.Span.LastTim + o
			}
			break
		}
	}
}

// Clocks is the number of tim clocks of the set (1 for a single file).
func (m *Model) Clocks() int {
	n := 0
	for i := range m.File.Files {
		n = max(n, m.File.Files[i].Clock+1)
	}
	return max(n, 1)
}

// WallRange is the wall clock from the earliest to the latest line of the
// files (all when in is nil), each file on its own clock (0, 0 when none has
// a stamp). Across clocks it is the only honest extent of a set; on one clock
// it is the span's.
func (m *Model) WallRange(in func(file int) bool) (first, last int64) {
	for i := range m.File.Files {
		fe := &m.File.Files[i]
		if in != nil && !in(i) {
			continue
		}
		if fe.FirstWallUs != 0 && (first == 0 || fe.FirstWallUs < first) {
			first = fe.FirstWallUs
		}
		if fe.LastWallUs > last {
			last = fe.LastWallUs
		}
	}
	return first, last
}

// setCheck notes what a set mixes: tim clocks, databases, instances, hosts,
// Oracle versions. Values a header does not give are neutral.
func (m *Model) setCheck() {
	fs := m.File.Files
	if n := m.Clocks(); n > 1 {
		offs := make([]int64, n)
		has := make([]bool, n)
		groups := make([][]string, n)
		for i := range fs {
			groups[fs[i].Clock] = append(groups[fs[i].Clock], fs[i].Name)
		}
		for _, a := range m.anchors {
			c := fs[a.file].Clock
			if !has[c] || a.off > offs[c] {
				offs[c], has[c] = a.off, true
			}
		}
		lo, hi := offs[0], offs[0]
		for c := range n {
			if has[c] {
				lo, hi = min(lo, offs[c]), max(hi, offs[c])
			}
		}
		var parts []string
		for c := 1; c < n; c++ {
			parts = append(parts, fmt.Sprintf("clock %d: %s", c+1, listNames(groups[c])))
		}
		m.Diag.Notes = append(m.Diag.Notes, fmt.Sprintf("%sfiles use %d tim clocks (wall-minus-tim offsets up to %s apart); tim values compare only within a clock; %s",
			SetNotePrefix, n, fmtGap(hi-lo), strings.Join(parts, "; ")))
	}
	db := distinct(fs, func(fe *FileEntry) string {
		if fe.DBName == "" && fe.DBID == "" {
			return ""
		}
		if fe.DBID == "" {
			return fe.DBName
		}
		return fmt.Sprintf("%s (id %s)", fe.DBName, fe.DBID)
	})
	if len(db) > 1 {
		m.Diag.Notes = append(m.Diag.Notes, fmt.Sprintf("%sfiles come from %d databases: %s", SetNotePrefix, len(db), strings.Join(db, ", ")))
	}
	if inst := distinct(fs, func(fe *FileEntry) string { return fe.Instance }); len(inst) > 1 {
		m.Diag.Notes = append(m.Diag.Notes, fmt.Sprintf("%sfiles come from %d instances: %s", SetNotePrefix, len(inst), strings.Join(inst, ", ")))
	}
	if host := distinct(fs, func(fe *FileEntry) string { return fe.Node }); len(host) > 1 {
		m.Diag.Notes = append(m.Diag.Notes, fmt.Sprintf("%sfiles come from %d hosts: %s", SetNotePrefix, len(host), strings.Join(host, ", ")))
	}
	if ver := distinct(fs, func(fe *FileEntry) string { return fe.Version }); len(ver) > 1 {
		m.Diag.Notes = append(m.Diag.Notes, fmt.Sprintf("%sfiles come from %d Oracle versions: %s", SetNotePrefix, len(ver), strings.Join(ver, ", ")))
	}
}

// distinct returns the non-empty values of key over the files, in file order.
func distinct(fs []FileEntry, key func(*FileEntry) string) []string {
	var out []string
	for i := range fs {
		if v := key(&fs[i]); v != "" && !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	return out
}

// listNames lists file names, the first three and a count of the rest.
func listNames(names []string) string {
	if len(names) <= 3 {
		return strings.Join(names, ", ")
	}
	return fmt.Sprintf("%s and %d more", strings.Join(names[:3], ", "), len(names)-3)
}

// fmtGap formats a duration in microseconds for a note: seconds below a
// minute, then minutes, hours, days.
func fmtGap(us int64) string {
	d := time.Duration(us) * time.Microsecond
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%.1f s", d.Seconds())
	case d < time.Hour:
		return fmt.Sprintf("%.1f min", d.Minutes())
	case d < 48*time.Hour:
		return fmt.Sprintf("%.1f h", d.Hours())
	default:
		return fmt.Sprintf("%.1f days", d.Hours()/24)
	}
}
