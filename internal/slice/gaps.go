package slice

import (
	"context"
	"net/url"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
)

// gaps answers GET /api/gaps?top=N&bin=B (+ from, to, contexts): the client
// gaps in scope (analyze.GapsOn), the idle waits between calls: every one
// counted into the cells of a histogram over its length (bin, and of the call
// before it the kind, the rows and the statement), and the top longest as
// rows with their trace line; with bin, the longest of that bin (the cells
// stay those of every bin). idle and events are accepted and change nothing:
// a gap is an idle wait, and the event filter does not narrow them.
func (s *Server) gaps(ctx context.Context, q url.Values) (any, error) {
	f, err := s.scope(q)
	if err != nil {
		return nil, err
	}
	top, err := intParam(q, "top", analyze.DefaultGapRows, 1, analyze.MaxGapRows)
	if err != nil {
		return nil, err
	}
	bin, err := intParam(q, "bin", -1, 0, analyze.MaxGapBin)
	if err != nil {
		return nil, err
	}
	return analyze.GapsOn(ctx, s.m, s.src, f, int(top), int(bin))
}
