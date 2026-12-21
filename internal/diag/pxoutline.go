package diag

import (
	"bytes"
	"strconv"
	"strings"
)

// The outline of a parallel execution trace: one part per parallelizer the session started (px-run), in it the
// stages (px-part), and the PX Blackbox dumps (px-blackbox). Where two parallelizers of one statement are open
// at once their lines are mixed; the outline is in file order, so the lines after the second one's start are
// in its part whichever they belong to (the reading tells them apart).

const pxParseTitle = "Sending the statement to the servers"

// pxParts: the function whose first message begins a stage.
var pxParts = []struct{ fn, title string }{
	{":kxfrialo(begin)", "Objects and degree"},
	{":kxfrAllocSlaves(begin)", "Getting the servers"},
	{":qerpxSendParse(", pxParseTitle},
	{":kxfrAllocSlaves(end)", "Servers obtained and granules"},
	{":kxfpqsod(begin)", "Releasing the servers"},
}

// px: the parts of a parallel execution trace.
func (w *walker) px(n int, prev, cur []byte) {
	if w.pxBox {
		if cur[0] == '=' && bytes.Contains(cur, []byte("End of PX Blackbox")) {
			w.pxBox = false
		}
		return
	}
	part := func(title string) {
		w.put(&head{kind: "px-part", title: title, from: n, hl: 1, rank: rankTitle + 1})
	}
	switch c := cur[0]; {
	case c == '=':
		if i := bytes.Index(cur, []byte("Begin of PX Blackbox")); i >= 0 {
			w.pxBox = true
			h := &head{kind: "px-blackbox", title: "PX Blackbox", from: n, hl: 1, rank: rankTitle + 1, end: endPXBox}
			if _, id, ok := strings.Cut(string(cur[i:]), "(sql id: "); ok {
				id, _, _ = strings.Cut(id, " ")
				h.sub = "sql_id " + strings.TrimRight(id, ")")
			}
			if prev != nil && n-1 > w.skipTo && isRule(prev) {
				h.from, h.hl = n-1, 2
			}
			w.put(h)
		}
	case c == '1' || c == '2':
		if i := bytes.Index(cur, []byte(":qerpxStart(): start parallelizer pxid:")); i > 0 {
			t := string(cur[i:])
			id := pxVal(t, "pxid:")
			w.pxRun = false
			w.put(&head{kind: "px-run", title: "Parallelizer " + strconv.Itoa(id) + " of the same statement", n: id, from: n, hl: 1, rank: rankTitle, facts: pxFactsLines})
			return
		}
		if bytes.Contains(cur, []byte("*:PX_")) {
			for _, p := range pxParts {
				if bytes.Contains(cur, []byte(p.fn)) {
					part(p.title)
					return
				}
			}
		}
	case c == 'S':
		if exact(cur, "Starting SQL statement dump") {
			part("Statement and plan")
		}
	case c == 'q':
		// the row source lines without a time: "qerpxStart                  [      84/     0]"
		if !w.pxRun && (hasPrefix(cur, "qerpxStart ") || hasPrefix(cur, "qerpxSlaveStart ")) {
			w.pxRun = true
			part("Execution")
		}
	}
}

// pxFactsLines: how far below the start of a run its statement is looked for.
const pxFactsLines = 10

// pxFact reads the lines that name the statement of a run.
func pxFact(h *head, line []byte) {
	switch {
	case bytes.HasPrefix(line, []byte("sql_id=")):
		id, _, _ := strings.Cut(string(line[len("sql_id="):]), " ")
		h.title = "Parallel statement " + id
	case bytes.HasPrefix(line, []byte("----- Current SQL Statement")):
		h.sub = "\x00" // its text is the next line
	case h.sub == "\x00":
		h.sub = trunc(strings.Join(strings.Fields(string(line)), " "), 90)
		h.facts = 0
	}
}
