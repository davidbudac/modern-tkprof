package engine

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/model"
	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/inputs"
)

// Remote sources of a session (docs/REMOTE.md § Remote inputs): POST
// /engine/sessions with remote {connection} opens absolute paths on an ssh
// connection like local files. The engine copies them into
// <cache>/remote/<connection>/<hash>/<basename> inside the open job (phase
// fetch, bytes over all files), then runs the phases of any open. The folder
// of a copy is the hash of the remote directory, so two files of one name
// from two directories never share a copy (a copy is resumed by size). The
// plain fetch route keeps <cache>/remote/<connection>/<basename>.

// remoteOpen is what the open job of a remote session fetches.
type remoteOpen struct {
	conn   *connection
	def    ConnectionDef // the connection as it was when the open started (it names the origin the documents show)
	ssh    remote.SSH
	paths  []string // absolute paths on the host, in request order
	locals []string // their copies, absolute, in the same order
}

// prepareRemote checks the remote source of an open request and returns
// what the job fetches. Every refusal is a 400.
func (s *Server) prepareRemote(r *http.Request, connID string, paths []string, o SessionOptions, view string) (*remoteOpen, error) {
	s.noteAddr(r)
	if o.Follow {
		return nil, errorf(CodeBadRequest, "follow: a remote source is copied once, not followed; to follow a growing remote file use POST /engine/connections/{id}/follow")
	}
	if connID == "" {
		return nil, errorf(CodeBadRequest, "remote: want {connection}")
	}
	s.conns.mu.Lock()
	c := s.conns.m[connID]
	s.conns.mu.Unlock()
	switch {
	case c == nil:
		return nil, errorf(CodeBadRequest, "remote: no connection %q", connID)
	case c.def.Kind != ConnSSH:
		return nil, errorf(CodeBadRequest, "remote: connection %s is a %s connection; remote files need an ssh connection", connID, c.def.Kind)
	case len(paths) > maxFetchPaths:
		return nil, errorf(CodeBadRequest, "paths: want 1 to %d remote files", maxFetchPaths)
	case (view == model.ViewDiag || view == model.View10053) && len(paths) != 1:
		return nil, errorf(CodeBadRequest, "view %s opens one file, not a set of %d", view, len(paths))
	}
	rem := &remoteOpen{conn: c, def: c.def, paths: slices.Clone(paths)}
	seen := map[string]bool{}
	for _, p := range paths {
		switch {
		case !path.IsAbs(p) || strings.ContainsAny(p, "\x00\r\n"):
			return nil, errorf(CodeBadRequest, "paths: %q is not an absolute path on the host", p)
		case seen[path.Clean(p)]:
			return nil, errorf(CodeBadRequest, "paths: %s twice", p)
		}
		seen[path.Clean(p)] = true
		local, err := remote.CopyPath(s.remoteDir(c.def.ID), p)
		if err == nil {
			local, err = filepath.Abs(local)
		}
		if err != nil {
			return nil, errorf(CodeBadRequest, "paths: %v", err)
		}
		rem.locals = append(rem.locals, local)
	}
	cl, err := s.sshOf(c)
	if err != nil {
		return nil, err
	}
	rem.ssh = cl
	return rem, nil
}

// fetchRemote is the fetch phase of the open job of a remote session: it
// copies the files (resuming a partial or growing copy, see remote.CopySet),
// then the parts of a chain they continue in, then learns the inputs and the
// identities of the local files the rest of the open works on. A cancelled
// job leaves the partial copy for the next open. When the host cannot be
// reached at all and every file has a complete copy (remote.CopyMark), the
// copies are opened as they are: the session says so (SessionRemote.Offline)
// and carries a note; the chain parts copied earlier are found next to the
// copies by the local reader. Any other failure fails the open as before.
func (s *Server) fetchRemote(job *Job, ss *Session) error {
	ctx, rem := job.Context(), ss.rem
	if ctx.Err() != nil {
		return errCancelled
	}
	// Another open of the same file waits here for the first one's copy, then finds it complete (the sizes
	// are listed again: the first open may have been cancelled halfway).
	unlock, err := s.copies.lock(ctx, rem.locals)
	if err != nil {
		return errCancelled
	}
	var last time.Time
	res, err := remote.CopySet(ctx, rem.ssh, rem.paths, rem.locals, remote.CopyOptions{Marks: true, Offline: true, Progress: func(done, total int64, force bool) {
		job.mu.Lock()
		job.info.Total = total
		job.mu.Unlock()
		job.progress(done, force, &last)
	}})
	unlock()
	if err != nil {
		if ctx.Err() != nil {
			return errCancelled
		}
		var am *remote.ArchiveMemberError
		if errors.As(err, &am) {
			return s.archiveMemberRefusal(rem.def, am)
		}
		return err
	}
	named := make([]inputs.File, len(rem.paths))
	for i := range named {
		named[i] = inputs.File{Remote: rem.paths[i], Local: rem.locals[i]}
	}
	// The parts of a chain are read with their first file, and a copy of one file has none next to it.
	var parts []inputs.File
	var chainNotes []string
	if res.Offline {
		parts, chainNotes = s.openOffline(job, ss, rem, res, named)
	} else {
		var err error
		parts, chainNotes, err = inputs.FetchChain(ctx, rem.ssh, named, inputs.ChainOptions{
			Lock: func(ctx context.Context, local string) (func(), error) { return s.copies.lock(ctx, []string{local}) },
			Logf: func(format string, a ...any) { s.logf("info", "session %s: "+format, append([]any{ss.id}, a...)...) },
		})
		if ctx.Err() != nil {
			return errCancelled
		}
		if err != nil {
			return err
		}
	}
	job.mu.Lock()
	job.info.LocalPaths = slices.Clone(rem.locals)
	for _, p := range parts {
		job.info.LocalPaths = append(job.info.LocalPaths, p.Local)
	}
	job.mu.Unlock()
	// What the documents show for each copy: where it came from (user@host[:port]:/path). Kept on the session,
	// not looked up when a document is built: a bundle can rebuild the document after the connection is gone.
	display := make(map[string]string, len(rem.paths)+len(parts))
	for i, p := range rem.paths {
		display[rem.locals[i]] = originName(rem.def, p)
	}
	for _, p := range parts {
		display[p.Local] = originName(rem.def, p.Remote)
	}

	in, err := model.ExpandInputs(rem.locals)
	if err != nil {
		return err
	}
	if view := ss.reqView; (view == model.ViewDiag || view == model.View10053) && len(in) != 1 {
		return fmt.Errorf("view %s opens one file, not a set of %d", view, len(in))
	}
	in, notes := model.OptInputs(in)
	ids, err := IdentityOfFiles(in)
	if err != nil {
		return err
	}
	cacheID, err := CacheIdentity(in, ss.cacheOptions(nil))
	if err != nil {
		return err
	}
	ss.mu.Lock()
	ss.inputs, ss.identity, ss.cacheID, ss.files = in, TraceIdentity(ids), cacheID, fileInfos(in)
	ss.notes = append(notes, chainNotes...)
	ss.display = display
	ss.mu.Unlock()
	ss.rem = nil
	job.SetPhase("open", "", 0, 0) // cache lookup, as for a local open
	return nil
}

// archiveMemberRefusal is the failure of an open whose path goes through an
// archive file on the host (/dir/x.zip/a.trc, the local form of one file of a
// zip): the archive is fetched whole (the picker's Open on it, the Connections
// page's Fetch, POST /engine/connections/{id}/fetch), and the file is opened
// in the copy, which lies at <cache>/remote/<connection>/x.zip/a.trc.
func (s *Server) archiveMemberRefusal(def ConnectionDef, am *remote.ArchiveMemberError) error {
	copied := filepath.Join(s.remoteDir(def.ID), path.Base(am.Archive), filepath.FromSlash(am.Member))
	return fmt.Errorf("%s is inside the archive %s, and an archive is not opened from a host: fetch the archive (select it in the picker and Open, or Fetch on the Connections page) and open the file in the copy, %s",
		am.Path, am.Archive, copied)
}

// openOffline is the part of fetchRemote for a host that could not be reached
// while every file has a complete copy: it says so (the job's phase and
// message, the session's remote origin, a note, the log) and finds the chain
// parts the earlier opens copied next to the files, without asking the host.
func (s *Server) openOffline(job *Job, ss *Session, rem *remoteOpen, res remote.CopyResult, named []inputs.File) ([]inputs.File, []string) {
	var copied time.Time // the oldest copy: the open shows the trace as of then
	for _, m := range res.Marks {
		if copied.IsZero() || m.CopiedAt.Before(copied) {
			copied = m.CopiedAt
		}
	}
	host := originHost(rem.def)
	cause := res.Cause.Error()
	msg := fmt.Sprintf("%s is unreachable; reading the copy made %s", host, copied.Local().Format("2006-01-02 15:04"))
	job.mu.Lock()
	job.info.Phase, job.info.Unit, job.info.Done, job.info.Total, job.info.Message = "offline", "", 0, 0, msg
	job.mu.Unlock()
	job.publish()
	ss.mu.Lock()
	ss.remote = &SessionRemote{Connection: ss.remote.Connection, Paths: ss.remote.Paths, Offline: true,
		CopiedAt: copied.UTC().Format(time.RFC3339), OfflineError: cause}
	ss.mu.Unlock()
	s.logf("info", "session %s: %s (%s)", ss.id, msg, cause)
	parts, notes := inputs.LocalChain(named)
	return parts, append([]string{fmt.Sprintf("%s is unreachable (%s): this is the copy made %s, not what the host has now.", host, cause, copied.Local().Format("2006-01-02 15:04"))}, notes...)
}

// originHost is the host of a connection as the messages name it: user@host[:port].
func originHost(d ConnectionDef) string {
	t := remote.Target{Host: d.Host, Port: d.Port, User: d.User}.String()
	return strings.TrimPrefix(t, "@")
}

// originName is how a remote file is named where a document shows it: the scp form the command line takes
// (user@host[:port]:/path; without a user in the definition, host[:port]:/path, the user being the ssh
// configuration's).
func originName(d ConnectionDef, p string) string {
	s := remote.FileSpec{Target: remote.Target{Host: d.Host, Port: d.Port, User: d.User}, Path: p}.String()
	if d.User == "" {
		s = strings.TrimPrefix(s, "@")
	}
	return s
}

// displayPaths is report.DocOptions.DisplayPaths of the session: for a session opened from an ssh
// connection, the origin of each local copy; nil for any other.
func (ss *Session) displayPaths() map[string]string {
	ss.mu.Lock()
	defer ss.mu.Unlock()
	if len(ss.display) == 0 {
		return nil
	}
	return maps.Clone(ss.display)
}

// holdsConnection reports whether the job uses connection id for as long as
// it runs: a fetch or a follow does, an open of a remote source only while
// it copies (afterwards it reads the local files).
func holdsConnection(j JobInfo, id string) bool {
	return j.State == JobRunning && j.Connection == id && (j.Kind != "open" || j.Phase == "fetch")
}

// copyLocks lets one open at a time write a local copy: the others wait for
// it (or for their job's cancel) and then find the copy complete.
type copyLocks struct {
	mu sync.Mutex
	m  map[string]*copyLock
}

type copyLock struct {
	ch   chan struct{} // holds one token while the copy is being written
	refs int           // holders and waiters
}

// lock waits for the exclusive use of files, taken one at a time in sorted
// order (two opens of the same files in another order cannot wait for each
// other). The returned function releases them all. An error is ctx's.
func (l *copyLocks) lock(ctx context.Context, files []string) (unlock func(), err error) {
	files = slices.Clone(files)
	slices.Sort(files)
	files = slices.Compact(files)
	var held []string
	unlock = func() {
		for i := len(held) - 1; i >= 0; i-- {
			l.mu.Lock()
			cl := l.m[held[i]]
			l.mu.Unlock()
			<-cl.ch
			l.deref(held[i])
		}
	}
	for _, f := range files {
		l.mu.Lock()
		if l.m == nil {
			l.m = map[string]*copyLock{}
		}
		cl := l.m[f]
		if cl == nil {
			cl = &copyLock{ch: make(chan struct{}, 1)}
			l.m[f] = cl
		}
		cl.refs++
		l.mu.Unlock()
		select {
		case cl.ch <- struct{}{}:
			held = append(held, f)
		case <-ctx.Done():
			l.deref(f)
			unlock()
			return nil, ctx.Err()
		}
	}
	return unlock, nil
}

func (l *copyLocks) deref(f string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if cl := l.m[f]; cl != nil {
		if cl.refs--; cl.refs == 0 {
			delete(l.m, f)
		}
	}
}
