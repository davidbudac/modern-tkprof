package diag

import (
	"bytes"
	"strings"

	"github.com/davidbudac/modern-tkprof/internal/trace"
)

// The outline of an SGA memory summary (the immediate dump sga_summary, and the block an ORA-04031 incident
// begins with): one part per table. Most have a title between rules, the top one of "="; sgaPlain are those
// that stand alone. In an incident file the block also holds [TOC] markers, whose parts are its siblings.

// sgaPlain: the starts of the titles that do not stand between two rules.
var sgaPlain = []string{
	"extent summary for heap ",
	"LIBRARY CACHE STATISTICS:",
	"RESERVED FREE MEMORY USAGE",
	"Dumping memory transfer history",
	"Summary of resize operations history:",
	"Dumping last ", // "Dumping last 2 granules of Transferred Memory"
}

func is4031Start(line []byte) bool { return exact(line, "Begin 4031 Diagnostic Information") }

// memory: in the lines of an incident file, the start of the memory tables of an ORA-04031 or ORA-04036.
func (w *walker) memory(n int, prev, cur, next []byte) bool {
	if c := cur[0]; c != 'B' && c != 'k' && c != 'T' {
		return false
	}
	k, ok := trace.IsSectionStart(cur)
	if !ok || (k != trace.SectionSGASummary && k != trace.SectionPGASummary) {
		return false
	}
	sf := startFacts(k, cur)
	h := &head{kind: nodeKind(k), from: n, hl: 1, rank: rankTitle + len(w.tocOpen), end: endOf(k, cur), sk: k, sf: &sf}
	if prev != nil && n-1 > w.skipTo && isRule(prev) {
		h.from, h.hl = n-1, 2
	}
	if next != nil && isRule(next) {
		h.hl++
		w.claimed = n + 1
	}
	w.put(h)
	return true
}

// sga: the parts of an SGA memory summary.
func (w *walker) sga(n int, prev, cur, next []byte) {
	rank := rankTitle + len(w.tocOpen)
	if n-1 > w.claimed && len(prev) > 0 && prev[0] == '=' && len(next) > 0 {
		if t, ok := bannerTitleOK(cur); ok && isRule(prev) && isRule(next) && !strings.HasPrefix(t, "End ") {
			w.claimed = n + 1
			w.put(&head{kind: "banner", title: trunc(t, 120), from: n - 1, hl: 3, rank: rank})
			return
		}
	}
	for _, p := range sgaPlain {
		if bytes.HasPrefix(cur, []byte(p)) {
			h := &head{kind: "banner", title: strings.TrimSuffix(trunc(strings.TrimSpace(string(cur)), 120), ":"), from: n, hl: 1, rank: rank}
			if len(prev) > 0 && prev[0] == '=' && n-1 > w.claimed && n-1 > w.skipTo && isRule(prev) {
				h.from, h.hl = n-1, 2
			}
			w.put(h)
			return
		}
	}
}
