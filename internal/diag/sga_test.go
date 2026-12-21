package diag

import (
	"path/filepath"
	"strings"
	"testing"
)

// memDir holds the whole incident and session files of real ORA-04031 and ORA-04036 errors of the lab. They are
// not in git (they hold other work of that database); the tests that read them are skipped without them.
const memDir = "../../testdata/big/mem-probe"

func memFixture(t *testing.T, name string) *Reader {
	t.Helper()
	p := filepath.Join(memDir, name)
	if m, _ := filepath.Glob(p); len(m) == 0 {
		t.Skip("no " + p)
	}
	return readerOf(t, p)
}

// readingAt gives the reading of this kind that holds a line, with its node.
func readingAt(t *testing.T, r *Reader, line int, kind string) (Node, Reading) {
	t.Helper()
	p, err := r.Path(line)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range p.Nodes {
		if n.Kind == kind {
			rd, err := r.Reading(n.ID)
			if err != nil {
				t.Fatal(err)
			}
			return n, rd
		}
	}
	t.Fatalf("line %d is in no %s: %+v", line, kind, p.Nodes)
	return Node{}, nil
}

// checkSGA: the exact list covers the extents to the byte, and the sums of the reading are those of its rows.
func checkSGA(t *testing.T, s *SGASummary) {
	t.Helper()
	if len(s.Checks) != 2 {
		t.Fatalf("checks %+v", s.Checks)
	}
	for _, c := range s.Checks {
		if c.State != CheckMatch || c.Printed == nil || c.Computed != *c.Printed {
			t.Errorf("check %+v", c)
		}
	}
	sum, free := s.Smaller, int64(0)
	for i, x := range s.Names {
		sum += x.Bytes
		if x.PDB == nil {
			free += x.Bytes
			if x.Name != "free memory" {
				t.Errorf("a name without a container: %+v", x)
			}
		}
		if i > 0 && x.Bytes > s.Names[i-1].Bytes {
			t.Errorf("names not by size at %d", i)
		}
	}
	if sum != s.Bytes || free != s.Free || s.NamesOmitted != 0 {
		t.Errorf("bytes %d (rows %d), free %d (rows %d)", s.Bytes, sum, s.Free, free)
	}
}

func TestSGASummaryOnRequest(t *testing.T) {
	r := readerOf(t, filepath.Join(diagDir, "diag_sga_summary.trc"))
	n, rd := readingAt(t, r, 100, "sga-summary")
	s := rd.(*SGASummary)
	checkSGA(t, s)
	if n.Title != "SGA memory summary" || n.Cut || s.Cut || s.Error != nil || s.Request != nil || s.Note != "" {
		t.Errorf("node %+v, error %v, request %v, cut %v, note %q", n, s.Error, s.Request, s.Cut, s.Note)
	}
	if len(s.Pools) != 1 || s.Pools[0].Name != "SGA HEAP" || s.Pools[0].Total.Text != "1040 MB" || len(s.Pools[0].Rows) < 20 {
		t.Errorf("pools %+v", s.Pools)
	}
	for _, u := range s.Pools[0].Rows {
		if u.Size == nil && u.Max == nil {
			t.Errorf("row without a figure: %+v", u)
		}
	}
	if len(s.PDBs) != 3 || len(s.Extents) != 2 || s.GranuleSize != 0 || s.StateObj == nil || len(s.StateObj.Rows) != 20 {
		t.Errorf("pdbs %+v, extents %+v, granule %d, state objects %+v", s.PDBs, s.Extents, s.GranuleSize, s.StateObj)
	}
	// the reserved lists: three of the first sub-pool, one of the other, and the totals, which cover the pool
	var mem, free int64
	totals := 0
	for _, x := range s.Reserved {
		if x.Memory != nil {
			totals++
			mem += *x.Memory
			free += *x.Free
		}
	}
	if len(s.Reserved) != 6 || totals != 2 || mem != s.Bytes || free <= 0 || free > s.Free {
		t.Errorf("reserved %+v (memory %d of %d, free %d of %d)", s.Reserved, mem, s.Bytes, free, s.Free)
	}
}

// The first 3,252 lines of a real ORA-04031 incident file.
func TestSGASummary4031(t *testing.T) {
	r := readerOf(t, filepath.Join(diagDir, "diag_ora4031_head.trc"))
	n, rd := readingAt(t, r, 1300, "sga-summary")
	s := rd.(*SGASummary)
	checkSGA(t, s)
	if n.Title != "SGA memory summary (ORA-04031)" || n.From != 45 || !n.Cut || !s.Cut {
		t.Errorf("node %+v, cut %v", n, s.Cut)
	}
	if e := s.Error; e == nil || e.Line != 36 || e.Code != "ORA-04031" || e.Bytes != 40 || e.Pool != "shared pool" || e.Object != "select value$ from sys.props..." || e.Heap != "SQLA" || e.Comment != "tmp" {
		t.Errorf("error %+v", e)
	}
	q := s.Request
	if q == nil || q.Comment != "tmp" || q.Heap != "SQLA" || q.Desc != "0x94c279d0" || q.Bytes != 40 || q.Subpool == nil || *q.Subpool != 1 || *q.Duration != 3 || q.HeapLine != 70 || s.Note == "" {
		t.Errorf("request %+v, note %q", q, s.Note)
	}
	if s.GranuleSize != 16777216 || *s.ExtentTotal != 68 || s.Bytes != 68*16777216 || s.Free != 291861752 || len(s.Names) != 726 || s.Subpools != 1 {
		t.Errorf("granule %d, extents %d, bytes %d, free %d, %d names, %d sub-pools", s.GranuleSize, *s.ExtentTotal, s.Bytes, s.Free, len(s.Names), s.Subpools)
	}
	if x := s.Names[0]; x.Name != "SQLA" || *x.PDB != 3 || x.Bytes != 331329768 || x.Max != 527385240 || x.Chunks != 80570 {
		t.Errorf("largest %+v", x)
	}
	if len(s.Settings) != 5 || s.Settings[2].Name != "Dump Interval" || s.Settings[2].Value != "300 seconds" {
		t.Errorf("settings %+v", s.Settings)
	}
	if len(s.Pools) != 4 || len(s.Pools[2].Rows) != 0 || s.Pools[1].Name != "LARGE POOL" || s.Pools[1].Free.Text != "16 MB" {
		t.Errorf("pools %+v", s.Pools)
	}
	if len(s.Components) != 8 || s.Components[0].Name != "shared pool" || *s.Components[0].Granules != 68 || s.Components[0].Start.Text != "1040 MB" || s.Components[0].Grows != 6 {
		t.Errorf("components %+v", s.Components)
	}
	// the container id after a name is the one of the table by container: PDB 3's rows are its 327 MB
	for _, p := range s.PDBs {
		if p.ID == 3 && (p.Total.Text != "327 MB" || p.Listed>>20 != 326 && p.Listed>>20 != 327) {
			t.Errorf("container 3: %+v", p)
		}
	}
	// the incident's own reading links the block, by the node the outline has
	top := r.Scan.Top[1]
	rd, err := r.Reading(top.ID)
	if err != nil {
		t.Fatal(err)
	}
	l := rd.(*CallStack).Links
	if len(l) != 1 || l[0].Node != n.ID || l[0].Kind != "sga-summary" {
		t.Errorf("links %+v", l)
	}
	var b strings.Builder
	if err := WriteDigest(&b, r); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`request (line 59): 40 bytes for "tmp" from heap "SQLA", which takes its memory from sub-pool 1, duration 3`, "nested: SGA memory summary (ORA-04031), lines 45-3251"} {
		if !strings.Contains(b.String(), want) {
			t.Errorf("the digest does not say %q", want)
		}
	}
}

// A process over pga_aggregate_limit, in its own trace file.
func TestPGALimit(t *testing.T) {
	r := readerOf(t, filepath.Join(diagDir, "diag_pga_limit.trc"))
	n, rd := readingAt(t, r, 50, "pga-summary")
	s := rd.(*PGASummary)
	l := s.Limit
	if n.Title != "PGA memory summary (over pga_aggregate_limit)" || n.From != 32 || n.To != 70 || l == nil {
		t.Fatalf("node %+v, limit %+v", n, l)
	}
	if l.Line != 32 || l.Text != "Process has gone over pga_aggregate_limit" || l.Allocated != 65536 || l.OSPid != "81148" || l.Untunable.Text != "6 MB" || l.SignalLine != 0 || l.StackLine != 36 {
		t.Errorf("limit %+v", l)
	}
	if !strings.HasPrefix(l.ShortStack, "ksedsts()+426<-ksm_pga_limit_short_stack()+1094<-") || !strings.HasSuffix(l.ShortStack, "<-__libc_start_call_main()+128") || strings.Contains(l.ShortStack, " ") {
		t.Errorf("short stack %q", l.ShortStack)
	}
	if len(s.Private) != 2 || s.Private[0].Total.Text != "5813 KB" || s.Error != nil || len(s.PrivateAgain) != 0 {
		t.Errorf("private %+v, error %+v, again %v", s.Private, s.Error, s.PrivateAgain)
	}
}

// The whole files, when they are there.
func TestSGASummaryWholeIncident(t *testing.T) {
	for name, want := range map[string][2]int{"cdb1_mmon_1977_i228420.trc": {45, 6535}, "cdb1_ora_5489_i228660.trc": {45, 10902}} {
		t.Run(name, func(t *testing.T) {
			r := memFixture(t, name)
			n, rd := readingAt(t, r, 45, "sga-summary")
			s := rd.(*SGASummary)
			checkSGA(t, s)
			if n.From != want[0] || n.To != want[1] || n.Cut || s.Cut || s.Error == nil || s.Request == nil || s.Request.Bytes != s.Error.Bytes || s.Request.Comment != s.Error.Comment {
				t.Errorf("node %+v, cut %v, error %+v, request %+v", n, s.Cut, s.Error, s.Request)
			}
			checkNodes(t, name, r, 3)
		})
	}
}

func TestPGALimitIncident(t *testing.T) {
	r := memFixture(t, "cdb1_j000_71383_i231144.trc")
	n, rd := readingAt(t, r, 50, "pga-summary")
	s := rd.(*PGASummary)
	if n.From != 43 || n.Title != "PGA memory summary (ORA-04036)" || s.Error == nil || s.Error.Line != 36 {
		t.Errorf("node %+v, error %+v", n, s.Error)
	}
	if l := s.Limit; l == nil || l.Used.Text != "6172 MB" || l.Limit.Text != "5120 MB" || l.MaxAlloc.Text != "6578 MB" {
		t.Errorf("limit %+v", l)
	}
	if len(s.Top) != 10 || s.Processes == nil || len(s.Processes.AllProcs) < 50 || s.Estimated == nil {
		t.Errorf("top %d, processes %+v", len(s.Top), s.Processes)
	}
	checkNodes(t, "4036", r, 3)

	r = memFixture(t, "cdb1_j000_71383.trc")
	events := 0
	for _, x := range r.Scan.Top {
		if x.Kind != "pga-summary" {
			continue
		}
		rd, err := r.Reading(x.ID)
		if err != nil {
			t.Fatal(err)
		}
		s := rd.(*PGASummary)
		if s.Limit == nil || s.Limit.Line != x.From || s.Limit.Allocated == 0 || len(s.Private) < 2 || s.Private[1].Depth != 1 {
			t.Errorf("%s: limit %+v, %d blocks", x.ID, s.Limit, len(s.Private))
		}
		if (s.Limit.SignalLine > 0) != (s.Error != nil) {
			t.Errorf("%s: signalled at %d, error %+v", x.ID, s.Limit.SignalLine, s.Error)
		}
		events++
	}
	if events < 10 {
		t.Errorf("%d events", events)
	}
}

// The error lines. ORA-04030 is parsed by the text of its message (no trace of one was found to test on).
func TestMemError(t *testing.T) {
	for l, want := range map[string]MemError{
		`ORA-04031: unable to allocate 64 bytes of shared memory ("shared pool","select obj#,type#,ctime,mtim...","SQLA^a0d627f0","qesmaInitTblCtx: ctxBase")`: {Code: "ORA-04031", Bytes: 64, Pool: "shared pool", Object: "select obj#,type#,ctime,mtim...", Heap: "SQLA^a0d627f0", Comment: "qesmaInitTblCtx: ctxBase"},
		`ORA-04030: out of process memory when trying to allocate 16328 bytes (koh-kghu sessi,pl/sql vc2)`:                                                     {Code: "ORA-04030", Bytes: 16328, Heap: "koh-kghu sessi", Comment: "pl/sql vc2"},
		`ORA-04036: PGA memory used by the instance exceeds PGA_AGGREGATE_LIMIT`:                                                                               {Code: "ORA-04036"},
	} {
		got := memError(7, l)
		want.Line, want.Text = 7, l
		if got == nil || *got != want {
			t.Errorf("%q: %+v", l, got)
		}
	}
	for _, l := range []string{"", "ORA-0403", "ORA-06512: at line 1", " ORA-04031: x"} {
		if memError(1, l) != nil {
			t.Errorf("%q is an out-of-memory error", l)
		}
	}
}
