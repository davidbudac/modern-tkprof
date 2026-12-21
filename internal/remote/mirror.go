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
// (also on error: the partial file stays for the next resume).
func FetchFile(ctx context.Context, s SSH, p, local string, remoteSize int64, noGzip bool, progress func(int64)) (int64, error) {
	f, err := os.OpenFile(local, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return 0, err
	}
	from, err := f.Seek(0, io.SeekEnd)
	if err == nil && from > remoteSize {
		if err = f.Truncate(0); err == nil {
			from, err = f.Seek(0, io.SeekStart)
		}
	}
	if err != nil {
		f.Close()
		return 0, err
	}
	if progress != nil {
		progress(from)
	}
	err = s.Fetch(ctx, p, f, FetchOptions{From: from, NoGzip: noGzip, Progress: progress})
	end, _ := f.Seek(0, io.SeekCurrent)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return end, err
}

// FetchSet copies the remote files paths to locals (the same index), as
// FetchFile does one: every file is listed first (an error names the remote
// path), the local directories are made (0700), and progress gets the bytes
// done and the total over all files (a local copy that is not longer than
// its remote file counts as done up to its size) at the start, after every
// write and, with force set, after every file. A file that stopped halfway
// stays for the next resume.
func FetchSet(ctx context.Context, s SSH, paths, locals []string, noGzip bool, progress func(done, total int64, force bool)) error {
	sizes := make([]int64, len(paths))
	var total, done int64
	for i, p := range paths {
		e, err := Stat(ctx, s, p)
		if err != nil {
			return WithPath(p, err)
		}
		sizes[i] = e.Size
		total += e.Size
		if fi, err := os.Stat(locals[i]); err == nil && fi.Size() <= e.Size {
			done += fi.Size()
		}
		if err := os.MkdirAll(filepath.Dir(locals[i]), 0o700); err != nil {
			return err
		}
	}
	report := func(n int64, force bool) {
		if progress != nil {
			progress(n, total, force)
		}
	}
	report(done, true)
	for i, p := range paths {
		base := done
		if fi, err := os.Stat(locals[i]); err == nil && fi.Size() <= sizes[i] {
			base -= fi.Size()
		}
		end, err := FetchFile(ctx, s, p, locals[i], sizes[i], noGzip, func(pos int64) { report(base+pos, false) })
		done = base + end
		report(done, true)
		if err != nil {
			return WithPath(p, err)
		}
	}
	return nil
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
