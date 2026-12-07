package assist

import (
	"context"
	"encoding/json"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/report"
)

// The notes and the view belong to the desktop app, not to the engine: they
// reach a tool only through Env, which the caller that creates a conversation
// fills. A call outside a conversation has none, and says so.
const (
	noNotes = "no notes were supplied: the desktop app passes the trace's notes and marked statements when it starts a conversation"
	noView  = "no view was supplied: the desktop app passes the current view when it starts a conversation"
)

const maxNoteBytes = 2000

// ---- notes -----------------------------------------------------------------------

// kindMark asks the notes tool for the marked statements only.
const kindMark = "mark"

type notesArgs struct {
	Kind  string `json:"kind"`
	SQLID string `json:"sql_id"`
}

type noteOut struct {
	ID         string `json:"id,omitempty"`
	Kind       string `json:"kind"`
	Note       string `json:"note"`
	NoteCut    bool   `json:"noteCut,omitempty"`
	Statement  string `json:"statement,omitempty"`           // sql_id, or @N
	NotInTrace bool   `json:"statementNotInTrace,omitempty"` // a note about a statement this trace does not have
	ExecNo     int32  `json:"execNo,omitempty"`
	CursorLine int32  `json:"cursorLine,omitempty"`
	From       int64  `json:"from,omitempty"`
	To         int64  `json:"to,omitempty"`
	Label      string `json:"label,omitempty"`
	File       int32  `json:"file,omitempty"`
	Line       int32  `json:"line,omitempty"`
}

// markOut is a statement the DBA pinned or coloured.
type markOut struct {
	Statement  string `json:"statement"`                     // sql_id, or @N
	NotInTrace bool   `json:"statementNotInTrace,omitempty"` // a mark on a statement this trace does not have
	Pinned     bool   `json:"pinned,omitempty"`
	Color      string `json:"color,omitempty"`
}

type notesOut struct {
	Supplied  bool      `json:"supplied"`
	Count     int       `json:"count"`
	Marks     []markOut `json:"marks,omitempty"`
	Notes     []noteOut `json:"notes"`
	Message   string    `json:"message,omitempty"`
	Truncated bool      `json:"truncated,omitempty"`
	Hint      string    `json:"hint,omitempty"`
}

var notesTool = Tool{
	Name: "notes",
	Description: "The DBA's own notes on this trace: on statements, executions, time windows and trace lines, in their words; " +
		"and the statements the DBA marked: pinned (kept at the top of the statement list) or coloured (their lines tinted in the Trace view, colour by name). " +
		"Notes and marks are what the DBA already knows, suspects or watches; weigh them, do not repeat them as findings. " +
		"A note names its statement by sql_id (or @N), an execution by execNo and cursorLine, a window by from and to (tim), a bookmark by file and line.",
	Schema: schema(`"kind":{"type":"string","enum":["statement","execution","window","line","mark"],"description":"only notes of this kind, or (mark) only the marked statements"},` +
		`"sql_id":{"type":"string","description":"only notes and marks about this statement (sql_id or @N)"}`),
	Run: runNotes,
}

// resolveNote finds the statement a note names: the one with its sql_id and
// hash, else the only one with the sql_id (the desktop's resolveStmt).
func resolveNote(m *model.Model, ns *report.NoteStmt) (model.ID, bool) {
	bySQL, n := model.None, 0
	for i := range m.Statements {
		st := &m.Statements[i]
		if st.SQLID != ns.SQLID {
			continue
		}
		if report.NoteHash(st.Kind, st.Text) == ns.Hash {
			return model.ID(i), true
		}
		bySQL = model.ID(i)
		n++
	}
	return bySQL, ns.SQLID != "" && n == 1
}

func runNotes(_ context.Context, e Env, raw json.RawMessage) (Result, error) {
	var a notesArgs
	if err := decodeArgs(raw, &a); err != nil {
		return Result{}, err
	}
	switch a.Kind {
	case "", report.NoteStatement, report.NoteExecution, report.NoteWindow, report.NoteLine, kindMark:
	default:
		return Result{}, argErrorf("kind: want statement, execution, window, line or mark")
	}
	out := notesOut{Supplied: e.Notes != nil || e.Marks != nil, Notes: []noteOut{}}
	if !out.Supplied {
		out.Message = noNotes
		return e.plain(out)
	}
	x := newStmtIndex(e.Model)
	want := model.None
	if a.SQLID != "" {
		var err error
		if want, err = x.resolve(a.SQLID); err != nil {
			return Result{}, err
		}
	}
	// the marks first: a few short lines, what the DBA watches
	var marks []markOut
	for i := range e.Marks {
		m := &e.Marks[i]
		if (a.Kind != "" && a.Kind != kindMark) || m.Stmt == nil || (!m.Pinned && m.Color == "") {
			continue
		}
		o := markOut{Pinned: m.Pinned, Color: m.Color}
		id, ok := resolveNote(e.Model, m.Stmt)
		if ok {
			o.Statement = x.ref(id)
		} else {
			o.Statement, o.NotInTrace = m.Stmt.SQLID, true
		}
		if want != model.None && (!ok || id != want) {
			continue
		}
		marks = append(marks, o)
	}
	var notes []noteOut
	for i := range e.Notes {
		n := &e.Notes[i]
		if a.Kind != "" && n.Kind != a.Kind {
			continue
		}
		o := noteOut{ID: n.ID, Kind: n.Kind, ExecNo: n.ExecNo, CursorLine: n.CursorLine, From: n.From, To: n.To, Label: n.Label, File: n.File, Line: n.Line}
		o.Note, o.NoteCut = cutText(n.Note, maxNoteBytes)
		if n.Stmt != nil {
			id, ok := resolveNote(e.Model, n.Stmt)
			if ok {
				o.Statement = x.ref(id)
			} else {
				o.Statement, o.NotInTrace = n.Stmt.SQLID, true
			}
			if want != model.None && (!ok || id != want) {
				continue
			}
		} else if want != model.None {
			continue
		}
		notes = append(notes, o)
	}
	out.Count = len(notes)
	if len(notes) == 0 && len(marks) == 0 {
		out.Message = "the DBA wrote no notes and marked no statements (of this kind, about this statement)"
	}
	total := len(marks) + len(notes)
	return e.listResult(total, func(n int) any {
		out.Marks = marks[:min(n, len(marks))]
		out.Notes = notes[:max(0, n-len(marks))]
		if out.Notes == nil {
			out.Notes = []noteOut{}
		}
		out.Truncated = n < total
		out.Hint = ""
		if out.Truncated {
			out.Hint = cutHint(n, total, "marks and notes", e.maxBytes())
		}
		return out
	})
}

// ---- current_view ----------------------------------------------------------------

var currentViewTool = Tool{
	Name: "current_view",
	Description: "What the DBA is looking at in the app right now: the view (overview, statements, waits, timeline, sessions, pivot, lines), " +
		"the selected statement and wait event, the time window and the files shown. Use it to answer \"this\" and \"here\".",
	Schema: schema(``),
	Run: func(_ context.Context, e Env, raw json.RawMessage) (Result, error) {
		var none struct{}
		if err := decodeArgs(raw, &none); err != nil {
			return Result{}, err
		}
		if e.View == nil {
			return e.plain(struct {
				Supplied bool   `json:"supplied"`
				View     any    `json:"view"`
				Message  string `json:"message"`
			}{false, nil, noView})
		}
		return e.plain(struct {
			Supplied bool  `json:"supplied"`
			View     *View `json:"view"`
		}{true, e.View})
	},
}
