package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/engine"
	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/inputs"
	"golang.org/x/term"
)

// Remote trace files as arguments (docs/REMOTE.md § Remote inputs): a file
// argument written user@host[:port]:/abs/path or ssh://user@host[:port]/abs/path
// that is not a local file is copied over SSH, resuming, into
// <cache>/remote/<user@host[@port]>/<hash of its directory>/<base name>
// (the cache is $MTKPROF_CACHE or the user cache directory + /mtkprof), and
// the command reads the copy. resolveInputs is the one place that does it;
// buildModel calls it, so every command that builds a model takes remote
// files, and the few that do not build one (compare, lint) call it too.

// remoteTransport is -transport of the commands that take trace files
// (addRemoteFlags): how a remote input is reached.
var remoteTransport = "auto"

// addRemoteFlags registers -transport. addFollowFlag does it for the commands
// that read traces; compare and lint call it themselves.
func addRemoteFlags(fs *flag.FlagSet) {
	fs.StringVar(&remoteTransport, "transport", "auto", "ssh transport of a remote trace file (user@host[:port]:/path): auto (system ssh if found), cli (system ssh) or lib (Go library)")
}

// resolveLog is where resolveInputs writes its lines and its progress (the
// terminal's stderr; tests replace it). Never stdout: stdout is a command's
// output.
var resolveLog io.Writer = os.Stderr

// remoteOrigins maps the path of each local copy of a remote file made in
// this process to the name it had on the command line
// (user@host[:port]:/path), for the places that show where a trace came from.
var remoteOrigins = map[string]string{}

// shown is the name to show for the input at path p: its remote name for a
// copy of a remote file, else p.
func shown(p string) string {
	if o, ok := remoteOrigins[p]; ok {
		return o
	}
	return p
}

// shownAll is shown of each of ps.
func shownAll(ps []string) []string {
	out := make([]string, len(ps))
	for i, p := range ps {
		out[i] = shown(p)
	}
	return out
}

// displayPaths is report.DocOptions.DisplayPaths of the copies made so far.
func displayPaths() map[string]string {
	if len(remoteOrigins) == 0 {
		return nil
	}
	return remoteOrigins
}

// remoteArg reads arg as a remote file when it names one: it has the form
// and no local file of that name exists (an existing file is local whatever
// it looks like). A malformed argument of that form is an error.
func remoteArg(arg string) (spec remote.FileSpec, ok bool, err error) {
	if _, serr := os.Stat(arg); serr == nil {
		return spec, false, nil
	}
	return remote.ParseFileSpec(arg)
}

// argName is the name an argument gives its outputs: itself, or for a remote
// file its base name (the outputs go to the current directory, never into
// the cache).
func argName(arg string) string {
	if spec, ok, err := remoteArg(arg); ok && err == nil {
		if base, err := remote.LocalBase(spec.Path); err == nil {
			return base
		}
	}
	return arg
}

// cliCacheRoot is the directory of the copies of remote files (below it,
// remote/): $MTKPROF_CACHE, else <user cache dir>/mtkprof, else a directory
// in the temporary one, as the engine command finds its own.
func cliCacheRoot() string {
	dir, err := engine.CacheDefaultDir()
	if err != nil {
		return filepath.Join(os.TempDir(), "mtkprof")
	}
	return dir
}

// resolveInputs turns the file arguments of a command into local paths: a
// local argument stays as it is, a remote one is copied (resumed) into the
// cache and becomes its copy. One SSH connection is made per distinct
// target, and closed once its files are copied. The chain parts of a copied
// trace ("TRACE CONTINUES IN FILE") are copied next to it unless noFollow.
// Without a remote argument nothing happens and args is returned.
func resolveInputs(args []string, noFollow bool) ([]string, error) {
	type item struct {
		idx  int
		spec remote.FileSpec
	}
	var order []remote.Target
	groups := map[remote.Target][]item{}
	for i, a := range args {
		spec, ok, err := remoteArg(a)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		if _, seen := groups[spec.Target]; !seen {
			order = append(order, spec.Target)
		}
		groups[spec.Target] = append(groups[spec.Target], item{i, spec})
	}
	if len(order) == 0 {
		return args, nil
	}
	root := cliCacheRoot()
	ctx, stop := cliContext()
	defer stop()
	out := slices.Clone(args)
	for _, t := range order {
		var paths, locals []string
		for _, it := range groups[t] {
			l, err := remote.CopyPath(filepath.Join(root, "remote", t.DirName()), it.spec.Path)
			if err != nil {
				var ce *remote.CompressedError
				if errors.As(err, &ce) {
					return nil, fmt.Errorf("%s: a compressed file is not opened from a host; fetch it and open the copy: %s", args[it.idx], fetchThenOpen(t, it.spec.Path, path.Base(it.spec.Path)))
				}
				return nil, fmt.Errorf("%s: %w", args[it.idx], err)
			}
			out[it.idx] = l
			if !slices.Contains(locals, l) { // the same file named twice is copied once
				paths, locals = append(paths, it.spec.Path), append(locals, l)
			}
		}
		if err := fetchInputs(ctx, t, paths, locals, noFollow); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// fetchInputs copies the remote files paths of t to locals over one
// connection, then their chain parts, and says so on resolveLog. When t cannot
// be reached at all and every file has a complete copy from an earlier run
// (remote.CopyMark), it reads the copies as they are and says so, one line
// each, on resolveLog: the exit status and stdout are those of a run that
// copied them (docs/REMOTE.md § Remote inputs, "When the host is away").
func fetchInputs(ctx context.Context, t remote.Target, paths, locals []string, noFollow bool) error {
	s, err := cliSSHTarget(t, remoteTransport)
	if err != nil {
		return fmt.Errorf("%s: %w", t, err)
	}
	defer s.Close()
	spec := func(p string) string { return remote.FileSpec{Target: t, Path: p}.String() }
	prog := newProgress(resolveLog, t.String())
	res, err := remote.CopySet(ctx, s, paths, locals, remote.CopyOptions{Marks: true, Offline: true, Progress: prog.update})
	prog.end()
	if err != nil {
		var nf *remote.NotFileError
		var am *remote.ArchiveMemberError
		switch {
		case ctx.Err() != nil:
			return fmt.Errorf("interrupted while copying from %s (run again to resume)", t)
		case errors.As(err, &am):
			return fmt.Errorf("%s is inside the archive %s, and an archive is not opened from a host: fetch the archive and open the file in the copy: %s",
				spec(am.Path), spec(am.Archive), fetchThenOpen(t, am.Archive, path.Join(path.Base(am.Archive), am.Member)))
		case errors.As(err, &nf):
			return fmt.Errorf("%s is a directory, not a trace file: name the trace files (a remote directory or pattern is not expanded)", spec(nf.Path))
		}
		return fmt.Errorf("%s: %w", t, err)
	}
	say := func(remotePath, local string) {
		remoteOrigins[local] = spec(remotePath)
		fmt.Fprintf(resolveLog, "mtkprof: %s -> %s\n", spec(remotePath), local)
	}
	named := make([]inputs.File, len(paths))
	for i, p := range paths {
		named[i] = inputs.File{Remote: p, Local: locals[i]}
		if res.Offline {
			remoteOrigins[locals[i]] = spec(p)
			fmt.Fprintf(resolveLog, "mtkprof: %s is unreachable (%v); reading the copy of %s: %s\n", t, res.Cause, res.Marks[i].CopiedAt.Local().Format("2006-01-02 15:04"), locals[i])
		} else {
			say(p, locals[i])
		}
	}
	if noFollow {
		return nil
	}
	var parts []inputs.File
	var notes []string
	if res.Offline { // the parts an earlier run copied are next to the copies
		parts, notes = inputs.LocalChain(named)
		for _, p := range parts {
			remoteOrigins[p.Local] = spec(p.Remote)
		}
	} else {
		parts, notes, err = inputs.FetchChain(ctx, s, named, inputs.ChainOptions{})
		if err != nil {
			return fmt.Errorf("interrupted while copying from %s (run again to resume)", t)
		}
		for _, p := range parts {
			say(p.Remote, p.Local)
		}
	}
	for _, n := range notes {
		fmt.Fprintf(resolveLog, "mtkprof: note: %s\n", n)
	}
	return nil
}

// fetchThenOpen is the two commands that open what a host's path names but
// resumed copies cannot give: fetch the file (an archive, or the compressed
// file) into dir, then read it there. For a file inside a zip the second is
// the local form dir/x.zip/a.trc (internal/unpack reads one member of an
// archive named that way). The file given to open is relative to dir.
func fetchThenOpen(t remote.Target, remotePath, open string) string {
	return fmt.Sprintf("mtkprof fetch %s %s -o dir, then mtkprof report %s", t, quoteArg(remotePath), quoteArg("dir/"+open))
}

// quoteArg is s as one shell word: as it is when it has only plain characters,
// else in single quotes.
func quoteArg(s string) string {
	if s != "" && strings.Trim(s, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_./@:+,=-") == "" {
		return s
	}
	return remote.ShQuote(s)
}

// progress writes the bytes copied on one line when w is a terminal.
type progress struct {
	w     io.Writer
	label string
	show  bool
	last  time.Time
	shown bool
}

func newProgress(w io.Writer, label string) *progress {
	p := &progress{w: w, label: label}
	if f, ok := w.(*os.File); ok && term.IsTerminal(int(f.Fd())) {
		p.show = true
	}
	return p
}

func (p *progress) update(done, total int64, force bool) {
	if !p.show || (!force && time.Since(p.last) < 200*time.Millisecond) {
		return
	}
	p.last, p.shown = time.Now(), true
	fmt.Fprintf(p.w, "\rmtkprof: copying from %s  %s / %s", p.label, mb(done), mb(total))
}

func (p *progress) end() {
	if p.shown {
		fmt.Fprintln(p.w)
	}
}

// remoteFormHint is the sentence for a command that takes the target and
// the path apart (fetch, follow), given one argument that is a remote file
// in the single-argument form.
func remoteFormHint(cmd, arg string) string {
	spec, ok, err := remote.ParseFileSpec(arg)
	if !ok || err != nil {
		return ""
	}
	target := spec.Target.String()
	if cmd == "follow" {
		return fmt.Sprintf("%s names a file on a host; follow takes the target and the path apart: mtkprof follow %s %s [-serve]", arg, target, spec.Path)
	}
	return fmt.Sprintf("%s names a file on a host; fetch takes the target and the paths apart: mtkprof fetch %s %s [-o dir] (the commands that read traces, such as report, html and serve, take %s as it is and copy it themselves)", arg, target, path.Clean(spec.Path), arg)
}

// refuseRemote is the error of a command that does not read remote files:
// why it does not (a clause), nil when none of args is one.
func refuseRemote(cmd, why string, args []string) error {
	for _, a := range args {
		spec, ok, err := remoteArg(a)
		switch {
		case err != nil:
			return fmt.Errorf("%s: %w", cmd, err)
		case ok:
			return fmt.Errorf("%s: %s is a remote file, and %s; copy it first: mtkprof fetch %s %s", cmd, a, why, spec.Target, spec.Path)
		}
	}
	return nil
}
