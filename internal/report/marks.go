package report

import (
	"fmt"
	"slices"
	"strings"
)

// Mark is a statement the DBA pinned (kept at the top of the statement list)
// or coloured (its lines tinted in the Trace view), in the shape of the
// desktop's StmtMark (web/src/lib/data/marks.ts), so the shell can pass its
// marks through as it passes its notes. Updated is accepted and not used.
type Mark struct {
	Stmt    *NoteStmt `json:"stmt"`
	Color   string    `json:"color"`
	Pinned  bool      `json:"pinned"`
	Updated int64     `json:"updated"`
}

// MarkColors are the colours a mark can have ("" = none).
var MarkColors = []string{"cyan", "magenta", "lime", "brown", "navy", "maroon"}

// MaxMarks is the most marks a request may carry.
const MaxMarks = 2000

// CheckMarks reports a mark the desktop could not have made.
func CheckMarks(ms []Mark) error {
	if len(ms) > MaxMarks {
		return fmt.Errorf("marks: more than %d", MaxMarks)
	}
	for i := range ms {
		m := &ms[i]
		if m.Stmt == nil || (m.Stmt.SQLID == "" && m.Stmt.Hash == "") {
			return fmt.Errorf("marks[%d]: mark without stmt", i)
		}
		if m.Color != "" && !slices.Contains(MarkColors, m.Color) {
			return fmt.Errorf("marks[%d]: color %q: want %s or none", i, m.Color, strings.Join(MarkColors, ", "))
		}
	}
	return nil
}
