package remote

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// The completeness marker of a local copy (docs/REMOTE.md § Remote inputs,
// "When the host is away"). A copy that was cancelled or broken halfway looks
// like a complete one (a resume compares sizes only), so an open that has no
// host to ask reads a copy only when the copy itself says it was complete: a
// small JSON file next to it, <copy>.mtkprof-complete (0600), written after the
// data was synced, by write-then-rename. It is removed before the copy is
// written to again (a crash in the middle of a resume never leaves a marker
// over a partial file), and it counts only while the copy's size is still the
// size it records.

// MarkSuffix is the name the marker of a copy adds to the copy's file name.
// It does not end in .trc, so no reader of a trace directory takes it for a
// trace, and a remote file whose name ends in it is not copied (LocalBase).
const MarkSuffix = ".mtkprof-complete"

// markVersion is the version of the marker's content.
const markVersion = 1

// CopyMark says that a local copy of a remote file was complete.
type CopyMark struct {
	Version int `json:"version"`
	// Size is the size of the copy when it was complete: what the host listed,
	// or more when the file grew while it was copied (the copy reads to the end
	// of the file). The marker is valid only while the copy has this size.
	Size int64 `json:"size"`
	// RemoteSize and RemoteModified are what the host listed for the file when
	// the copy was started (its time at the precision the transport lists).
	RemoteSize     int64     `json:"remoteSize"`
	RemoteModified time.Time `json:"remoteModified"`
	// CopiedAt is when the copy reached the end.
	CopiedAt time.Time `json:"copiedAt"`
}

// MarkPath is the file that holds the marker of the copy local.
func MarkPath(local string) string { return local + MarkSuffix }

// ReadMark returns the marker of the copy local when it is valid: the marker
// is there, readable, and the copy's size is the size it records.
func ReadMark(local string) (CopyMark, bool) {
	b, err := os.ReadFile(MarkPath(local))
	if err != nil {
		return CopyMark{}, false
	}
	var m CopyMark
	if json.Unmarshal(b, &m) != nil || m.Version != markVersion || m.Size < 0 || m.CopiedAt.IsZero() {
		return CopyMark{}, false
	}
	if fi, err := os.Stat(local); err != nil || !fi.Mode().IsRegular() || fi.Size() != m.Size {
		return CopyMark{}, false
	}
	return m, true
}

// ClearMark removes the marker of the copy local (none is fine). A copy is
// written to only after this succeeded.
func ClearMark(local string) error {
	if err := os.Remove(MarkPath(local)); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove %s: %w", MarkPath(local), err)
	}
	return nil
}

// WriteMark records that the copy local, which has just been synced to disk,
// is complete: m.Size is set to the copy's size now. Written atomically (a
// temporary file in the same directory, synced, renamed over the marker).
func WriteMark(local string, m CopyMark) error {
	fi, err := os.Stat(local)
	if err != nil {
		return err
	}
	m.Version, m.Size = markVersion, fi.Size()
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	dst := MarkPath(local)
	f, err := os.CreateTemp(filepath.Dir(dst), ".mtkprof-mark-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	_, err = f.Write(append(b, '\n'))
	if err == nil {
		err = f.Chmod(0o600)
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, dst)
	}
	if err != nil {
		os.Remove(tmp)
	}
	return err
}
