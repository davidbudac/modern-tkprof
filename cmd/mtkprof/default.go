package main

import (
	"flag"
	"fmt"
	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"os"
	"strings"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/report"
	"github.com/davidbudac/modern-tkprof/internal/ui"
	"github.com/davidbudac/modern-tkprof/internal/unpack"
)

// isTraceArg tells whether the first argument starts the default command
// (`mtkprof <trace...>`) rather than naming a subcommand: a flag, an existing
// path, or something that looks like one (so a mistyped file name reports
// "no such file" instead of "unknown command").
func isTraceArg(a string) bool {
	if strings.HasPrefix(a, "-") && a != "-" {
		return true
	}
	if _, err := os.Stat(a); err == nil {
		return true
	}
	if _, ok, err := remote.ParseFileSpec(a); ok || err != nil { // a remote file, or meant to be one
		return true
	}
	return strings.ContainsAny(a, `/\.`)
}

// defaultOut is the stem of the default command's outputs: the first input
// as given (trace.trc -> trace.trc.txt, trace.trc.html), a directory without
// its trailing separator; a remote file's base name (the outputs go to the
// current directory).
func defaultOut(files []string) string {
	return strings.TrimRight(unpack.Beside(argName(files[0])), `/\`)
}

// cmdDefault is `mtkprof <trace...>`: one parse, the text report written to
// <trace>.txt and the HTML report to <trace>.html. It takes the flags of
// report and html.
func cmdDefault(args []string) error {
	fs := flag.NewFlagSet("mtkprof", flag.ExitOnError)
	rf := refFlag(fs)
	opts := report.TextOptions{}
	fc := findingsFlag(fs)
	fs.StringVar(&opts.Sort, "sort", "elapsed", "statement order: elapsed|self|cpu|execs|disk|query|rows|line")
	fs.IntVar(&opts.Top, "top", 0, "only the top N statements (0 = all)")
	fs.IntVar(&opts.Execs, "execs", 20, "executions to list per statement (0 = none, -1 = all)")
	opts.Binds = 5
	bf := addReportBindFlags(fs, &opts.Binds)
	fs.BoolVar(&opts.Sys, "sys", true, "include recursive SYS statements")
	fs.IntVar(&opts.Width, "width", 120, "report width")
	fs.IntVar(&opts.ExpList, "experiences", 10, "user experiences to list, the longest first (0 = none, -1 = all)")
	ef := addExperienceFlags(fs)
	facts := fs.Bool("facts", true, "HTML: include raw fact tables (needed for drill-down)")
	pv := planVizFlag(fs)
	nf := addFollowFlag(fs)
	addAggregateFlag(fs)
	addViewFlag(fs)
	files := parseArgs(fs, args)
	th, err := loadThresholds(*fc)
	if err != nil {
		return err
	}
	opts.Thresholds = th
	useThresholds(th)
	expThink = int64(ef.think)
	m, err := buildModel(files, *nf)
	if err != nil {
		return err
	}
	if err := applyRef(m, *rf); err != nil {
		return err
	}
	bf.apply(m)
	base := defaultOut(files)
	txt := base + ".txt"
	f, err := os.Create(txt)
	if err != nil {
		return err
	}
	v, oerr := openView(m, bf, true, true) // one scan for the text and the HTML
	if oerr != nil {
		f.Close()
		return oerr
	}
	defer v.done()
	switch {
	case v.opt != nil: // a 10053 file: the text report is its digest
		err = report.OptText(f, v.opt)
	case v.diag != nil: // a diag file: likewise
		err = report.DiagText(f, v.diag)
	default:
		opts.Experiences = analyze.ExperiencesOf(m, int64(ef.think))
		if ef.id > 0 && opts.Experiences != nil {
			opts.Experience = ef.id
		}
		err = report.Text(f, m, opts)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "wrote", txt)
	if !ui.Built() {
		return fmt.Errorf("built without the web UI (make web, then rebuild): %s.html not written", base)
	}
	return writeHTML(base+".html", v.dm, v.options(report.DocOptions{Facts: *facts && !aggregate, Packed: true, PlanVizURL: *pv, Thresholds: th}))
}
