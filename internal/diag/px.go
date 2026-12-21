package diag

import (
	"bytes"
	"strconv"
	"strings"
	"time"
)

// The reading of a parallel execution trace ("_px_trace"; docs/trace-format-px.md): for each parallelizer
// the session started, how the degree came about (requested, reduced and why, obtained), which servers it
// got, and how the granules of its scans were spread over them.
//
// The trace is a stream of lines headed "<time>*:PX_<component>:<file>@<line>:<function>(): <message>" with
// detail lines under them. Two things make a plain count of its lines wrong:
//
//   - The PX Blackbox, a copy of the last trace lines kept in memory, is printed when the servers are
//     released: it repeats lines printed above, and in a server's file also those of earlier statements.
//     Its lines are left out (of a server's file only the coordinator it names is read from it).
//   - Two parallelizers of one statement can be open at the same time. A line that names a pxid or a qser
//     belongs to that run; one that does not belongs to the run named last.
//
// What can be checked is: the coordinator prints how many granules it made and of how many blocks, and one
// line for each it hands out. The sums must agree (PXRun.Checks); they do on every lab fixture that ran to
// its end.

const (
	// PXRunCap is how many runs a reading lists.
	PXRunCap = 200
	// pxListCap bounds the lists of one run (steps, servers, objects).
	pxListCap = 1000
	pxSQLCap  = 4000
)

// PXReading is the reading of a px node (all its runs) or of a px-run node (that one).
type PXReading struct {
	Kind  string `json:"kind"` // "px"
	Node  string `json:"node"`
	From  int    `json:"from"`
	To    int    `json:"to"`
	Lines int    `json:"lines"`
	// Role: whose file it is: "coordinator" (the session that ran the statement), "server" (a parallel execution
	// server, P000 ...), "" when no run says.
	Role string  `json:"role"`
	Runs []PXRun `json:"runs"`
	// RunsOmitted counts the runs after the first PXRunCap.
	RunsOmitted int `json:"runsOmitted,omitempty"`
	// Blackbox: the lines of the PX Blackbox dumps, which are not read (they repeat the ones above).
	BlackboxLines int `json:"blackboxLines,omitempty"`
}

// ReadingKind is "px".
func (*PXReading) ReadingKind() string { return ReadingPX }

// The outcomes of a run (PXRun.Outcome).
const (
	PXParallel   = "parallel"   // it ran with the degree it asked for
	PXDowngraded = "downgraded" // it ran with a lower one
	PXSerial     = "serial"     // it got no server and ran in the session itself
	PXRefused    = "refused"    // it got fewer than parallel_min_percent allows: the statement failed (ORA-12827)
)

// PXRun is one parallelizer from its start to the release of its servers.
type PXRun struct {
	Line  int `json:"line"` // "start parallelizer pxid:1 rwsrid:1"
	Last  int `json:"last"`
	PXID  int `json:"pxid"`
	RwsID int `json:"rwsid"`
	// SameStatement: the trace prints no statement for it: a further parallelizer of the statement before it.
	SameStatement bool   `json:"sameStatement,omitempty"`
	Role          string `json:"role"` // as PXReading.Role
	SQLID         string `json:"sqlId,omitempty"`
	PlanHash      uint32 `json:"planHash,omitempty"`
	SQL           string `json:"sql,omitempty"`
	User          string `json:"user,omitempty"`
	Module        string `json:"module,omitempty"`
	Action        string `json:"action,omitempty"`
	Start         string `json:"start"`   // "2026-12-21 11:03:56.909"
	Elapsed       int64  `json:"elapsed"` // ms from Start to its last line with a time

	// Outcome is one of the PX... constants, "" when the trace does not say (a server's file, a cut file).
	Outcome string `json:"outcome,omitempty"`
	// Requested is "threads requested", DOP "actual num slaves alloc'd" (the servers of one set), as printed;
	// absent when the trace has no such line.
	Requested *int `json:"requested,omitempty"`
	DOP       *int `json:"dop,omitempty"`
	// Reason is Oracle's own words for the last reduction ("DOP downgrade due to insufficient number of
	// processes") and ReasonCode its number.
	Reason     string `json:"reason,omitempty"`
	ReasonCode int    `json:"reasonCode,omitempty"`
	// PlanDOP and PlanDOPReason are the plan's "dop" and "dop_reason" ("table property").
	PlanDOP       int    `json:"planDop,omitempty"`
	PlanDOPReason string `json:"planDopReason,omitempty"`
	// MaxServers and TargetServers are parallel_max_servers and parallel_servers_target as the instance line of
	// the trace gives them (mxslv, tgsl); CPUs its cpus.
	CPUs          int `json:"cpus,omitempty"`
	MaxServers    int `json:"maxServers,omitempty"`
	TargetServers int `json:"targetServers,omitempty"`

	Queue      *PXQueue      `json:"queue,omitempty"`
	Reductions []PXReduction `json:"reductions"`
	// Steps are the lines the degree was decided on, as printed, in file order.
	Steps   []PXStep   `json:"steps"`
	Sets    int        `json:"sets,omitempty"` // server sets
	Servers []PXServer `json:"servers"`
	Objects []PXObject `json:"objects"`
	// Granules and Blocks are what the coordinator made (the sum of its granule generators).
	Granules int         `json:"granules,omitempty"`
	Blocks   int64       `json:"blocks,omitempty"`
	Work     []PXWork    `json:"work"`
	Checks   []HeapCheck `json:"checks"`
	// Messages are the non-zero lines of the message statistics printed when the servers are released.
	Messages []PXCount `json:"messages,omitempty"`

	// of a server's file
	QCInst  int   `json:"qcInst,omitempty"`
	QCSpid  int   `json:"qcSpid,omitempty"`  // the OS process of the coordinator: its trace file has it in its name
	PGAPeak int64 `json:"pgaPeak,omitempty"` // the largest "PGA: InUse", bytes

	qser    int
	open    bool // no other run with its pxid has started
	over    bool // its servers were released
	startT  time.Time
	servers map[string]string // "1.39" -> "P013"
	box     bool              // a server's run: its coordinator was read
	gg      int               // line of the first granule generator
	ggs     int
}

// PXQueue is what the trace says about statement queueing.
type PXQueue struct {
	Line     int  `json:"line"`
	Queuable bool `json:"queuable"` // "Statement is queuable? YES"
	// Waited is the time between that line and the start of the parallelizer in ms, for a queuable statement:
	// the time in the queue, when there was one.
	Waited int64 `json:"waited,omitempty"`
}

// PXReduction is "threads reduced from 16 to 8 due to not enough slaves".
type PXReduction struct {
	Line   int    `json:"line"`
	From   int    `json:"from"`
	To     int    `json:"to"`
	Cause  string `json:"cause"` // "not enough slaves", "not enough slaves for 2nd set"
	Code   int    `json:"code,omitempty"`
	Reason string `json:"reason,omitempty"` // the words after the code
}

// PXStep is a line of the trace.
type PXStep struct {
	Line int    `json:"line"`
	Text string `json:"text"`
}

// PXServer is a line of the servers acquired: "P00W set 1 inst 1 spid 809229".
type PXServer struct {
	Line int    `json:"line"`
	Name string `json:"name"`
	Set  int    `json:"set"`
	Inst int    `json:"inst"`
	Spid int    `json:"spid"`
}

// PXObject is a segment the coordinator divides into granules.
type PXObject struct {
	Line    int    `json:"line"`
	Name    string `json:"name"` // MTK.MTK_PX_BIG
	Objn    int    `json:"objn"`
	Blocks  int64  `json:"blocks"`
	Extents int    `json:"extents"`
	Parts   int    `json:"parts,omitempty"`
}

// PXWork is what the servers of one DFO (a data flow operation: the part of the plan one server set runs) did,
// as far as the coordinator's trace says: the granules it handed them and when they reported.
type PXWork struct {
	DFO int `json:"dfo"`
	Set int `json:"set,omitempty"` // the server set that ran it
	// Granules and Blocks handed out. 0 for a DFO that scans nothing: it works on the rows another DFO sends it,
	// and the trace does not say how many each server got.
	Granules int       `json:"granules"`
	Blocks   int64     `json:"blocks"`
	Object   string    `json:"object,omitempty"` // the object, when its size names one of PXRun.Objects
	Shares   []PXShare `json:"shares"`

	psize int64
}

// PXShare is one server's part. The times are ms after PXRun.Start.
type PXShare struct {
	Slave    int    `json:"slave"`          // its number in the DFO (slv)
	Name     string `json:"name,omitempty"` // P013
	Line     int    `json:"line"`           // the first line about it
	Granules int    `json:"granules"`
	Blocks   int64  `json:"blocks"`
	First    *int64 `json:"first,omitempty"` // the execute message was sent to it
	Last     *int64 `json:"last,omitempty"`  // its last granule was sent
	Done     *int64 `json:"done,omitempty"`  // it reported that it is done
}

// PXCount is a line of the message statistics.
type PXCount struct {
	Line  int    `json:"line"`
	Name  string `json:"name"`
	Value int64  `json:"value"`
}

// pxHeader splits a line with the trace's header: its time, function (with its argument) and message.
func pxHeader(b []byte) (at, fn, msg string, ok bool) {
	const tl = len("2026-12-21 11:03:56.906")
	i := bytes.Index(b, []byte(":PX_"))
	if i < tl || i > tl+8 {
		return
	}
	at = string(b[:tl])
	rest := string(b[i+1:])
	p := strings.SplitN(rest, ":", 4) // component, file@line, function, message
	if len(p) < 3 {
		return
	}
	fn = strings.TrimSpace(p[2])
	if len(p) == 4 {
		msg = strings.TrimSpace(p[3])
	}
	return at, fn, msg, true
}

// pxInt is the number after key in s ("slvno:" in "gnum:0    slvno:3  #gi:1").
func pxInt(s, key string) (int, bool) {
	i := strings.Index(s, key)
	if i < 0 {
		return 0, false
	}
	s = strings.TrimLeft(s[i+len(key):], " ")
	j := 0
	for j < len(s) && s[j] >= '0' && s[j] <= '9' {
		j++
	}
	n, err := strconv.Atoi(s[:j])
	return n, err == nil
}

func pxVal(s, key string) int { n, _ := pxInt(s, key); return n }

type pxScan struct {
	runs    []*PXRun
	omitted int
	cur     *PXRun
	at      string
	t       time.Time
	fn      string
	boxed   int
	box     bool

	queue *PXQueue // said before the parallelizer starts
	qt    time.Time

	inSQL    bool
	sqlText  bool
	sqlLines []string
	instNext bool // the line after "inst pdb [cpus:...": its values
	stats    int  // rules seen of the message statistics (1: inside)
	rsn      *PXReduction

	// the message being sent: which DFO and server its granules go to
	sendDFO, sendSlv int
	sending          bool
	dfo              int // the DFO of the last "<-- granule"
}

func (s *pxScan) ms(r *PXRun) *int64 {
	if s.t.IsZero() || r.startT.IsZero() {
		return nil
	}
	v := s.t.Sub(r.startT).Milliseconds()
	return &v
}

func (r *PXRun) work(dfo int) *PXWork {
	for i := range r.Work {
		if r.Work[i].DFO == dfo {
			return &r.Work[i]
		}
	}
	r.Work = append(r.Work, PXWork{DFO: dfo, Shares: []PXShare{}})
	return &r.Work[len(r.Work)-1]
}

func (w *PXWork) share(slv, line int) *PXShare {
	for i := range w.Shares {
		if w.Shares[i].Slave == slv {
			return &w.Shares[i]
		}
	}
	w.Shares = append(w.Shares, PXShare{Slave: slv, Line: line})
	return &w.Shares[len(w.Shares)-1]
}

func (r *PXRun) step(line int, text string) {
	if len(r.Steps) < pxListCap {
		r.Steps = append(r.Steps, PXStep{line, trunc(text, 300)})
	}
}

// byKey makes the run a line names the current one.
func (s *pxScan) byKey(text string) {
	if id, ok := pxInt(text, "pxid:"); ok {
		for i := len(s.runs) - 1; i >= 0; i-- {
			if r := s.runs[i]; r.open && r.PXID == id {
				s.cur = r
				return
			}
		}
		return
	}
	if q, ok := pxInt(text, "qser="); ok && q > 0 {
		for i := len(s.runs) - 1; i >= 0; i-- {
			if r := s.runs[i]; r.open && r.qser == q {
				s.cur = r
				return
			}
		}
	}
}

func (s *pxScan) line(n int, b []byte) {
	if s.box {
		s.boxed++
		if bytes.Contains(b, []byte("End of PX Blackbox")) {
			s.box = false
		} else if r := s.cur; r != nil && r.Role == "server" && bytes.Contains(b, []byte("QC inst=")) {
			t := string(b)
			r.QCInst, r.QCSpid = pxVal(t, "QC inst="), pxVal(t, "spid=")
		}
		return
	}
	if len(b) == 0 {
		return
	}
	if b[0] == '=' && bytes.Contains(b, []byte("Begin of PX Blackbox")) {
		s.box = true
		s.boxed++
		return
	}
	text := ""
	if at, fn, msg, ok := pxHeader(b); ok {
		s.at, s.fn, text = at, fn, msg
		if t, err := time.Parse("2006-01-02 15:04:05.000", at); err == nil {
			s.t = t
		}
		s.byKey(msg)
		s.instNext = false
		if s.stats > 0 {
			s.stats = 0
		}
		if r := s.cur; r != nil && !r.over && !r.startT.IsZero() {
			if d := s.t.Sub(r.startT).Milliseconds(); d > r.Elapsed {
				r.Elapsed = d
			}
		}
		if strings.HasPrefix(msg, "start parallelizer ") {
			s.begin(n, msg)
			return
		}
	} else {
		if s.inSQL && s.cur != nil {
			s.sql(n, b)
			s.cur.Last = n
			return
		}
		text = strings.TrimSpace(string(b))
	}
	if text == "" {
		return
	}
	if strings.HasPrefix(text, "Statement is queuable?") {
		s.queue, s.qt = &PXQueue{Line: n, Queuable: strings.HasSuffix(text, "YES")}, s.t
		return
	}
	r := s.cur
	if r == nil || !r.open {
		return
	}
	r.Last = n
	if r.over && s.stats == 0 && !strings.HasPrefix(text, "dumping statictics") {
		return // a refused statement has its objects dumped again, and a heap, after the release
	}
	s.message(r, n, text)
}

func (s *pxScan) begin(n int, msg string) {
	s.sending, s.inSQL, s.rsn = false, false, nil
	r := &PXRun{Line: n, Last: n, PXID: pxVal(msg, "pxid:"), RwsID: pxVal(msg, "rwsrid:"), SameStatement: true, Start: s.at, startT: s.t, open: true,
		Reductions: []PXReduction{}, Steps: []PXStep{}, Servers: []PXServer{}, Objects: []PXObject{}, Work: []PXWork{}, Checks: []HeapCheck{}, servers: map[string]string{}}
	if s.queue != nil {
		r.Queue = s.queue
		if r.Queue.Queuable && !s.qt.IsZero() {
			r.Queue.Waited = s.t.Sub(s.qt).Milliseconds()
		}
		s.queue = nil
	}
	for _, o := range s.runs { // the pxid starts again: the run before is over (its servers were kept, or the trace is cut)
		if o.open && o.PXID == r.PXID {
			o.open = false
		}
	}
	if k := len(s.runs); k > 0 {
		p := s.runs[k-1]
		r.SQLID, r.PlanHash, r.User, r.Module, r.Action = p.SQLID, p.PlanHash, p.User, p.Module, p.Action
	}
	s.runs = append(s.runs, r)
	s.cur = r
}

// sql reads the statement dump: the lines between "Starting SQL statement dump" and "END SQL Statement Dump".
func (s *pxScan) sql(n int, b []byte) {
	r, t := s.cur, string(b)
	if strings.HasPrefix(t, "----- ") || strings.HasPrefix(t, "====") {
		if s.sqlText {
			r.SQL = trunc(strings.Join(s.sqlLines, "\n"), pxSQLCap)
			s.sqlText = false
		}
		switch {
		case strings.HasPrefix(t, "----- Current SQL Statement"):
			s.sqlText, s.sqlLines = true, nil
		case strings.Contains(t, "END SQL Statement Dump"):
			s.inSQL = false
		}
		return
	}
	if s.sqlText {
		s.sqlLines = append(s.sqlLines, t)
		return
	}
	if strings.HasPrefix(t, "sql_id=") {
		f := strings.Fields(t)
		r.SQLID = strings.TrimPrefix(f[0], "sql_id=")
		if i := strings.IndexByte(t, '('); i >= 0 { // the number is printed signed, the hexadecimal is the value
			if j := strings.IndexByte(t[i:], ')'); j > 0 {
				if v, err := strconv.ParseUint(t[i+1:i+j], 16, 32); err == nil {
					r.PlanHash = uint32(v)
				}
			}
		}
		return
	}
	if strings.HasPrefix(t, "user_id=") {
		r.User, r.Module, r.Action = "", "", ""
		if i := strings.Index(t, " user_name="); i >= 0 {
			u := t[i+len(" user_name="):]
			if j := strings.LastIndex(u, " action="); j >= 0 {
				r.Action, u = strings.TrimSpace(u[j+len(" action="):]), u[:j]
			}
			if j := strings.Index(u, " module="); j >= 0 {
				r.Module, u = strings.TrimSpace(u[j+len(" module="):]), u[:j]
			}
			r.User = strings.TrimSpace(u)
		}
		return
	}
	if k, v, ok := strings.Cut(strings.TrimSpace(t), ":"); ok {
		switch strings.TrimSpace(k) {
		case "dop":
			r.PlanDOP, _ = strconv.Atoi(strings.TrimSpace(v))
			r.step(n, strings.TrimSpace(t))
		case "dop_reason", "dop_op_reason":
			if r.PlanDOPReason == "" {
				r.PlanDOPReason = strings.TrimSpace(v)
			}
			r.step(n, strings.TrimSpace(t))
		}
	}
}

// message reads one message (or detail line) of the run r.
func (s *pxScan) message(r *PXRun, n int, t string) {
	if s.stats > 0 {
		if strings.HasPrefix(t, "-----") {
			if s.stats++; s.stats > 2 {
				s.stats = 0
			}
			return
		}
		if f := strings.Fields(t); s.stats == 2 && len(f) > 1 {
			if v, err := strconv.ParseInt(f[len(f)-1], 10, 64); err == nil && v != 0 {
				r.Messages = append(r.Messages, PXCount{n, strings.Join(f[:len(f)-1], " "), v})
			}
		}
		return
	}
	if s.instNext {
		// 1    3   [2   :40   :16    :64        :512           :HUB]
		s.instNext = false
		if i, j := strings.IndexByte(t, '['), strings.IndexByte(t, ']'); i >= 0 && j > i {
			if f := strings.Split(t[i+1:j], ":"); len(f) >= 3 {
				r.CPUs, _ = strconv.Atoi(strings.TrimSpace(f[0]))
				r.MaxServers, _ = strconv.Atoi(strings.TrimSpace(f[1]))
				r.TargetServers, _ = strconv.Atoi(strings.TrimSpace(f[2]))
			}
		}
		return
	}
	if strings.HasPrefix(s.fn, "qerpxSlave") || strings.HasPrefix(s.fn, "kxfxs") && r.Role == "" {
		r.Role = "server"
	}
	has := func(p string) bool { return strings.HasPrefix(t, p) }
	switch t[0] {
	case 'S':
		switch {
		case has("Starting SQL statement dump"):
			s.inSQL, r.SameStatement = true, false
			r.SQLID, r.PlanHash, r.SQL = "", 0, ""
		case has("Sending execute to tqid:"):
			s.sendDFO, s.sendSlv, s.sending = pxVal(t, "tqid:"), pxVal(t, "slvno:"), true
			sh := r.work(s.sendDFO).share(s.sendSlv, n)
			sh.First = s.ms(r)
		case has("Sending to server="):
			if s.sending { // the message with the granules goes to this server
				sv := strings.Fields(t[len("Sending to server="):])[0]
				if sh := r.work(s.sendDFO).share(s.sendSlv, n); sh.Name == "" {
					sh.Name = sv // its process name is known when the servers are released (finish)
				}
				s.sending = false
			}
		}
	case 'D':
		switch {
		case has("DOP trace -- num slaves alloc'd < min required"):
			r.Outcome = PXRefused
			r.step(n, t)
		case has("DOP trace -- "):
			if !has("DOP trace -- compute default") {
				r.step(n, t)
			}
		case has("DOP downgraded to "):
			if v := pxVal(t, "DOP downgraded to"); r.DOP == nil { // to 0: no servers, so no "alloc'd" line either
				r.DOP = &v
			}
			r.step(n, t)
		}
	case 's':
		switch {
		case has("system default DOP:"), has("serial - no slave"):
			r.step(n, t)
		case has("sz:"):
			s.granule(r, t)
		}
	case 't':
		switch {
		case has("threads requested = "):
			v := pxVal(t, "threads requested =")
			r.Requested = &v
			r.step(n, t)
		case has("threads reduced from "):
			// threads reduced from 8 to 0 due to not enough slaves for 2nd set
			_, cause, _ := strings.Cut(t, " due to ")
			r.Reductions = append(r.Reductions, PXReduction{Line: n, From: pxVal(t, " from"), To: pxVal(t, " to"), Cause: cause})
			s.rsn = &r.Reductions[len(r.Reductions)-1]
			r.step(n, t)
		}
	case 'r':
		switch {
		case has("reason_code = "):
			// reason_code = 354, reason: DOP downgrade due to insufficient number of processes
			r.ReasonCode = pxVal(t, "reason_code =")
			if _, w, ok := strings.Cut(t, "reason:"); ok {
				r.Reason = strings.TrimSpace(w)
			}
			if s.rsn != nil {
				s.rsn.Code, s.rsn.Reason = r.ReasonCode, r.Reason
				s.rsn = nil
			}
			r.step(n, t)
		case has("rebalancing "):
			r.step(n, t)
		case has("return granule:"):
			// a server's own file: it got a granule
			sh := r.work(s.dfo).share(0, n)
			sh.Granules++
			w := r.work(s.dfo)
			w.Granules++
			b := int64(pxVal(t, "sz:"))
			sh.Blocks += b
			w.Blocks += b
			w.psize = int64(pxVal(t, "psize:"))
			if sh.First == nil {
				sh.First = s.ms(r)
			}
			sh.Last = s.ms(r)
		}
	case 'a':
		switch {
		case has("adjusted no. threads = "):
			r.step(n, t)
		case has("actual num slaves alloc'd = "):
			v := pxVal(t, "alloc'd =")
			r.DOP = &v
			r.step(n, t)
		case has("all slaves released"):
			// what follows is its message statistics, then the lines of the next statement; but a run whose
			// servers are given back before it has a degree is still looking for them (px_trace_serial:512)
			r.over = r.DOP != nil || r.Outcome == PXRefused
		}
	case 'g':
		switch {
		case has("got ") && strings.Contains(t, " servers ("):
			r.step(n, t)
		case has("gg:"):
			// gg:0 #slaves:4 nbgra:52 batchSize:1 nopgsteal:0
			if g, ok := pxInt(t, "nbgra:"); ok && strings.Contains(t, "#slaves:") {
				r.Granules += g
				r.ggs++
				if r.gg == 0 {
					r.gg = n
				}
			}
		case has("gnum:"):
			// gnum:0    slvno:3  #gi:1
			s.sendDFO, s.sendSlv, s.sending = s.dfo, pxVal(t, "slvno:"), true
			w := r.work(s.dfo)
			sh := w.share(s.sendSlv, n)
			k := pxVal(t, "#gi:")
			sh.Granules += k
			w.Granules += k
			if k > 0 {
				sh.Last = s.ms(r)
			}
		case has("granules for definition "):
			// granules for definition 0 nbgra:1 size:1764 batchsize:1
			if s.sending {
				k := pxVal(t, "nbgra:")
				w := r.work(s.sendDFO)
				sh := w.share(s.sendSlv, n)
				sh.Granules += k
				w.Granules += k
				if k > 0 {
					sh.Last = s.ms(r)
				}
			}
		}
	case '(':
		if has("(kxfxcSendNextGranule) sz:") {
			s.granule(r, t)
		}
	case 'd':
		switch {
		case has("dumping object objn:"):
			f := strings.Fields(t[len("dumping object objn:"):])
			o := PXObject{Line: n}
			o.Objn, _ = strconv.Atoi(f[0])
			if len(f) > 1 {
				o.Name = f[1]
			}
			if len(r.Objects) < pxListCap {
				r.Objects = append(r.Objects, o)
			}
		case has("dist:"):
			// dist:0 nbgra:52 nid:-1 nbslv:4 size:7059 npart:0 npg:1
			r.Blocks += int64(pxVal(t, " size:"))
		case has("dumping statictics"):
			s.stats = 1
			r.Messages = nil
		case has("done pxid:"):
			if r.Role == "server" {
				r.work(s.dfo).share(0, n).Done = s.ms(r)
			}
		}
	case 'n':
		if k := len(r.Objects); k > 0 && has("nbparts:") {
			r.Objects[k-1].Parts = pxVal(t, "nbparts:")
		}
	case 'e':
		if k := len(r.Objects); k > 0 && has("ecnt:") && r.Objects[k-1].Blocks == 0 {
			r.Objects[k-1].Extents = pxVal(t, "ecnt:")
			r.Objects[k-1].Blocks = int64(pxVal(t, "internal size(blocks):"))
		}
	case 'i':
		if has("inst pdb [cpus:") {
			s.instNext = true
		}
	case 'A':
		if has("Acquired ") {
			r.Sets = pxVal(t, "#set=")
			r.qser = pxVal(t, "qser=")
			r.step(n, t)
			if r.Role == "" {
				r.Role = "coordinator"
			}
		}
	case 'P':
		if f := strings.Fields(t); len(f) == 7 && f[1] == "set" && f[3] == "inst" && f[5] == "spid" && len(r.Servers) < pxListCap {
			sv := PXServer{Line: n, Name: f[0]}
			sv.Set, _ = strconv.Atoi(f[2])
			sv.Inst, _ = strconv.Atoi(f[4])
			sv.Spid, _ = strconv.Atoi(f[6])
			r.Servers = append(r.Servers, sv)
		} else if has("PGA: InUse:") && r.Role == "server" {
			if v := int64(pxVal(t, "InUse:")) << 10; v > r.PGAPeak && strings.Contains(t, "KB Alloc") {
				r.PGAPeak = v
			}
		}
	case 'R':
		if has("Release Slave ") {
			// Release Slave q=0x9682d4f0 qr=0x97d99298 action=1 server=1.39 pname=P013 pid=809243
			var sv, name string
			for _, f := range strings.Fields(t) {
				if v, ok := strings.CutPrefix(f, "server="); ok {
					sv = v
				} else if v, ok := strings.CutPrefix(f, "pname="); ok {
					name = v
				}
			}
			if sv != "" && name != "" {
				r.servers[sv] = name
			}
		}
	case '<':
		s.reply(r, n, t)
	}
}

// reply reads "<-- granule pxid:1 rwsrid:1 dfo:0 slv:3" (the coordinator hears from a server) and, in a server's
// file, "<- execute pxid:1 rwsrid:1 dfo:0 dfoPair=5".
func (s *pxScan) reply(r *PXRun, n int, t string) {
	if strings.HasPrefix(t, "<- execute ") {
		s.dfo = pxVal(t, "dfo:")
		r.Role = "server"
		if sh := r.work(s.dfo).share(0, n); sh.First == nil {
			sh.First = s.ms(r)
		}
		return
	}
	what, ok := strings.CutPrefix(t, "<-- ")
	if !ok {
		return
	}
	d, ok1 := pxInt(t, "dfo:")
	v, ok2 := pxInt(t, "slv:")
	if !ok1 || !ok2 {
		return
	}
	what, _, _ = strings.Cut(what, " ")
	switch what {
	case "granule":
		s.dfo = d
	// "ready" is not the end of a scan: a server that has only been set up reports it too (px_trace_join:6316)
	case "done":
		if sh := r.work(d).share(v, n); sh.Done == nil {
			sh.Done = s.ms(r)
		}
	case "started", "input":
		if sh := r.work(d).share(v, n); sh.First == nil {
			sh.First = s.ms(r)
		}
	}
}

// granule reads the size of a granule handed out: "sz:136 pnum:inv rid:(...) dr psize:7059 ...".
func (s *pxScan) granule(r *PXRun, t string) {
	if !s.sending {
		return
	}
	b := int64(pxVal(t, "sz:"))
	w := r.work(s.sendDFO)
	w.Blocks += b
	w.share(s.sendSlv, 0).Blocks += b
	if p := int64(pxVal(t, "psize:")); p > 0 {
		w.psize = p
	}
}

// finish settles what the end of a run tells: the outcome, the names of the servers, the checks.
func (r *PXRun) finish() {
	if r.Outcome == "" && r.DOP != nil {
		switch {
		case *r.DOP == 0:
			r.Outcome = PXSerial
		case r.Requested != nil && *r.DOP < *r.Requested:
			r.Outcome = PXDowngraded
		default:
			r.Outcome = PXParallel
		}
	}
	if r.Role == "" && (r.DOP != nil || r.Requested != nil) {
		r.Role = "coordinator"
	}
	set := map[string]int{}
	for _, sv := range r.Servers {
		set[sv.Name] = sv.Set
	}
	allDone := len(r.Work) > 0
	for i := range r.Work {
		w := &r.Work[i]
		for j := range w.Shares {
			sh := &w.Shares[j]
			if name, ok := r.servers[sh.Name]; ok {
				sh.Name = name
			}
			if v := set[sh.Name]; v > 0 {
				w.Set = v
			}
			if w.Granules > 0 && sh.Done == nil {
				allDone = false
			}
		}
		sortShares(w.Shares)
		n := 0
		for _, o := range r.Objects {
			if o.Blocks == w.psize && w.psize > 0 {
				w.Object = o.Name
				n++
			}
		}
		if n != 1 {
			w.Object = ""
		}
	}
	if r.Role == "server" || r.ggs == 0 {
		return
	}
	var g int
	var b int64
	for _, w := range r.Work {
		g += w.Granules
		b += w.Blocks
	}
	check := func(name, what string, computed, printed int64) {
		c := HeapCheck{Name: name, What: what, State: "match", Computed: computed, Printed: &printed, Line: r.gg}
		if computed != printed {
			c.State, c.Diff = "differ", computed-printed
			if computed < printed && !allDone {
				c.State, c.Diff, c.Reason = "none", 0, "the servers had not reported the end of the scan: the cursor was closed before its last row, or the trace stops first"
			}
		}
		r.Checks = append(r.Checks, c)
	}
	check("granules", "granules handed to the servers against the granules made", int64(g), int64(r.Granules))
	check("blocks", "blocks in the granules handed out against the blocks of the objects", b, r.Blocks)
}

func sortShares(s []PXShare) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j].Slave < s[j-1].Slave; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

// pxReading computes the reading of a px node, or of a px-run node inside one: the whole trace is read for that too,
// because the lines of two parallelizers can be mixed and what is said before a run starts belongs to it.
func (r *Reader) pxReading(id, kind string, from, to int) (*PXReading, error) {
	a, b := from, to
	if kind == "px-run" {
		a = 0
		for _, n := range r.Scan.Top {
			if n.Kind == "px" && n.From <= from && to <= n.To {
				a, b = n.From, n.To
			}
		}
		if a == 0 {
			return nil, wrapNoNode(id)
		}
	}
	s := &pxScan{}
	if err := scanLines(r.src, a, b, func(n int, _, line, _ []byte) { s.line(n, line) }); err != nil {
		return nil, err
	}
	out := &PXReading{Kind: ReadingPX, Node: id, From: from, To: to, Lines: to - from + 1, Runs: []PXRun{}}
	roles := map[string]bool{}
	for _, x := range s.runs {
		if kind == "px-run" && x.Line != from {
			continue
		}
		x.finish()
		roles[x.Role] = true
		if len(out.Runs) >= PXRunCap {
			out.RunsOmitted++
			continue
		}
		out.Runs = append(out.Runs, *x)
	}
	if kind == "px-run" {
		if len(out.Runs) == 0 {
			return nil, wrapNoNode(id)
		}
	} else {
		out.BlackboxLines = s.boxed
	}
	switch {
	case roles["coordinator"]:
		out.Role = "coordinator"
	case roles["server"]:
		out.Role = "server"
	}
	return out, nil
}
