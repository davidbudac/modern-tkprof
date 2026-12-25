package engine

import (
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// pinx_worker_w06/_w11/_w16/_w21 are composition clones of pinx_worker (testdata/traces/19c/README.md):
// they add nothing to the round trips, only time.
var cloneRe = regexp.MustCompile(`pinx_worker_w(06|11|16|21)\.trc$`)

// fixtureSets lists every trace fixture of every version (the clones apart) as a single-file set,
// plus the multi-file sets (multisession a + b, PX coordinator + slave).
func fixtureSets() map[string][]string {
	sets := map[string][]string{}
	dirs, _ := filepath.Glob("../../testdata/traces/*")
	sort.Strings(dirs)
	for _, d := range dirs {
		v := filepath.Base(d)
		files, _ := filepath.Glob(filepath.Join(d, "*.trc"))
		have := map[string]string{}
		for _, f := range files {
			if cloneRe.MatchString(f) {
				continue
			}
			name := strings.TrimSuffix(filepath.Base(f), ".trc")
			have[name] = f
			sets[v+"/"+name] = []string{f}
		}
		for name, parts := range map[string][2]string{"multi_a_b": {"multisession_a", "multisession_b"}, "px_set": {"parallel", "parallel_slave"}} {
			if a, b := have[parts[0]], have[parts[1]]; a != "" && b != "" {
				sets[v+"/"+name] = []string{a, b}
			}
		}
	}
	return sets
}

func sortedKeys(m map[string][]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
