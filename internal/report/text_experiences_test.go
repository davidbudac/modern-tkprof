package report

import (
	"bytes"
	"regexp"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"github.com/davidbudac/modern-tkprof/internal/model"
)

// The text report lists the longest experiences; an aggregation-only build
// that segmented while it read lists the same. The report of one experience
// is its scope's profile: the total is the experience's response time.
func TestTextExperiences(t *testing.T) {
	files := []string{"../../testdata/traces/19c/basic_binds.trc"}
	full, err := model.BuildFiles(files, model.Options{})
	if err != nil {
		t.Fatal(err)
	}
	agg, err := model.BuildFiles(files, model.Options{Aggregate: true, NewSink: func(m *model.Model) model.Sink {
		return analyze.NewAccumulator(m, analyze.DefaultThresholds()).WithExperiences(1000)
	}})
	if err != nil {
		t.Fatal(err)
	}
	section := func(m *model.Model) string {
		var b bytes.Buffer
		o := TextOptions{Sort: "elapsed", Width: 120, Experiences: analyze.ExperiencesOf(m, 1000), ExpList: 3}
		if err := Text(&b, m, o); err != nil {
			t.Fatal(err)
		}
		s := b.String()
		i := strings.Index(s, "USER EXPERIENCES")
		if i < 0 {
			t.Fatal("no USER EXPERIENCES section")
		}
		return s[i : i+strings.Index(s[i:], "\n\n")]
	}
	f := section(full)
	if a := section(agg); a != f {
		t.Errorf("aggregate:\n%s\nfull:\n%s", a, f)
	}
	if rows := regexp.MustCompile(`(?m)^ +\d+ 51\.4357 `).FindAllString(f, -1); len(rows) != 3 {
		t.Errorf("%d rows, want the 3 longest:\n%s", len(rows), f)
	}

	x := analyze.ExperiencesOf(full, 1000)
	var b bytes.Buffer
	if err := Text(&b, full, TextOptions{Sort: "elapsed", Width: 120, Experiences: x, Experience: 3}); err != nil {
		t.Fatal(err)
	}
	want := regexp.MustCompile(`Total response time +` + regexp.QuoteMeta(secs(x.ByID(3).ResponseUs)) + ` +100\.0%`)
	if !strings.Contains(b.String(), "USER EXPERIENCE 3 of 11") || !want.MatchString(b.String()) {
		t.Errorf("experience 3 report:\n%s", b.String())
	}
	if err := Text(&b, full, TextOptions{Experiences: x, Experience: 99}); err == nil {
		t.Error("experience 99 of 11: no error")
	}
}
