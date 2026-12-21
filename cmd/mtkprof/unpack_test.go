package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/unpack/packtest"
)

// The commands take a compressed trace as the trace: the reports go next to
// the archive, name it, and nothing stays in the temporary directory.
func TestCompressedInputs(t *testing.T) {
	const src = "../../testdata/traces/19c/basic_binds.trc"
	tmp, dir := t.TempDir(), t.TempDir()
	t.Setenv("TMPDIR", tmp)
	t.Setenv("TMP", tmp) // Windows
	gz := packtest.Gzip(t, dir, src)
	z := packtest.Zip(t, filepath.Join(dir, "case.zip"), packtest.Member{Name: "trace/basic_binds.trc", Src: src})
	member := filepath.Join(z, "trace", "basic_binds.trc")
	plain := filepath.Join(dir, "plain.txt")
	if err := cmdReport([]string{src, "-o", plain}); err != nil {
		t.Fatal(err)
	}
	want, _ := os.ReadFile(plain)
	for i, in := range []string{gz, z, member} {
		out := filepath.Join(dir, "out.txt")
		if err := cmdReport([]string{in, "-o", out}); err != nil {
			t.Fatal(err)
		}
		got, _ := os.ReadFile(out)
		if strings.Contains(string(got), "mtkprof-unpack") {
			t.Errorf("input %d: the report shows the temporary path", i)
		}
		shown := in
		if i == 1 {
			shown = member
		}
		if g := strings.ReplaceAll(string(got), shown, src); g != string(want) {
			t.Errorf("input %d: the report differs from the plain file's", i)
		}
		cleanUp()
	}
	if err := cmdDefault([]string{gz}); err != nil {
		t.Fatal(err)
	}
	if err := cmdExport([]string{gz}); err != nil {
		t.Fatal(err)
	}
	if err := cmdHTML([]string{member}); err != nil {
		t.Fatal(err)
	}
	if err := cmdLint([]string{z}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{gz + ".txt", gz + ".html", filepath.Join(dir, "basic_binds.csv"), filepath.Join(dir, "basic_binds.html")} {
		if _, err := os.Stat(p); err != nil {
			t.Error(err)
		}
	}
	cleanUp()
	if ents, _ := os.ReadDir(tmp); len(ents) != 0 {
		t.Errorf("left in the temporary directory: %v", ents)
	}
}
