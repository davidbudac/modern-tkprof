// Package packtest makes archives of the real trace fixtures for tests, so no
// binary fixture is committed.
package packtest

import (
	"archive/zip"
	"compress/gzip"
	"os"
	"path/filepath"
	"testing"
)

// Gzip writes src compressed to dir/<base>.gz and returns its path.
func Gzip(t testing.TB, dir, src string) string {
	t.Helper()
	b, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, filepath.Base(src)+".gz")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	w := gzip.NewWriter(f)
	if _, err := w.Write(b); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return p
}

// Member is a file of an archive: its name there and the file it is read from
// (Src) or its bytes.
type Member struct {
	Name, Src string
	Data      []byte
}

// Zip writes the members to the zip archive p and returns p.
func Zip(t testing.TB, p string, members ...Member) string {
	t.Helper()
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	w := zip.NewWriter(f)
	for _, m := range members {
		b := m.Data
		if m.Src != "" {
			if b, err = os.ReadFile(m.Src); err != nil {
				t.Fatal(err)
			}
		}
		o, err := w.Create(m.Name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := o.Write(b); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return p
}
