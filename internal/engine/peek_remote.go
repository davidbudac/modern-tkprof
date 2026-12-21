package engine

import (
	"context"
	"errors"
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/peek"
	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshcli"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshlib"
)

// The peek of files on an ssh host (docs/REMOTE.md § Peeking at remote
// files): POST /engine/connections/{id}/peek answers like POST /engine/peek,
// from the first and the last bytes of each file (peek.Capped) instead of the
// whole of it, so the picker can fill its columns for a host without copying
// the files.
func init() {
	routes = append(routes, struct {
		pattern string
		handler func(*Server, http.ResponseWriter, *http.Request)
	}{"POST /engine/connections/{id}/peek", (*Server).peekConnection})
}

const (
	// maxRemotePeeks bounds the paths of one request: each is up to two reads on the host.
	maxRemotePeeks = 64
	// remotePeekWorkers is how many files of one connection are read at once, across requests: the system ssh starts a process for each.
	remotePeekWorkers = 4
	// listingTTL is how long a directory listing stays: the peeks that follow the listing a picker has just made reuse it (their size and
	// time come from it), and the batches of one screen do not list a directory of thousands of files again and again.
	listingTTL = 20 * time.Second
	// maxListings bounds the directories kept per connection.
	maxListings = 8
	// remotePeekCacheMax bounds the summaries kept per connection.
	remotePeekCacheMax = 5000
)

// remotePeeks is what a connection keeps for peeks: the listings of directories, the summaries of files already peeked at (by path, size
// and time, so a file that changed is read again), and the limit on the files read at once. A replaced or deleted connection takes them with it.
type remotePeeks struct {
	mu    sync.Mutex
	lists map[string]dirListing
	sums  map[string]peek.Summary
	sem   chan struct{}
}

type dirListing struct {
	at      time.Time
	entries map[string]remote.Entry // by name
}

// noteListing keeps the listing of directory dir (GET .../ls and the peek's own).
func (p *remotePeeks) noteListing(dir string, ents []remote.Entry, now time.Time) {
	m := make(map[string]remote.Entry, len(ents))
	for _, e := range ents {
		m[e.Name] = e
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.lists == nil {
		p.lists = map[string]dirListing{}
	}
	for d, l := range p.lists {
		if now.Sub(l.at) > listingTTL {
			delete(p.lists, d)
		}
	}
	for len(p.lists) >= maxListings { // a new directory pushes out the oldest one
		oldest := ""
		for d, l := range p.lists {
			if d != dir && (oldest == "" || l.at.Before(p.lists[oldest].at)) {
				oldest = d
			}
		}
		if oldest == "" {
			break
		}
		delete(p.lists, oldest)
	}
	p.lists[dir] = dirListing{at: now, entries: m}
}

func (p *remotePeeks) listing(dir string, now time.Time) (map[string]remote.Entry, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	l, ok := p.lists[dir]
	if !ok || now.Sub(l.at) > listingTTL {
		return nil, false
	}
	return l.entries, true
}

func (p *remotePeeks) slot() chan struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sem == nil {
		p.sem = make(chan struct{}, remotePeekWorkers)
	}
	return p.sem
}

func peekKey(p string, e remote.Entry) string {
	return p + "\x00" + e.ModTime.UTC().Format(time.RFC3339) + "\x00" + strconv.FormatInt(e.Size, 10)
}

func (p *remotePeeks) get(key string) (peek.Summary, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s, ok := p.sums[key]
	return s, ok
}

func (p *remotePeeks) put(key string, s peek.Summary) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sums == nil || len(p.sums) >= remotePeekCacheMax {
		p.sums = map[string]peek.Summary{}
	}
	p.sums[key] = s
}

// peekConnection serves POST /engine/connections/{id}/peek {paths}: a summary of each file, in order, as POST /engine/peek answers, read
// through the connection by peek.Capped (the first and last 64 KiB; a larger file's summary has partial set).
//
// The size and time of each file come from one listing of its directory per request (kept for listingTTL, and filled by GET .../ls), not
// a stat per file. A file that cannot be peeked at (gone since the listing, a directory, not readable) has its error in its own summary; a
// failure of the connection (a cancelled prompt, a host that cannot be reached, a refused login or host key) fails the request, so a
// screen of rows is one error and one prompt, not one per row. The request's context stops the reads.
func (s *Server) peekConnection(w http.ResponseWriter, r *http.Request) {
	c := s.connection(w, r)
	if c == nil {
		return
	}
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, err)
		return
	}
	if len(body.Paths) == 0 || len(body.Paths) > maxRemotePeeks {
		writeError(w, errorf(CodeBadRequest, "paths: want 1 to %d paths", maxRemotePeeks))
		return
	}
	for _, p := range body.Paths {
		if !strings.HasPrefix(p, "/") || strings.ContainsAny(p, "\x00\r\n") {
			writeError(w, errorf(CodeBadRequest, "paths: want absolute remote paths, got %q", p))
			return
		}
	}
	cl, err := s.sshOf(c) // an error for a db connection: ssh connections only
	if err != nil {
		writeError(w, err)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	entries := map[string]map[string]remote.Entry{} // by directory
	for _, p := range body.Paths {
		dir := path.Dir(p)
		if _, ok := entries[dir]; ok {
			continue
		}
		ents, ok := c.peeks.listing(dir, time.Now())
		if !ok {
			list, err := cl.Ls(ctx, dir)
			if err != nil {
				writeError(w, remoteError(err))
				return
			}
			c.peeks.noteListing(dir, list, time.Now())
			ents, _ = c.peeks.listing(dir, time.Now())
		}
		entries[dir] = ents
	}
	out := struct {
		Files []peek.Summary `json:"files"`
	}{Files: make([]peek.Summary, len(body.Paths))}
	var (
		wg    sync.WaitGroup
		once  sync.Once
		fatal error
	)
	sem := c.peeks.slot()
	for i, p := range body.Paths {
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}
			sum, err := peekRemote(ctx, cl, &c.peeks, p, entries[path.Dir(p)])
			if err != nil && peekFatal(ctx, err) {
				once.Do(func() { fatal = err; cancel() })
				return
			}
			out.Files[i] = sum
		}()
	}
	wg.Wait()
	if fatal != nil {
		writeError(w, remoteError(fatal))
		return
	}
	if r.Context().Err() != nil {
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// peekRemote summarises one file of a connection: from the cache when its path, size and time are the ones kept, else by reading its ends.
// The error returned is the connection's; one that belongs to the file is in the summary.
func peekRemote(ctx context.Context, cl remote.SSH, cache *remotePeeks, p string, dir map[string]remote.Entry) (peek.Summary, error) {
	sum := peek.Summary{Path: p, Sessions: []peek.Session{}}
	e, ok := dir[path.Base(p)]
	switch {
	case !ok:
		sum.Error = "no such file in the directory listing"
		return sum, nil
	case e.Dir:
		sum.Error = "is a directory"
		return sum, nil
	case e.Link:
		sum.Error = "a symbolic link (not followed)"
		return sum, nil
	}
	sum.Size, sum.Modified = e.Size, e.ModTime
	// a compressed file (.gz, .zip) is not unpacked on the host: an x.trc.gz is read from its first bytes (peek.CappedGzip), any other is
	// answered from the listing alone with `compressed` set, so that the row says what it is and that it was not read
	var gz bool
	if remote.IsCompressedName(path.Base(p)) {
		sum.Compressed = true
		if gz = strings.HasSuffix(strings.ToLower(path.Base(p)), ".trc.gz"); !gz {
			return sum, nil
		}
	}
	key := peekKey(p, e)
	if hit, ok := cache.get(key); ok {
		return hit, nil
	}
	read := peek.Capped
	if gz {
		read = peek.CappedGzip
	}
	err := read(ctx, &rangeReader{ctx: ctx, cl: cl, path: p}, e.Size, peek.DefaultCaps, &sum)
	if err != nil {
		if peekFatal(ctx, err) {
			return sum, err
		}
		sum.Error = err.Error()
		return sum, nil
	}
	cache.put(key, sum)
	return sum, nil
}

// peekFatal reports whether err is the connection's and not the file's: the request was cancelled, a prompt was, the host cannot be reached,
// the host key or the login was refused (the system ssh's own failure, exit status 255, or the library's handshake). Anything else a read
// of one file can fail with (no such file, permission denied, a short read of a file that shrank) is that file's.
func peekFatal(ctx context.Context, err error) bool {
	if ctx.Err() != nil {
		return true
	}
	if errors.Is(err, ErrPromptCancelled) || errors.Is(err, context.Canceled) || errors.Is(err, remote.ErrNoTerminal) ||
		errors.Is(err, sshlib.ErrHostKeyRejected) || errors.Is(err, sshcli.ErrAskpassIgnored) || remote.Unreachable(err) {
		return true
	}
	var se remote.StderrError
	if errors.As(err, &se) && se.ExitStatus() == 255 {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "ssh: handshake failed") || strings.Contains(msg, "unable to authenticate") || strings.Contains(msg, "host key of")
}

// rangeReader is an io.ReaderAt over a remote file: each ReadAt is one ranged Fetch of exactly the bytes asked for (peek.Capped asks for
// the head and the tail and nothing else).
type rangeReader struct {
	ctx  context.Context
	cl   remote.SSH
	path string
}

func (r *rangeReader) ReadAt(b []byte, off int64) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	w := &sliceWriter{b: b}
	err := r.cl.Fetch(r.ctx, r.path, w, remote.FetchOptions{From: off, Length: int64(len(b))})
	switch {
	case err != nil:
		return w.n, err
	case w.n < len(b):
		return w.n, io.EOF // the file is shorter than its listing said
	}
	return w.n, nil
}

// sliceWriter writes into b and says so when it is full.
type sliceWriter struct {
	b []byte
	n int
}

func (w *sliceWriter) Write(p []byte) (int, error) {
	k := copy(w.b[w.n:], p)
	w.n += k
	if k < len(p) {
		return k, errors.New("the host sent more than was asked for")
	}
	return k, nil
}

var _ io.ReaderAt = (*rangeReader)(nil)
