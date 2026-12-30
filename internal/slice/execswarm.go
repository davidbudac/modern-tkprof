package slice

import (
	"context"
	"net/url"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
)

// execSwarm answers GET /api/exec/swarm?stmt=<id>&limit=N (+ from, to,
// contexts): every execution of the statement in scope with its time taken
// apart (analyze.ExecSwarmOn), by start; above limit every k-th by start and
// the slowest analyze.SwarmSlowest, with the numbers over all of them. events
// and idle are accepted and change nothing: the swarm does not apply the
// event filter, and an in-call wait of the Idle class is part of the
// execution's elapsed time.
func (s *Server) execSwarm(ctx context.Context, q url.Values) (any, error) {
	if q.Get("stmt") == "" {
		return nil, bad("stmt: required")
	}
	sp, err := s.stmtParam(q)
	if err != nil {
		return nil, err
	}
	limit, err := intParam(q, "limit", analyze.DefaultSwarmRows, 1, analyze.MaxSwarmRows)
	if err != nil {
		return nil, err
	}
	f, err := s.scope(q)
	if err != nil {
		return nil, err
	}
	f.Keep = nil
	return analyze.ExecSwarmOn(ctx, s.m, s.src, f, *sp, analyze.ExecSwarmOpts{Limit: int(limit)})
}
