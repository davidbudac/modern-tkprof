package diag

import (
	"bytes"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// The reading of an SGA memory summary (docs/trace-format-diag.md § SGA memory summary, ORA-04031): what the
// failed request was, which allocations and which containers hold the shared pool, how it is laid out in
// extents, and how the SGA's components were resized. Two dumps print these tables:
//
//	Begin Heap Summary Statistics Dump   the immediate dump sga_summary: the tables of the shared pool
//	Begin 4031 Diagnostic Information    the first part of an ORA-04031 incident: the request, all pools, the
//	                                     components and their resizes, beside process and session state
//
// A name in the tables is 27 characters and a number of 4 digits after it. The number is the container id:
// the dump's rows are those of V$SGASTAT by CON_ID (checked on the lab, 2026-12-21). "free memory" has none.
//
// The exact list ("Memory Utilization of Subpool N") covers every byte: its rows and "sum of smaller
// allocations" add up to the extents of the pool (Checks). It does so in all lab samples, which have one
// sub-pool each.

const (
	// SGARowCap bounds the rows of the exact list (the lab's have about 760).
	SGARowCap = 5000
	// memErrorBack is how far above a memory block its error is looked for (an incident file has it 9 lines up).
	memErrorBack = 40
)

// SGAFreeNote is what the free memory of the dump does not say.
const SGAFreeNote = "Free memory is one number for the whole pool. The dump does not say how large the free chunks are or which extents they are in, so it does not show whether a request of this size would have fitted."

// SGAFreeNoteReserved stands in for it when the dump has the reserved table, whose totals give the free memory per
// sub-pool and duration. No lab ORA-04031 has it; the dump sga_summary does.
const SGAFreeNoteReserved = "The dump gives the free memory per sub-pool and duration, not how large the free chunks are, so it does not show whether a request of this size would have fitted."

// SGASummary is the reading of an sga-summary node.
type SGASummary struct {
	Kind  string `json:"kind"` // "sga-summary"
	Node  string `json:"node"`
	From  int    `json:"from"`
	To    int    `json:"to"`
	Lines int    `json:"lines"`
	Cut   bool   `json:"cut,omitempty"` // the end line was not reached

	// Error is the ORA-04031 the dump was written for, Request the block's own account of it.
	Error    *MemError   `json:"error,omitempty"`
	Request  *SGARequest `json:"request,omitempty"`
	Settings []PGAKV     `json:"settings"` // the block's own settings: how often it is written, when it was last

	Pools []SGAPool `json:"pools"` // the largest uses per pool, rounded as printed
	// Names is the exact list, most bytes first; Smaller what it sums up as "sum of smaller allocations";
	// Bytes the sum of all (with Smaller); Free its "free memory" row.
	Names        []SGAName `json:"names"`
	NamesLine    int       `json:"namesLine,omitempty"`
	NamesOmitted int       `json:"namesOmitted,omitempty"`
	Smaller      int64     `json:"smaller"`
	SmallerLine  int       `json:"smallerLine,omitempty"`
	Bytes        int64     `json:"bytes"`
	Free         int64     `json:"free"`
	Subpools     int       `json:"subpools"`

	PDBs        []SGAPDB       `json:"pdbs"`
	Extents     []SGAExtents   `json:"extents"`
	ExtentTotal *int           `json:"extentTotal,omitempty"` // "total heap extent count = 68"
	GranuleSize int64          `json:"granuleSize,omitempty"`
	Reserved    []SGAReserved  `json:"reserved"`
	StateObj    *SGAStateObj   `json:"stateObjects,omitempty"`
	Components  []SGAComponent `json:"components"`

	Checks []HeapCheck `json:"checks"`
	Note   string      `json:"note,omitempty"` // SGAFreeNote or SGAFreeNoteReserved, when the dump has a request

	extentLine int // the line of ExtentTotal
}

// ReadingKind is "sga-summary".
func (*SGASummary) ReadingKind() string { return ReadingSGASummary }

// MemError is the error a memory dump was written for: ORA-04031, ORA-04030 or ORA-04036, with what its
// message says (the fields are empty when the message has another form, as in another language).
type MemError struct {
	Line    int    `json:"line"`
	Code    string `json:"code"` // "ORA-04031"
	Text    string `json:"text"`
	Bytes   int64  `json:"bytes,omitempty"`   // the bytes asked for
	Pool    string `json:"pool,omitempty"`    // "shared pool" (ORA-04031)
	Object  string `json:"object,omitempty"`  // what it was for: "select value$ from sys.props..." (ORA-04031)
	Heap    string `json:"heap,omitempty"`    // "SQLA"
	Comment string `json:"comment,omitempty"` // "tmp"
}

// SGARequest is the "Allocation Request Summary" of an ORA-04031 block.
type SGARequest struct {
	Line    int    `json:"line"`
	Comment string `json:"comment"` // "Allocation request for: tmp"
	Heap    string `json:"heap"`    // "Requested from SQLA, Heap: 0x94c279d0, size: 40"
	Desc    string `json:"desc"`
	Bytes   int64  `json:"bytes"`
	// Subpool and Duration say which extents the heap takes its memory from (idx= and dur= of its header, the
	// pair of "pool (1,3): extent count"); absent when the header has none (idx=0).
	Subpool  *int `json:"subpool,omitempty"`
	Duration *int `json:"duration,omitempty"`
	HeapLine int  `json:"heapLine,omitempty"` // its HEAP DUMP header
}

// SGAPool is "TOP n MEMORY USES FOR pool" and "TOP n MAXIMUM MEMORY USES FOR pool".
type SGAPool struct {
	Name  string   `json:"name"` // as printed: "SGA HEAP" (the shared pool), "LARGE POOL"
	Line  int      `json:"line"`
	Rows  []SGAUse `json:"rows"`
	Free  *PGASize `json:"free,omitempty"`  // "Total free memory"
	Alloc *PGASize `json:"alloc,omitempty"` // "Total memory alloc."
	Total *PGASize `json:"total,omitempty"` // "Grand total"
}

// SGAUse is an allocation of the two lists: its size now and the most it has been.
type SGAUse struct {
	Name    string   `json:"name"`
	PDB     *int     `json:"pdb,omitempty"`
	Line    int      `json:"line"`
	Size    *PGASize `json:"size,omitempty"` // absent when it is only in the list of the maxima
	Percent *int     `json:"percent,omitempty"`
	Max     *PGASize `json:"max,omitempty"` // absent when it is only in the list of the sizes now
}

// SGAName is a row of the exact list.
type SGAName struct {
	Line    int    `json:"line"`
	Subpool int    `json:"subpool"`
	Name    string `json:"name"`
	PDB     *int   `json:"pdb,omitempty"` // container id; absent for free memory
	Bytes   int64  `json:"bytes"`
	Max     int64  `json:"max"`
	Chunks  int    `json:"chunks"`
}

// SGAPDB is a row of "PDB USAGE IN THE SHARED POOL"; Listed is the sum of the exact list's rows with its number.
type SGAPDB struct {
	Line     int     `json:"line"`
	ID       int     `json:"id"`
	Total    PGASize `json:"total"`
	Uncached PGASize `json:"uncached"`
	Cached   PGASize `json:"cached"`
	Listed   int64   `json:"listed"`
}

// SGAExtents is "pool (1,3): extent count = 39".
type SGAExtents struct {
	Line     int `json:"line"`
	Subpool  int `json:"subpool"`
	Duration int `json:"duration"`
	Count    int `json:"count"`
}

// SGAReserved is a line of "RESERVED FREE MEMORY USAGE": a reserved list, or the totals of a sub-pool and
// duration, which alone have the memory and the free memory.
type SGAReserved struct {
	Line         int    `json:"line"`
	Subpool      int    `json:"subpool"`
	Duration     int    `json:"duration"`
	List         string `json:"list"` // default, medium, large; "Totals"
	Memory       *int64 `json:"memory,omitempty"`
	Free         *int64 `json:"free,omitempty"`
	Reserved     int64  `json:"reserved"`
	ReservedFree int64  `json:"reservedFree"`
	ReservedUsed int64  `json:"reservedUsed"`
}

// SGAStateObj is "SO PRIVATE SGA MEMORY BREAKDOWN": the state objects in the SGA.
type SGAStateObj struct {
	Line      int           `json:"line"`
	Total     SGACount      `json:"total"`
	Allocated SGACount      `json:"allocated"`
	Free      SGACount      `json:"free"`
	Rows      []SGAStateRow `json:"rows"`
}

// SGACount is "95094 =    12 MB".
type SGACount struct {
	Count int     `json:"count"`
	Size  PGASize `json:"size"`
}

// SGAStateRow is a type of state object.
type SGAStateRow struct {
	Line     int     `json:"line"`
	Type     string  `json:"type"`
	InUse    int     `json:"inUse"`
	NotInUse int     `json:"notInUse"`
	Free     int     `json:"free"`
	Total    int     `json:"total"`
	Size     PGASize `json:"size"`
	Percent  int     `json:"percent"`
}

// SGAComponent is a component of the SGA: its granules now ("COMPONENT NAME : shared pool, curnum=68, ...") and
// what the resize history sums up ("shared pool   start 1040 MB  now 1088 MB  6 grows   0 shrinks").
type SGAComponent struct {
	Name       string   `json:"name"`
	Line       int      `json:"line,omitempty"`
	Granules   *int     `json:"granules,omitempty"`
	Target     *int     `json:"target,omitempty"`
	Min        *int     `json:"min,omitempty"`
	Start      *PGASize `json:"start,omitempty"`
	Now        *PGASize `json:"now,omitempty"`
	Grows      int      `json:"grows"`
	Shrinks    int      `json:"shrinks"`
	ResizeLine int      `json:"resizeLine,omitempty"`
}

var (
	reSGATop     = regexp.MustCompile(`^TOP \d+ (MAXIMUM )?MEMORY USES FOR (.+)$`)
	reSGAUse     = regexp.MustCompile(`^"(.{27})(\d{4}|\s{4})"\s+` + reSize + `(?:\s+(\d+)%)?\s*$`)
	reSGATotal   = regexp.MustCompile(`^(Total free memory|Total memory alloc\.|Grand total)\s+` + reSize + `\s*$`)
	reSGAName    = regexp.MustCompile(`^"(.{27})(\d{4}|\s{4})"\s+(\d+)\s+(\d+)\s+(\d+)\s*$`)
	reSGASmaller = regexp.MustCompile(`^"sum of smaller allocations\s*"\s+(\d+)\s*$`)
	reSGASub     = regexp.MustCompile(`^Memory Utilization of Subpool (\d+)\b`)
	reSGAPDB     = regexp.MustCompile(`^\s*(\d+)\s+` + reSize + `\s+` + reSize + `\s+` + reSize + `\s`)
	reSGAExt     = regexp.MustCompile(`^pool \((\d+),(\d+)\): extent count = (\d+)\s*$`)
	reSGAExtAll  = regexp.MustCompile(`^total heap extent count = (\d+)\s*$`)
	reSGAPlace   = regexp.MustCompile(`^sga\((\d+),(\d+)\)\s+(.*)$`)
	reSGACount   = regexp.MustCompile(`^(TOTAL|ALLOCATED|FREE):\s+(\d+) =\s+` + reSize + `\s*$`)
	reSGAState   = regexp.MustCompile(`^(.{20}) \|\s+(\d+) \|\s+(\d+) \|\s+(\d+) \|\s+(\d+) =\s+` + reSize + `\s+(\d+)%\s*$`)
	reSGAReq     = regexp.MustCompile(`^\s*Requested from (.*?),\s+Heap:\s+(\S+?),\s+size:\s+(\d+)\s*$`)
	reSGAPlaceOf = regexp.MustCompile(`\bidx=(-?\d+), dur=(-?\d+)`)
	reSGAGranule = regexp.MustCompile(`(?:\(granule size |^GRANULE SIZE is )(\d+)`)
	reSGAComp    = regexp.MustCompile(`^COMPONENT NAME : (.+?), curnum=(\d+),.*?\btgt=(\d+), min=(\d+)`)
	reSGAResize  = regexp.MustCompile(`^(\S.*?)\s+start\s+` + reSize + `\s+now\s+` + reSize + `\s+(\d+) grows?\s+(\d+) shrinks?\s*$`)
	reORA4031    = regexp.MustCompile(`unable to allocate (\d+) bytes of shared memory \("(.*?)","(.*)","(.*?)","(.*?)"\)`)
	reORA4030    = regexp.MustCompile(`out of process memory when trying to allocate (\d+) bytes \((.*),(.*?)\)`)
)

// memError parses the line of an out-of-memory error; nil for any other line.
func memError(n int, line string) *MemError {
	if len(line) < 9 || line[:4] != "ORA-" {
		return nil
	}
	switch line[:9] {
	case "ORA-04030", "ORA-04031", "ORA-04036":
	default:
		return nil
	}
	e := &MemError{Line: n, Code: line[:9], Text: trunc(strings.TrimRight(line, " \r"), 1000)}
	if m := reORA4031.FindStringSubmatch(line); m != nil {
		e.Bytes, _ = strconv.ParseInt(m[1], 10, 64)
		e.Pool, e.Object, e.Heap, e.Comment = m[2], m[3], m[4], m[5]
	} else if m := reORA4030.FindStringSubmatch(line); m != nil {
		e.Bytes, _ = strconv.ParseInt(m[1], 10, 64)
		e.Heap, e.Comment = strings.TrimSpace(m[2]), strings.TrimSpace(m[3])
	}
	return e
}

// memErrorAbove finds the last out-of-memory error in the lines above a block.
func (r *Reader) memErrorAbove(from int) (*MemError, error) {
	var out *MemError
	if from <= 1 {
		return nil, nil
	}
	err := scanLines(r.src, max(1, from-memErrorBack), from-1, func(n int, _, line, _ []byte) {
		if e := memError(n, string(line)); e != nil {
			out = e
		}
	})
	return out, err
}

// startsAs: the node's first line, or the one after the rule it begins with, starts a section of this kind.
func (r *Reader) startsAs(from, to int, k trace.SectionKind) bool {
	raw, err := r.src.Read(from, min(2, to-from+1))
	if err != nil {
		return false
	}
	for i, l := range splitLines(raw) {
		if got, ok := trace.IsSectionStart(l); ok {
			return got == k
		}
		if i == 0 && !isRule(l) {
			return false
		}
	}
	return false
}

type sgaBlock uint8

const (
	sbNone sgaBlock = iota
	sbRequest
	sbPool
	sbNames
	sbPDB
	sbReserved
	sbState
	sbRaw
)

func pdbOf(s string) *int {
	if v, err := strconv.Atoi(s); err == nil {
		return &v
	}
	return nil
}

func intAt(s string) int     { v, _ := strconv.Atoi(s); return v }
func int64At(s string) int64 { v, _ := strconv.ParseInt(s, 10, 64); return v }
func intPtr(s string) *int   { v := intAt(s); return &v }

// sgaSummary reads the sga-summary node (lines from..to).
func (r *Reader) sgaSummary(id string, from, to int) (Reading, error) {
	if !r.startsAs(from, to, trace.SectionSGASummary) {
		return nil, wrapNoNode(id)
	}
	s := &SGASummary{Kind: ReadingSGASummary, Node: id, From: from, To: to, Lines: to - from + 1, Cut: true, Settings: []PGAKV{}, Pools: []SGAPool{},
		Names: []SGAName{}, PDBs: []SGAPDB{}, Extents: []SGAExtents{}, Reserved: []SGAReserved{}, Components: []SGAComponent{}, Checks: []HeapCheck{}}
	var err error
	if s.Error, err = r.memErrorAbove(from); err != nil {
		return nil, err
	}
	blk := sbNone
	var pool *SGAPool
	maxima := false
	subpool := 0
	subpools := map[int]bool{}
	place := [2]int{}
	heapDesc, heapLine := "", 0
	end := endSGASummary

	line := func(n int, prev, l, next []byte) {
		if n == from || n == from+1 {
			if is4031Start(l) {
				end = endSGA4031
			}
		}
		if hit, _ := end.matchesEnd(l, n, from); hit {
			s.Cut = false
			return
		}
		if len(l) == 0 {
			return
		}
		if blk == sbRaw { // raw memory: only the resize operations' end leads out of it
			if bytes.HasPrefix(l, []byte("Done Dumping transfer")) {
				blk = sbNone
			}
			return
		}
		t := strings.TrimRight(string(l), " \r")
		switch l[0] {
		case 'T':
			if m := reSGATop.FindStringSubmatch(t); m != nil {
				blk, maxima, pool = sbPool, m[1] != "", s.pool(m[2], n)
				return
			}
		case 'M':
			if m := reSGASub.FindStringSubmatch(t); m != nil {
				blk, subpool = sbNames, intAt(m[1])
				subpools[subpool] = true
				if s.NamesLine == 0 {
					s.NamesLine = n
				}
				return
			}
		case 'P':
			if t == "PDB USAGE IN THE SHARED POOL" {
				blk = sbPDB
				return
			}
		case 'R':
			if t == "RESERVED FREE MEMORY USAGE" {
				blk = sbReserved
				return
			}
		case 'S':
			if t == "SO PRIVATE SGA MEMORY BREAKDOWN" {
				blk = sbState
				if s.StateObj == nil {
					s.StateObj = &SGAStateObj{Line: n, Rows: []SGAStateRow{}}
				}
				return
			}
			if strings.HasPrefix(t, "Subheap has") {
				return
			}
		case 'A':
			if strings.HasPrefix(t, "Allocation Request Summary") && s.Request == nil {
				blk = sbRequest
				return
			}
		case 'D':
			if strings.HasPrefix(t, "Dumping last ") && strings.Contains(t, "granules") {
				blk = sbRaw
				return
			}
		case 'H':
			// HEAP DUMP heap name="SQLA"  desc=0x94c279d0: the headers of the pool's heap and of the one that asked
			if i := strings.Index(t, "desc="); i > 0 && strings.HasPrefix(t, "HEAP DUMP heap name=") {
				heapDesc, heapLine = strings.TrimSpace(t[i+5:]), n
				blk = sbNone
				return
			}
		case 'p', 't':
			if m := reSGAExt.FindStringSubmatch(t); m != nil {
				s.Extents = append(s.Extents, SGAExtents{Line: n, Subpool: intAt(m[1]), Duration: intAt(m[2]), Count: intAt(m[3])})
				return
			}
			if m := reSGAExtAll.FindStringSubmatch(t); m != nil {
				v := intAt(m[1])
				if s.ExtentTotal != nil {
					v += *s.ExtentTotal
				}
				s.ExtentTotal, s.extentLine = &v, n
				return
			}
		case 'C':
			if m := reSGAComp.FindStringSubmatch(t); m != nil {
				c := s.component(m[1])
				if c.Granules == nil {
					c.Line, c.Granules, c.Target, c.Min = n, intPtr(m[2]), intPtr(m[3]), intPtr(m[4])
				}
				return
			}
		}
		if s.GranuleSize == 0 && (l[0] == 'G' || l[0] == ' ') {
			if m := reSGAGranule.FindStringSubmatch(t); m != nil {
				s.GranuleSize = int64At(m[1])
				return
			}
		}
		if heapLine > 0 {
			if n-heapLine > 8 {
				heapLine = 0
			} else if m := reSGAPlaceOf.FindStringSubmatch(t); m != nil {
				if q := s.Request; q != nil && q.Desc == heapDesc && q.HeapLine == 0 {
					q.HeapLine = heapLine
					if m[1] != "0" && m[2] != "-1" {
						q.Subpool, q.Duration = intPtr(m[1]), intPtr(m[2])
					}
				}
				heapLine = 0
			}
		}
		if l[0] == '=' && blk != sbNone && blk != sbRequest { // the rule under a table; a title's lower rule is one of its own block
			if prev != nil && !strings.HasPrefix(string(prev), "Memory Util") {
				if blk != sbPool || len(pool.Rows) > 0 {
					blk = sbNone
				}
			}
			return
		}
		switch blk {
		case sbRequest:
			s.requestLine(n, t)
		case sbPool:
			if m := reSGAUse.FindStringSubmatch(t); m != nil {
				pool.add(n, strings.TrimSpace(m[1]), pdbOf(m[2]), sizeAt(m, 3), m[5], maxima)
			} else if m := reSGATotal.FindStringSubmatch(t); m != nil {
				sz := sizeAt(m, 2)
				switch m[1] {
				case "Total free memory":
					pool.Free = &sz
				case "Grand total":
					pool.Total = &sz
				default:
					pool.Alloc = &sz
				}
			}
		case sbNames:
			if m := reSGAName.FindStringSubmatch(t); m != nil {
				x := SGAName{Line: n, Subpool: subpool, Name: strings.TrimSpace(m[1]), PDB: pdbOf(m[2]), Bytes: int64At(m[3]), Max: int64At(m[4]), Chunks: intAt(m[5])}
				s.Bytes += x.Bytes
				if x.Name == "free memory" && x.PDB == nil {
					s.Free += x.Bytes
				}
				if len(s.Names) >= SGARowCap {
					s.NamesOmitted++
				} else {
					s.Names = append(s.Names, x)
				}
			} else if m := reSGASmaller.FindStringSubmatch(t); m != nil {
				v := int64At(m[1])
				s.Smaller += v
				s.Bytes += v
				s.SmallerLine = n
				blk = sbNone
			}
		case sbPDB:
			if m := reSGAPDB.FindStringSubmatch(t + " "); m != nil {
				s.PDBs = append(s.PDBs, SGAPDB{Line: n, ID: intAt(m[1]), Total: sizeAt(m, 2), Uncached: sizeAt(m, 4), Cached: sizeAt(m, 6)})
			}
		case sbReserved:
			rest := strings.TrimSpace(t)
			if m := reSGAPlace.FindStringSubmatch(t); m != nil {
				place, rest = [2]int{intAt(m[1]), intAt(m[2])}, m[3]
			} else if l[0] != ' ' {
				return
			}
			s.reservedLine(n, place, strings.Fields(rest))
		case sbState:
			if m := reSGACount.FindStringSubmatch(t); m != nil {
				c := SGACount{Count: intAt(m[2]), Size: sizeAt(m, 3)}
				switch m[1] {
				case "TOTAL":
					s.StateObj.Total = c
				case "ALLOCATED":
					s.StateObj.Allocated = c
				default:
					s.StateObj.Free = c
				}
			} else if m := reSGAState.FindStringSubmatch(t); m != nil {
				s.StateObj.Rows = append(s.StateObj.Rows, SGAStateRow{Line: n, Type: strings.TrimSpace(m[1]), InUse: intAt(m[2]), NotInUse: intAt(m[3]), Free: intAt(m[4]),
					Total: intAt(m[5]), Size: sizeAt(m, 6), Percent: intAt(m[8])})
			}
		default:
			if strings.HasSuffix(t, "shrinks") || strings.HasSuffix(t, "shrink") {
				if m := reSGAResize.FindStringSubmatch(t); m != nil {
					c := s.component(m[1])
					a, b := sizeAt(m, 2), sizeAt(m, 4)
					c.Start, c.Now, c.Grows, c.Shrinks, c.ResizeLine = &a, &b, intAt(m[6]), intAt(m[7]), n
				}
			}
		}
	}
	if err := scanLines(r.src, from, to, line); err != nil {
		return nil, err
	}
	s.Subpools = len(subpools)
	for i := range s.PDBs {
		for _, x := range s.Names {
			if x.PDB != nil && *x.PDB == s.PDBs[i].ID {
				s.PDBs[i].Listed += x.Bytes
			}
		}
	}
	slices.SortStableFunc(s.Names, func(a, b SGAName) int { return int(min(1, max(-1, b.Bytes-a.Bytes))) })
	s.check()
	if s.Request != nil {
		s.Note = SGAFreeNote
		if slices.ContainsFunc(s.Reserved, func(r SGAReserved) bool { return r.Free != nil }) {
			s.Note = SGAFreeNoteReserved
		}
	}
	return s, nil
}

// requestLine reads a line of the "Allocation Request Summary".
func (s *SGASummary) requestLine(n int, t string) {
	if strings.HasPrefix(t, "Allocation request for:") {
		s.Request = &SGARequest{Line: n, Comment: strings.TrimSpace(t[len("Allocation request for:"):])}
		return
	}
	if q := s.Request; q != nil {
		if m := reSGAReq.FindStringSubmatch(t); m != nil {
			q.Heap, q.Desc, q.Bytes = strings.TrimSpace(m[1]), m[2], int64At(m[3])
		}
		return
	}
	i := strings.IndexAny(t, "=:")
	if i <= 0 || len(s.Settings) >= 20 || isRule([]byte(t)) {
		return
	}
	s.Settings = append(s.Settings, PGAKV{Line: n, Name: strings.TrimSpace(t[:i]), Value: strings.TrimSpace(t[i+1:])})
}

// pool is the pool with this printed name.
func (s *SGASummary) pool(name string, n int) *SGAPool {
	for i := range s.Pools {
		if s.Pools[i].Name == name {
			return &s.Pools[i]
		}
	}
	s.Pools = append(s.Pools, SGAPool{Name: name, Line: n, Rows: []SGAUse{}})
	return &s.Pools[len(s.Pools)-1]
}

// add puts a row of one of the pool's lists: the block prints the first 10 and then the first 20 again.
func (p *SGAPool) add(n int, name string, pdb *int, sz PGASize, percent string, maxima bool) {
	var u *SGAUse
	for i := range p.Rows {
		if x := &p.Rows[i]; x.Name == name && (x.PDB == nil) == (pdb == nil) && (pdb == nil || *x.PDB == *pdb) {
			u = x
			break
		}
	}
	if u == nil {
		p.Rows = append(p.Rows, SGAUse{Name: name, PDB: pdb, Line: n})
		u = &p.Rows[len(p.Rows)-1]
	}
	switch {
	case maxima && u.Max == nil:
		u.Max = &sz
	case !maxima && u.Size == nil:
		u.Size = &sz
		if percent != "" {
			u.Percent = intPtr(percent)
		}
	}
}

func (s *SGASummary) component(name string) *SGAComponent {
	for i := range s.Components {
		if s.Components[i].Name == name {
			return &s.Components[i]
		}
	}
	s.Components = append(s.Components, SGAComponent{Name: name})
	return &s.Components[len(s.Components)-1]
}

// reservedLine: "default 8493312 486608 8006704" or "Totals 385875968 26680088 19519016 9582168 9936848".
func (s *SGASummary) reservedLine(n int, place [2]int, f []string) {
	if len(f) < 4 || place == ([2]int{}) {
		return
	}
	v := make([]int64, 0, 5)
	for _, x := range f[1:] {
		k, err := strconv.ParseInt(x, 10, 64)
		if err != nil {
			return
		}
		v = append(v, k)
	}
	x := SGAReserved{Line: n, Subpool: place[0], Duration: place[1], List: f[0]}
	switch {
	case f[0] == "Totals" && len(v) == 5:
		x.Memory, x.Free = &v[0], &v[1]
		v = v[2:]
	case len(v) != 3:
		return
	}
	x.Reserved, x.ReservedFree, x.ReservedUsed = v[0], v[1], v[2]
	s.Reserved = append(s.Reserved, x)
}

// check holds the exact list against the extents.
func (s *SGASummary) check() {
	put := func(name, what string, computed int64, printed *int64, line int, reason string) {
		c := HeapCheck{Name: name, What: what, State: CheckNone, Computed: computed, Printed: printed, Line: line, Reason: reason}
		if printed != nil {
			if c.Diff = computed - *printed; c.Diff == 0 {
				c.State = CheckMatch
			} else {
				c.State = CheckDiffer
			}
		}
		s.Checks = append(s.Checks, c)
	}
	extents, last := 0, 0
	for _, e := range s.Extents {
		extents += e.Count
		last = e.Line
	}
	if s.NamesLine > 0 {
		const what = "the allocations by name and the smaller ones against the pool's extents"
		var mem int64
		memLine := 0
		for _, x := range s.Reserved {
			if x.Memory != nil {
				mem += *x.Memory
				memLine = x.Line
			}
		}
		switch {
		case s.SmallerLine == 0:
			put("sga-names", what, s.Bytes, nil, 0, "the list is cut short")
		case mem > 0:
			put("sga-names", what, s.Bytes, &mem, memLine, "")
		case s.GranuleSize > 0 && extents > 0:
			v := int64(extents) * s.GranuleSize
			put("sga-names", what, s.Bytes, &v, last, "")
		default:
			put("sga-names", what, s.Bytes, nil, 0, "the dump prints neither the size of an extent nor the memory of the pool")
		}
	}
	if s.ExtentTotal != nil {
		v := int64(*s.ExtentTotal)
		put("sga-extents", "the extents by sub-pool and duration against the total", int64(extents), &v, s.extentLine, "")
	}
}
