package main

import (
	"flag"
	"fmt"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"github.com/davidbudac/modern-tkprof/internal/model"
)

// User experiences (docs/DESIGN.md § User experiences): -think sets the
// threshold, -experience ID scopes a command to one experience (its window
// and its session's contexts).

// expThink is the threshold an aggregation-only build segments at (0: none);
// report sets it before buildModel (the build keeps no facts to scan later).
var expThink int64

// thinkFlag is a duration of at least 1 µs, in µs.
type thinkFlag int64

func (f *thinkFlag) String() string {
	if f == nil {
		return ""
	}
	return (time.Duration(*f) * time.Microsecond).String()
}

func (f *thinkFlag) Set(v string) error {
	d, err := time.ParseDuration(v)
	if err != nil {
		return fmt.Errorf("a duration such as 1s, 250ms or 500us")
	}
	if d < time.Microsecond {
		return fmt.Errorf("at least 1us")
	}
	*f = thinkFlag(d / time.Microsecond)
	return nil
}

type expFlags struct {
	think thinkFlag
	id    int
}

func addExperienceFlags(fs *flag.FlagSet) *expFlags {
	e := &expFlags{think: thinkFlag(analyze.DefaultThinkUs)}
	fs.Var(&e.think, "think", "user experiences: the think time (waits for the client between calls) that separates two (default 1s)")
	fs.IntVar(&e.id, "experience", 0, "scope to user experience ID (its time window and its session's contexts; ids as report lists them at -think)")
	return e
}

// scope sets f to experience e.id of m (nothing without -experience); the
// window and the contexts are the experience's, so -from/-to/-contexts
// (scoped: given) conflict.
func (e *expFlags) scope(m *model.Model, f *analyze.Filter, scoped bool) (*analyze.Experience, error) {
	if e.id == 0 {
		return nil, nil
	}
	if scoped {
		return nil, fmt.Errorf("-experience sets the window and the contexts: leave out the window and context flags")
	}
	x := analyze.ExperiencesOf(m, int64(e.think))
	if x == nil {
		return nil, fmt.Errorf("-experience needs the trace's calls and waits (not -aggregate)")
	}
	ex := x.ByID(e.id)
	if ex == nil {
		return nil, fmt.Errorf("-experience %d: the trace has %d user experiences at -think %s", e.id, x.Count, e.think.String())
	}
	s := x.Scope(ex)
	f.StartTim, f.EndTim, f.Contexts = s.StartTim, s.EndTim, s.Contexts
	return ex, nil
}
