package analyze

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"os"
	"sort"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

var updateExpCase = flag.Bool("update-experiences-case", false, "rewrite web/src/lib/data/testdata/experiences-case.json")

// expCasePath is shared with the UI's twin (web/src/lib/data/experiences.ts,
// experiences.test.ts): for the trace sets of the findings documents
// (testdata/findings-<name>.json.gz, internal/report TestFindingsDocsCurrent),
// the experiences at some thresholds and scopes as ExperiencesOn has them.
const expCasePath = "../../web/src/lib/data/testdata/experiences-case.json"

type expCaseRun struct {
	ThinkUs  int64        `json:"thinkUs"`
	Contexts []model.ID   `json:"contexts"` // nil: all
	Expect   *Experiences `json:"expect"`
}

var expCaseSets = map[string][]string{
	"io_waits":        {fixtures + "/io_waits.trc"},
	"multisession":    {fixtures + "/multisession_a.trc", fixtures + "/multisession_b.trc"},
	"parallel":        {fixtures + "/parallel.trc", fixtures + "/parallel_slave.trc"},
	"plsql_recursive": {fixtures + "/plsql_recursive.trc"},
	"two_boots":       {fixtures + "/basic_binds.trc", fixtures + "/bind_types.trc"},
	"workload":        {"../../testdata/sets/workload"},
}

func expCase(t *testing.T) []byte {
	t.Helper()
	names := make([]string, 0, len(expCaseSets))
	for n := range expCaseSets {
		names = append(names, n)
	}
	sort.Strings(names)
	out := map[string][]expCaseRun{}
	for _, name := range names {
		m := buildExp(t, expCaseSets[name]...)
		var runs []expCaseRun
		for _, z := range []int64{1000, 20000, DefaultThinkUs} {
			scopes := [][]model.ID{nil}
			if all := ExperiencesOf(m, z); len(all.Sessions) > 1 {
				scopes = append(scopes, all.Sessions[len(all.Sessions)-1].Contexts) // one session's
			}
			for _, ctxs := range scopes {
				x, err := ExperiencesOn(context.Background(), m, ModelFacts(m), Filter{Contexts: ctxs}, z)
				if err != nil {
					t.Fatal(err)
				}
				runs = append(runs, expCaseRun{ThinkUs: z, Contexts: ctxs, Expect: x})
			}
		}
		out[name] = runs
	}
	b, err := json.MarshalIndent(out, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	return append(b, '\n')
}

// TestExperiencesCaseCurrent: the shared case is what ExperiencesOn answers
// today (go test ./internal/analyze -run TestExperiencesCaseCurrent -update-experiences-case).
func TestExperiencesCaseCurrent(t *testing.T) {
	got := expCase(t)
	if *updateExpCase {
		if err := os.WriteFile(expCasePath, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(expCasePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("%s is not current: go test ./internal/analyze -run TestExperiencesCaseCurrent -update-experiences-case", expCasePath)
	}
}
