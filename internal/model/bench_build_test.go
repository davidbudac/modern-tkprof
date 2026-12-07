package model_test

import (
	"os"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/model"
)

// BenchmarkBuildFile builds the model of the file named by MTK_BENCH_FILE
// (go test ./internal/model -run - -bench BuildFile): full, as the CLI's
// report, and aggregate, as -aggregate and the engine (without the spill).
// BenchmarkParseFile in internal/trace is the parser alone.
func BenchmarkBuildFile(b *testing.B) {
	path := os.Getenv("MTK_BENCH_FILE")
	if path == "" {
		b.Skip("MTK_BENCH_FILE not set")
	}
	fi, err := os.Stat(path)
	if err != nil {
		b.Fatal(err)
	}
	for _, c := range []struct {
		name string
		opts func() model.Options
	}{
		{"full", func() model.Options { return model.Options{} }},
		{"aggregate", aggOptions},
	} {
		b.Run(c.name, func(b *testing.B) {
			b.SetBytes(fi.Size())
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				if _, err := model.BuildFiles([]string{path}, c.opts()); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

