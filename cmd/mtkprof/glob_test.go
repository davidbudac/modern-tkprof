package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestGlobArgs(t *testing.T) {
	// brackets in the directory name are part of the name, not a pattern
	dir := filepath.Join(t.TempDir(), "run [1]")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	p := func(name string) string { return filepath.Join(dir, name) }
	for _, n := range []string{"b.trc", "a.trc", "c.txt"} {
		if err := os.WriteFile(p(n), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct{ in, want []string }{
		{[]string{p("*.trc")}, []string{p("a.trc"), p("b.trc")}},
		{[]string{p("c.txt"), p("?.trc")}, []string{p("c.txt"), p("a.trc"), p("b.trc")}},
		{[]string{p("*.none")}, []string{p("*.none")}},
		{[]string{"oracle@db:/u01/trace/*.trc"}, []string{"oracle@db:/u01/trace/*.trc"}},
	} {
		if got := globArgs(c.in); !slices.Equal(got, c.want) {
			t.Errorf("globArgs(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
