package slice

import (
	"context"
	"net/url"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
)

// Rows of one /api/locks/waits answer.
const (
	DefaultLockWaitRows = 20000
	MaxLockWaitRows     = 200000
)

// lockWaits answers GET /api/locks/waits?limit=N (+ from, to, contexts,
// events, stmt, event, idle): the enqueue waits in scope (analyze.LockWaitsOn),
// each with its trace line, session context, statement, call, tim, ela, event
// and the lock its parameters name (type, mode, id1 = p2, id2 = p3, obj#), by
// start; above limit the longest, with partial set (total and us stay those of
// all). /api/waits cannot serve the lock queues: 1,000 rows at most, and its
// event filter keeps the other waits of the same calls.
func (s *Server) lockWaits(ctx context.Context, q url.Values) (any, error) {
	f, err := s.filter(q, true)
	if err != nil {
		return nil, err
	}
	limit, err := intParam(q, "limit", DefaultLockWaitRows, 1, MaxLockWaitRows)
	if err != nil {
		return nil, err
	}
	return analyze.LockWaitsOn(ctx, s.src, f, analyze.EnqueueEvents(s.m.Events), int(limit))
}
