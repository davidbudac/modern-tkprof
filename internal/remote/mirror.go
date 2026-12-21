package remote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// ErrNotFile is what the error of Stat is (errors.Is) for a path that exists
// but is not a file (a directory). A path that does not exist is the error
// of the listing itself.
var ErrNotFile = errors.New("not a file")

// NotFileError is the error of Stat for the path that is not a file.
type NotFileError struct{ Path string }

func (e *NotFileError) Error() string { return e.Path + ": not a file" }

// Is makes errors.Is(err, ErrNotFile) true.
func (e *NotFileError) Is(target error) bool { return target == ErrNotFile }

// Stat returns the entry of the remote file p (a *NotFileError for a
// directory).
func Stat(ctx context.Context, s SSH, p string) (Entry, error) {
	ents, err := s.Ls(ctx, p)
	if err != nil {
		return Entry{}, err
	}
	if len(ents) != 1 || ents[0].Dir || path.Base(ents[0].Path) != path.Base(p) {
		return Entry{}, &NotFileError{p}
	}
	return ents[0], nil
}

// FetchFile copies the remote file p (remoteSize bytes when listed) into
// local, resuming at the local file's size; a local file longer than the
// remote one (replaced or rotated on the host) is fetched again from the
// start. progress gets the local size. It returns the local size at the end
// (also on error: the partial file stays for the next resume). It leaves no
// completeness marker (CopySet does, CopyMark).
func FetchFile(ctx context.Context, s SSH, p, local string, remoteSize int64, noGzip bool, progress func(int64)) (int64, error) {
	end, _, err := copyFile(ctx, s, p, local, Entry{Path: p, Size: remoteSize}, noGzip, false, progress)
	return end, err
}

// copyFile is FetchFile for the listed entry e. With marks it also keeps the
// completeness marker of the copy (CopyMark): removed before anything is
// written, written once the copy has reached the size the host listed (the
// data is synced first), and written for a copy that already has that size
// but no valid marker (one made before markers existed, or whose marker was
// lost: the copy is complete by the same test a resume uses). A copy that is
// already complete with a valid marker is not asked of the host again. The
// mark returned is the one the copy has at the end (ok false: none).
func copyFile(ctx context.Context, s SSH, p, local string, e Entry, noGzip, marks bool, progress func(int64)) (end int64, mark CopyMark, err error) {
	f, err := os.OpenFile(local, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return 0, mark, err
	}
	defer func() {
		if f != nil {
			f.Close()
		}
	}()
	from, err := f.Seek(0, io.SeekEnd)
	if err != nil {
		return 0, mark, err
	}
	if marks && from != e.Size {
		// the copy is about to be written to: whatever it was, it is not known to be complete now
		if err := ClearMark(local); err != nil {
			return from, mark, err
		}
	}
	if from > e.Size {
		if err = f.Truncate(0); err == nil {
			from, err = f.Seek(0, io.SeekStart)
		}
		if err != nil {
			return 0, mark, err
		}
	}
	if progress != nil {
		progress(from)
	}
	if !marks || from < e.Size {
		err = s.Fetch(ctx, p, f, FetchOptions{From: from, NoGzip: noGzip, Progress: progress})
	}
	end, _ = f.Seek(0, io.SeekCurrent)
	if err != nil || !marks || end < e.Size {
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		f = nil
		return end, mark, err
	}
	// the copy has the size the host listed (or more: the file grew while it was copied)
	if m, ok := ReadMark(local); ok && from == end {
		f.Close()
		f = nil
		return end, m, nil
	}
	copied := time.Now()
	if from == end { // nothing was written: the copy is as old as its file
		if fi, serr := f.Stat(); serr == nil {
			copied = fi.ModTime()
		}
	}
	err = f.Sync()
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	f = nil
	if err != nil {
		return end, mark, err
	}
	m := CopyMark{RemoteSize: e.Size, RemoteModified: e.ModTime, CopiedAt: copied}
	if werr := WriteMark(local, m); werr == nil { // the copy is complete either way; without the marker it is just not read offline
		m.Version, m.Size = markVersion, end
		mark = m
	}
	return end, mark, nil
}

// CopyOptions are the options of CopySet.
type CopyOptions struct {
	NoGzip bool
	// Marks keeps the completeness marker of every copy (CopyMark).
	Marks bool
	// Offline lets CopySet read the copies as they are when the host cannot be
	// reached at all (Unreachable) and every copy has a valid marker. It needs
	// Marks.
	Offline bool
	// Progress gets the bytes done and the total over all files; see FetchSet.
	Progress func(done, total int64, force bool)
}

// CopyResult is what CopySet did.
type CopyResult struct {
	// Offline: the host could not be reached (Cause says why) and the files
	// are the complete copies made earlier; nothing was fetched.
	Offline bool
	Cause   error
	// Marks are the markers of the copies read offline, in the order of the
	// paths.
	Marks []CopyMark
}

// NoCopyError is the error of a CopySet that found the host unreachable and
// could not read the copies as they are: Missing are the remote paths that
// have no complete copy on this computer. Its cause is the connection error
// (Unreachable of it is true).
type NoCopyError struct {
	Cause   error
	Missing []string
}

func (e *NoCopyError) Error() string {
	return fmt.Sprintf("%v (the host cannot be reached, and there is no complete copy here of %s)", e.Cause, strings.Join(e.Missing, ", "))
}

func (e *NoCopyError) Unwrap() error { return e.Cause }

// CopySet copies the remote files paths to locals (the same index), as
// FetchFile does one: every file is listed first (an error names the remote
// path), the local directories are made (0700), and progress gets the bytes
// done and the total over all files (a local copy that is not longer than
// its remote file counts as done up to its size) at the start, after every
// write and, with force set, after every file. A file that stopped halfway
// stays for the next resume. With Marks every copy that is complete has its
// marker (CopyMark). With Offline, when the first listing finds the host
// unreachable (and ctx is alive) the files are not fetched: if every local
// copy has a valid marker the result is Offline and the copies are to be
// read as they are, else the error is a *NoCopyError naming the files that
// have none.
func CopySet(ctx context.Context, s SSH, paths, locals []string, o CopyOptions) (CopyResult, error) {
	var res CopyResult
	ents := make([]Entry, len(paths))
	var total, done int64
	for i, p := range paths {
		e, err := StatInput(ctx, s, p)
		if err != nil {
			if o.Offline && o.Marks && ctx.Err() == nil && Unreachable(err) {
				return offlineSet(paths, locals, err)
			}
			return res, WithPath(p, err)
		}
		ents[i] = e
		total += e.Size
		if fi, err := os.Stat(locals[i]); err == nil && fi.Size() <= e.Size {
			done += fi.Size()
		}
		if err := os.MkdirAll(filepath.Dir(locals[i]), 0o700); err != nil {
			return res, err
		}
	}
	report := func(n int64, force bool) {
		if o.Progress != nil {
			o.Progress(n, total, force)
		}
	}
	report(done, true)
	for i, p := range paths {
		base := done
		if fi, err := os.Stat(locals[i]); err == nil && fi.Size() <= ents[i].Size {
			base -= fi.Size()
		}
		end, _, err := copyFile(ctx, s, p, locals[i], ents[i], o.NoGzip, o.Marks, func(pos int64) { report(base+pos, false) })
		done = base + end
		report(done, true)
		if err != nil {
			return res, WithPath(p, err)
		}
	}
	return res, nil
}

// offlineSet is the result of a CopySet whose host cannot be reached.
func offlineSet(paths, locals []string, cause error) (CopyResult, error) {
	res := CopyResult{Offline: true, Cause: cause}
	var missing []string
	for i := range paths {
		m, ok := ReadMark(locals[i])
		if !ok {
			missing = append(missing, paths[i])
		}
		res.Marks = append(res.Marks, m)
	}
	if len(missing) > 0 {
		return CopyResult{}, &NoCopyError{Cause: cause, Missing: missing}
	}
	return res, nil
}

// FetchSet is CopySet without markers and without the offline reading.
func FetchSet(ctx context.Context, s SSH, paths, locals []string, noGzip bool, progress func(done, total int64, force bool)) error {
	_, err := CopySet(ctx, s, paths, locals, CopyOptions{NoGzip: noGzip, Progress: progress})
	return err
}

// WithPath makes sure the error of an operation on the remote path p names
// it.
func WithPath(p string, err error) error {
	if err == nil || strings.Contains(err.Error(), p) {
		return err
	}
	return fmt.Errorf("%s: %w", p, err)
}

// FollowRetries is how many failed streams in a row end FollowTo.
const FollowRetries = 5

// FollowTo writes the remote file p from byte from on to w and keeps
// appending what the host writes until ctx ends (then it returns
// ctx.Err()). A dropped stream is reopened at the current offset (logf
// says so), after 1 s, 2 s, ...; FollowRetries failures in a row end it
// with the last error. progress gets the offset after every write.
func FollowTo(ctx context.Context, s SSH, p string, w io.Writer, from int64, progress func(int64), logf func(format string, a ...any)) error {
	buf := make([]byte, 256<<10)
	off, fails := from, 0
	for ctx.Err() == nil {
		rc, err := s.Follow(ctx, p, off)
		if err == nil {
			for {
				n, rerr := rc.Read(buf)
				if n > 0 {
					if _, werr := w.Write(buf[:n]); werr != nil {
						rc.Close()
						return werr
					}
					off += int64(n)
					fails = 0
					if progress != nil {
						progress(off)
					}
				}
				if rerr != nil {
					if rerr != io.EOF {
						err = rerr
					}
					break
				}
			}
			rc.Close()
		}
		if ctx.Err() != nil {
			break
		}
		if err == nil {
			err = errors.New("the stream ended")
		}
		if fails++; fails >= FollowRetries {
			return err
		}
		if logf != nil {
			logf("follow %s: %v; reconnecting", p, err)
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Duration(fails) * time.Second):
		}
	}
	return ctx.Err()
}
