package slice

import (
	"context"
	"net/url"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
)

// cursorLives answers GET /api/cursors/lives?limit=N (+ from, to, contexts,
// stmt): the cursor lives in scope (analyze.CursorLivesOn: a life is the
// calls on one cursor number of a session from the first to the CLOSE), rows
// by start, above limit the first limit of them (partial), with the
// statements' counts over all. events is accepted and not applied (a life is
// whole or not there); idle changes nothing: lives are made of calls.
func (s *Server) cursorLives(ctx context.Context, q url.Values) (any, error) {
	f, err := s.filter(q, false)
	if err != nil {
		return nil, err
	}
	limit, err := intParam(q, "limit", analyze.DefaultCursorLives, 1, analyze.MaxCursorLives)
	if err != nil {
		return nil, err
	}
	return analyze.CursorLivesOn(ctx, s.m, s.src, f, int(limit))
}
