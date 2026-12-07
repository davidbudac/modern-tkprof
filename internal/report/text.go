package report

import (
	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"io"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

// TextOptions control the text report.
type TextOptions struct {
	Sort  string
	Top   int
	Binds int
	Execs int // executions listed per statement: 0 = none, -1 = all
	Sys   bool
	Width int

	Thresholds *analyze.Thresholds // finding thresholds; nil = defaults

	// Experiences are the user experiences (nil: no section); ExpList is how
	// many of the longest the report lists (0 = none, -1 = all). Experience
	// > 0 makes the report that of one experience: its profile and statements.
	Experiences *analyze.Experiences
	ExpList     int
	Experience  int
}

// Text writes the human-readable report (implemented in text_report.go).
func Text(w io.Writer, m *model.Model, o TextOptions) error {
	return writeText(w, m, o)
}
