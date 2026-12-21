package engine

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/peek"
	"github.com/davidbudac/modern-tkprof/internal/unpack"
)

// The folder picker (DESIGN § Opening a folder): list the trace files of
// folders, then peek at each one without opening it. The routes are
// appended to the route table at init, as the connections' are.
func init() {
	for _, r := range []struct {
		pattern string
		handler func(*Server, http.ResponseWriter, *http.Request)
	}{
		{"POST /engine/files", (*Server).listFiles},
		{"POST /engine/peek", (*Server).peekFiles},
	} {
		routes = append(routes, struct {
			pattern string
			handler func(*Server, http.ResponseWriter, *http.Request)
		}{r.pattern, r.handler})
	}
}

// maxListed bounds the files of one POST /engine/files.
const maxListed = 100_000

// ListedFile is a file of POST /engine/files.
type ListedFile struct {
	Path     string    `json:"path"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
	// the requested folder it is in; empty for a file requested by itself
	Dir string `json:"dir,omitempty"`
}

// FileList is the answer of POST /engine/files.
type FileList struct {
	Files []ListedFile `json:"files"`
	// the requested paths that are folders (also those without trace files)
	Dirs []string `json:"dirs"`
}

// listFiles serves POST /engine/files: the requested files (an archive too) and
// the *.trc and *.trc.gz files directly inside the requested folders (by name), as an open of
// those paths would read them, with size and time.
func (s *Server) listFiles(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, err)
		return
	}
	if len(body.Paths) == 0 || len(body.Paths) > maxPaths {
		writeError(w, errorf(CodeBadRequest, "paths: want 1 to %d paths", maxPaths))
		return
	}
	out := FileList{Files: []ListedFile{}, Dirs: []string{}}
	seen := map[string]bool{}
	add := func(path string, fi os.FileInfo, dir string) {
		if !seen[path] && len(out.Files) < maxListed {
			seen[path] = true
			out.Files = append(out.Files, ListedFile{Path: path, Size: fi.Size(), Modified: fi.ModTime(), Dir: dir})
		}
	}
	for _, p := range body.Paths {
		abs, err := filepath.Abs(p)
		var fi os.FileInfo
		if err == nil {
			fi, err = unpack.Stat(abs)
		}
		if err != nil {
			writeError(w, errorf(CodeBadRequest, "paths: %v", err))
			return
		}
		if !fi.IsDir() {
			add(abs, fi, "")
			continue
		}
		ents, err := os.ReadDir(abs)
		if err != nil {
			writeError(w, errorf(CodeBadRequest, "paths: %v", err))
			return
		}
		out.Dirs = append(out.Dirs, abs)
		var names []string
		for _, e := range ents {
			if !e.IsDir() {
				names = append(names, e.Name())
			}
		}
		names, _ = unpack.TraceNames(names)
		for _, n := range names {
			path := filepath.Join(abs, n)
			if fi, err := os.Stat(path); err == nil && !fi.IsDir() {
				add(path, fi, abs)
			}
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// peekFiles serves POST /engine/peek: a summary of each file (peek.File),
// read in one pass without opening a session. A file that cannot be read
// has its error in the summary. Summaries are kept per path, size and time.
func (s *Server) peekFiles(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, err)
		return
	}
	if len(body.Paths) == 0 || len(body.Paths) > maxPaths {
		writeError(w, errorf(CodeBadRequest, "paths: want 1 to %d paths", maxPaths))
		return
	}
	out := struct {
		Files []peek.Summary `json:"files"`
	}{Files: make([]peek.Summary, 0, len(body.Paths))}
	for _, p := range body.Paths {
		if err := r.Context().Err(); err != nil {
			return
		}
		abs, err := filepath.Abs(p)
		if err != nil {
			out.Files = append(out.Files, peek.Summary{Path: p, Sessions: []peek.Session{}, Error: err.Error()})
			continue
		}
		out.Files = append(out.Files, s.peeks.get(r.Context(), s.unpackDir(), abs))
	}
	writeJSON(w, http.StatusOK, out)
}

// peekCache keeps the summaries of the files peeked at, by path, size and
// modification time (a file that changed is read again).
type peekCache struct {
	mu sync.Mutex
	m  map[string]peek.Summary
}

const peekCacheMax = 5000

func (c *peekCache) get(ctx context.Context, unpackDir, path string) peek.Summary {
	fi, err := unpack.Stat(path)
	if err != nil {
		return peek.Summary{Path: path, Sessions: []peek.Session{}, Error: err.Error()}
	}
	key := path + "\x00" + fi.ModTime().UTC().Format(time.RFC3339Nano) + "\x00" + strconv.FormatInt(fi.Size(), 10)
	c.mu.Lock()
	sum, ok := c.m[key]
	c.mu.Unlock()
	if ok {
		return sum
	}
	sum, err = peekPath(ctx, unpackDir, path, fi)
	if err != nil {
		sum.Error = err.Error()
		return sum
	}
	c.mu.Lock()
	if c.m == nil || len(c.m) >= peekCacheMax {
		c.m = map[string]peek.Summary{}
	}
	c.m[key] = sum
	c.mu.Unlock()
	return sum
}

// peekPath is peek.File of a file, or of what an archive holds: it is unpacked
// for the pass, and the summary has the archive's path, size and time. fi is
// the file's.
func peekPath(ctx context.Context, unpackDir, path string, fi os.FileInfo) (peek.Summary, error) {
	out := peek.Summary{Path: path, Size: fi.Size(), Modified: fi.ModTime(), Sessions: []peek.Session{}}
	if fi.IsDir() {
		return peek.File(ctx, path)
	}
	set, err := unpack.Inputs(ctx, unpackDir, []string{path}, nil)
	if err != nil {
		return out, err
	}
	defer set.Close()
	for i, f := range set.Files {
		sum, err := peek.File(ctx, f)
		if i == 0 {
			sum.Path, sum.Size, sum.Modified = out.Path, out.Size, out.Modified
			out = sum
		} else {
			mergePeek(&out, sum)
		}
		if err != nil {
			return out, err
		}
	}
	return out, nil
}

// mergePeek adds the summary of another file of one archive: the traced time
// of both, all sessions. An archive with a 10046 trace is a 10046 set (the
// open leaves the files of dumps out of it); its prologue facts and chain
// markers are the first file's.
func mergePeek(s *peek.Summary, o peek.Summary) {
	if o.Start != nil && (s.Start == nil || o.Start.Before(*s.Start)) {
		s.Start = o.Start
	}
	if o.End != nil && (s.End == nil || o.End.After(*s.End)) {
		s.End = o.End
	}
	if s.Start != nil && s.End != nil {
		s.ElapsedUs = s.End.Sub(*s.Start).Microseconds()
	}
	s.SessionCount += o.SessionCount
	s.Sessions = append(s.Sessions, o.Sessions...)
	if len(s.Sessions) > peek.MaxSessions {
		s.Sessions = s.Sessions[:peek.MaxSessions]
	}
	s.Truncated = s.Truncated || o.Truncated
	if o.SQLTrace && !s.SQLTrace {
		s.SQLTrace, s.Kind = true, o.Kind
		s.Sections, s.OptDumps, s.OptSQLIDs = nil, 0, nil
	}
}
