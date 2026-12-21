// Package inputs finishes the copy of remote trace files that a command or
// an engine session opens like local ones (docs/REMOTE.md § Remote inputs):
// a trace that continues in another file ("TRACE CONTINUES IN FILE",
// "TRACE CONTINUED FROM FILE") is read with its parts, and a copy made on
// its own has none of them next to it, so they are found on the host and
// copied next to it.
package inputs

import (
	"context"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/remote"
)

// File is a remote file and its local copy.
type File struct {
	Remote string // absolute path on the host
	Local  string
}

// MaxParts bounds the chain parts fetched for one request.
const MaxParts = 64

// ChainOptions configure FetchChain.
type ChainOptions struct {
	NoGzip bool
	// Lock, when set, is called before a part is written and its result
	// after (a local copy another job may write too).
	Lock func(ctx context.Context, local string) (unlock func(), err error)
	// Logf, when set, is told of every part fetched.
	Logf func(format string, a ...any)
}

// FetchChain copies the chain parts of the named files next to them: for
// every file (the named ones, then each part found), the file its
// "TRACE CONTINUES IN FILE" and "TRACE CONTINUED FROM FILE" markers name,
// looked up on the host as model.FindContinuation looks next to a local one
// (remoteChainFile) and copied, resuming, next to the copy that names it
// under its remote base name, which is where the local reader looks. A
// marker whose file is among the named ones (by base name or by the name in
// its header) needs nothing. Only a part in the same remote directory as the
// file that names it is copied (two directories of one host may hold files of
// one name, and the local copies of a directory share a folder); a part
// that is not found, or lives in another directory, is a note, as is a part
// that cannot be copied: the trace is then read without it. The parts are
// returned in the order found. An error is a cancelled context.
func FetchChain(ctx context.Context, s remote.SSH, named []File, o ChainOptions) (parts []File, notes []string, err error) {
	seen := map[string]bool{}
	for _, f := range named {
		seen[f.Remote] = true
	}
	// names the markers of a file may refer to, among the files read
	hasName := func(want string) bool {
		for _, f := range append(named[:len(named):len(named)], parts...) {
			if path.Base(f.Remote) == want || model.HeaderNameOf(f.Local) == want {
				return true
			}
		}
		return false
	}
	queue := append([]File(nil), named...)
	for i := 0; i < len(queue); i++ {
		cur := queue[i]
		from, to, perr := model.ProbeChain(cur.Local)
		if perr != nil {
			notes = append(notes, fmt.Sprintf("%s: %v", path.Base(cur.Remote), perr))
			continue
		}
		for _, m := range []struct{ ref, what string }{{to, "continues in"}, {from, "continues"}} {
			if m.ref == "" || hasName(model.ChainBase(m.ref)) {
				continue
			}
			note := func(why string) {
				notes = append(notes, fmt.Sprintf("%s %s %s: %s", path.Base(cur.Remote), m.what, model.ChainBase(m.ref), why))
			}
			if len(parts) >= MaxParts {
				note("not fetched (more than " + fmt.Sprint(MaxParts) + " parts)")
				continue
			}
			rp, ferr := ChainFile(ctx, s, m.ref, cur.Remote, func(r string) bool { return seen[r] })
			if ctx.Err() != nil {
				return parts, notes, ctx.Err()
			}
			switch {
			case ferr != nil:
				note("not found on the host: " + ferr.Error())
				continue
			case rp == "":
				note("not found on the host")
				continue
			case path.Dir(rp) != path.Dir(cur.Remote):
				note("found at " + rp + ", in another directory: name it as an input")
				continue
			}
			part := File{Remote: rp, Local: filepath.Join(filepath.Dir(cur.Local), path.Base(rp))}
			if ferr := fetchOne(ctx, s, part, o); ferr != nil {
				if ctx.Err() != nil {
					return parts, notes, ctx.Err()
				}
				note("not fetched: " + ferr.Error())
				continue
			}
			seen[rp] = true
			parts = append(parts, part)
			queue = append(queue, part)
			if o.Logf != nil {
				o.Logf("%s %s %s: fetched it next to the copy", path.Base(cur.Remote), m.what, path.Base(rp))
			}
		}
	}
	return parts, notes, nil
}

func fetchOne(ctx context.Context, s remote.SSH, f File, o ChainOptions) error {
	if o.Lock != nil {
		unlock, err := o.Lock(ctx, f.Local)
		if err != nil {
			return err
		}
		defer unlock()
	}
	// a part gets its completeness marker like the named files: an open that finds the host away reads it
	_, err := remote.CopySet(ctx, s, []string{f.Remote}, []string{f.Local}, remote.CopyOptions{NoGzip: o.NoGzip, Marks: true})
	return err
}

// LocalChain finds the chain parts of the named files that are already next
// to their copies, without asking the host: what an open of a host that
// cannot be reached hands to the local reader. It follows the markers the way
// the local reader (model.FindContinuation) and FetchChain do, so it finds the
// parts an online open copied, under the remote name the copy has. A part's
// remote path is the file's remote directory and its name. A part whose copy
// has no valid completeness marker, one the copies do not hold, and a marker
// that names a file outside the copy's directory are notes; the first still
// is read, as it is. The parts are returned in the order found.
func LocalChain(named []File) (parts []File, notes []string) {
	seen := map[string]bool{}
	for _, f := range named {
		seen[f.Local] = true
	}
	hasName := func(want string) bool {
		for _, f := range append(named[:len(named):len(named)], parts...) {
			if path.Base(f.Remote) == want || model.HeaderNameOf(f.Local) == want {
				return true
			}
		}
		return false
	}
	queue := append([]File(nil), named...)
	for i := 0; i < len(queue) && len(parts) < MaxParts; i++ {
		cur := queue[i]
		from, to, err := model.ProbeChain(cur.Local)
		if err != nil {
			notes = append(notes, fmt.Sprintf("%s: %v", path.Base(cur.Remote), err))
			continue
		}
		for _, m := range []struct{ ref, what string }{{to, "continues in"}, {from, "continues"}} {
			if m.ref == "" || hasName(model.ChainBase(m.ref)) {
				continue
			}
			found := model.FindContinuation(m.ref, cur.Local, func(c string) bool { return seen[c] })
			switch {
			case found == "":
				notes = append(notes, fmt.Sprintf("%s %s %s: no copy of it here (the host cannot be reached)", path.Base(cur.Remote), m.what, model.ChainBase(m.ref)))
				continue
			case filepath.Dir(found) != filepath.Dir(cur.Local):
				continue // not one of the copies: the local reader finds it where it is
			}
			part := File{Remote: path.Join(path.Dir(cur.Remote), filepath.Base(found)), Local: found}
			if _, ok := remote.ReadMark(found); !ok {
				notes = append(notes, fmt.Sprintf("%s %s %s: its copy is not known to be complete, and is read as it is", path.Base(cur.Remote), m.what, path.Base(found)))
			}
			seen[found] = true
			parts = append(parts, part)
			queue = append(queue, part)
		}
	}
	return parts, notes
}

// remoteHeaderScan bounds how many files next to a remote file are read to
// find a chain member by the name in its header.
const remoteHeaderScan = 64

// ChainFile finds on the host the file a chain marker ref of the remote
// file from names, as model.FindContinuation does locally: the path in the
// marker, that name in from's directory, else a *.trc file there (newest
// first, at most remoteHeaderScan) whose header names it. skip excludes
// remote paths (the chain so far); "" when there is none.
func ChainFile(ctx context.Context, cl remote.SSH, ref, from string, skip func(string) bool) (string, error) {
	ref = strings.ReplaceAll(ref, `\`, "/")
	dir, want := path.Dir(from), path.Base(ref)
	for _, c := range []string{ref, path.Join(dir, want)} {
		if skip(c) {
			continue
		}
		if _, err := remote.Stat(ctx, cl, c); err == nil {
			return c, nil
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
	}
	ents, err := cl.Ls(ctx, dir)
	if err != nil {
		return "", err
	}
	sort.SliceStable(ents, func(i, j int) bool { return ents[i].ModTime.After(ents[j].ModTime) })
	n := 0
	for _, e := range ents {
		if e.Dir || e.Link || !strings.HasSuffix(strings.ToLower(e.Name), ".trc") || skip(e.Path) {
			continue
		}
		if n++; n > remoteHeaderScan {
			break
		}
		if head, err := Head(ctx, cl, e.Path, 1024); err == nil && model.HeaderName(head) == want {
			return e.Path, nil
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
	}
	return "", nil
}

// Head is the first n bytes of the remote file p (fewer when it is shorter).
func Head(ctx context.Context, cl remote.SSH, p string, n int) ([]byte, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	w := &headWriter{max: n, full: cancel}
	err := cl.Fetch(ctx, p, w, remote.FetchOptions{NoGzip: true})
	if len(w.b) >= n || err == nil {
		return w.b, nil
	}
	return nil, err
}

// headWriter keeps the first max bytes written and then stops the writer.
type headWriter struct {
	b    []byte
	max  int
	full func()
}

var errHeadFull = errors.New("enough")

func (w *headWriter) Write(p []byte) (int, error) {
	k := min(len(p), w.max-len(w.b))
	w.b = append(w.b, p[:k]...)
	if len(w.b) >= w.max {
		w.full()
		return k, errHeadFull
	}
	return len(p), nil
}
