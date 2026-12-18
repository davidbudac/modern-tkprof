package slice

import (
	"context"
	"fmt"
	"net/url"
	"slices"
	"sort"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"github.com/davidbudac/modern-tkprof/internal/model"
)

const (
	maxFilterEvents = 1000
	maxKeeps        = 4 // event filters kept compiled per server (a bit per call each)
)

// keptEvents is a compiled event filter and what it was compiled for.
type keptEvents struct {
	ids          []model.ID // sorted, distinct
	calls, waits int64      // rows of the source then (a live session's grow)
	keep         *analyze.EventKeep
}

// eventKeep compiles the event filter for ids, or returns the one compiled
// before: the requests of a view come together and share one scan of the waits
// (so it is not bound to the context of the request that happens to be first).
func (s *Server) eventKeep(ids []model.ID) (*analyze.EventKeep, error) {
	ids = slices.Clone(ids)
	slices.Sort(ids)
	ids = slices.Compact(ids)
	calls, waits := s.src.NumCalls(), s.src.NumWaits()
	s.keepMu.Lock()
	defer s.keepMu.Unlock()
	for i, k := range s.keeps {
		if k.calls == calls && k.waits == waits && slices.Equal(k.ids, ids) {
			s.keeps = slices.Insert(slices.Delete(s.keeps, i, i+1), 0, k)
			return k.keep, nil
		}
	}
	keep, err := analyze.KeepEvents(context.Background(), s.m, s.src, ids)
	if err != nil {
		return nil, err
	}
	s.keeps = slices.Insert(s.keeps, 0, keptEvents{ids, calls, waits, keep})
	s.keeps = s.keeps[:min(len(s.keeps), maxKeeps)]
	return keep, nil
}

// linesEventsResponse is the lines of a file an event filter keeps.
type linesEventsResponse struct {
	Total     int      `json:"total"`   // lines of the file
	Lines     int      `json:"lines"`   // lines kept
	Matches   int      `json:"matches"` // WAIT lines of the events
	Calls     int      `json:"calls"`   // calls kept
	Runs      [][2]int `json:"runs"`    // the kept lines, 1-based and inclusive, in line order
	Truncated bool     `json:"truncated"`
}

// linesEvents answers /api/lines/events?file=&ids=1,2[&limit=N]: the lines of
// the rows the event filter keeps (analyze.EventKeep). For a kept call they are
// its own line, the WAIT lines inside it and its BINDS block; for a wait of the
// events between calls, the line and its two neighbours. The whole file counts,
// as for the statement filter: the window and the contexts are not read.
func (s *Server) linesEvents(ctx context.Context, q url.Values) (any, error) {
	fi, li, f, err := s.fileParam(q)
	if err != nil {
		return nil, err
	}
	if q.Get("ids") == "" {
		return nil, bad("ids is required")
	}
	ids, err := idList(q, "ids", len(s.m.Events), maxFilterEvents)
	if err != nil {
		return nil, err
	}
	limit, err := intParam(q, "limit", defStmtRuns, 1, maxStmtRuns)
	if err != nil {
		return nil, err
	}
	keep, err := s.eventKeep(ids)
	if err != nil {
		return nil, err
	}
	out := &linesEventsResponse{Total: li.Lines(), Runs: [][2]int{}}
	var runs [][2]int
	add := func(from, to int) {
		if from, to = max(from, 1), min(to, out.Total); from <= to {
			runs = append(runs, [2]int{from, to})
		}
	}
	binds := false
	for row := f.calls.lo; row < f.calls.hi; row++ {
		if row&4095 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		if !keep.Call(model.ID(row)) { // (a call's id is its row)
			continue
		}
		c, ok := s.src.CallAt(row)
		if !ok {
			return nil, fmt.Errorf("read call row %d", row)
		}
		out.Calls++
		binds = binds || c.BindSet >= 0
		add(int(c.Line), int(c.Line))
	}
	for row := f.waits.lo; row < f.waits.hi; row++ {
		if row&4095 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		w, ok := s.src.WaitAt(row)
		if !ok {
			return nil, fmt.Errorf("read wait row %d", row)
		}
		if !keep.Wait(&w) {
			continue
		}
		around := 0
		if keep.Event(w.Event) {
			out.Matches++
			if w.Between || w.Call == model.None {
				around = 1
			}
		}
		add(int(w.Line)-around, int(w.Line)+around)
	}
	if binds {
		blocks, err := s.bindClaims(ctx, fi, li, f)
		if err != nil {
			return nil, err
		}
		for _, b := range blocks {
			if keep.Call(b.call) {
				add(b.from, b.to)
			}
		}
	}
	sort.Slice(runs, func(i, j int) bool { return runs[i][0] < runs[j][0] })
	var all [][2]int
	for _, r := range runs {
		if n := len(all); n > 0 && r[0] <= all[n-1][1]+1 {
			all[n-1][1] = max(all[n-1][1], r[1])
			continue
		}
		all = append(all, r)
	}
	for _, r := range all {
		out.Lines += r[1] - r[0] + 1
	}
	if len(all) > int(limit) {
		all, out.Truncated = all[:limit], true
	}
	if len(all) > 0 {
		out.Runs = all
	}
	return out, nil
}
