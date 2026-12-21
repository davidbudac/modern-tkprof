// Package unpack turns compressed inputs into plain trace files: a gzip file
// (x.trc.gz) and the *.trc members of a zip archive are written to a private
// temporary directory, and everything after that reads plain files (the line
// index, the cuts and the search need byte offsets, docs/DESIGN.md §
// Compressed traces). Callers read Set.Files, show Set.Labels, and Close the
// set when the trace is closed.
package unpack

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/davidbudac/modern-tkprof/internal/slice"
)

// Set is the outcome of Inputs.
type Set struct {
	// Files replace the paths given: archives by the plain files unpacked from
	// them, a directory with *.trc.gz files by the files it contributes, every
	// other path as it was given.
	Files []string
	// Labels name the unpacked files for people, by the path in Files: the
	// archive's own path for a gzip file, archive/member for a zip member (a
	// path Inputs takes too).
	Labels map[string]string
	// Notes tell what was left out ("a.trc.gz left out: ...").
	Notes []string

	dir string
}

// Close removes the unpacked files. The files must be closed first (Windows).
func (s *Set) Close() error {
	if s == nil || s.dir == "" {
		return nil
	}
	return os.RemoveAll(s.dir)
}

type kind int

const (
	plain kind = iota
	gz
	zipped
)

var (
	gzipMagic = []byte{0x1f, 0x8b}
	zipMagic  = []byte("PK\x03\x04")
	zipEmpty  = []byte("PK\x05\x06")
)

// kindOf tells an archive by its first bytes, not by its name. Only regular
// files are opened: reading a pipe would take its start away.
func kindOf(p string) (kind, error) {
	fi, err := os.Stat(p)
	if err != nil || !fi.Mode().IsRegular() {
		return plain, err
	}
	f, err := os.Open(p)
	if err != nil {
		return plain, err
	}
	defer f.Close()
	head := make([]byte, 512)
	n, err := io.ReadFull(f, head)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return plain, err
	}
	head = head[:n]
	switch {
	case bytes.HasPrefix(head, gzipMagic):
		return gz, nil
	case bytes.HasPrefix(head, zipMagic), bytes.HasPrefix(head, zipEmpty):
		return zipped, nil
	}
	// a trace that only kept the name (some browsers unpack a download) is read as it is
	if ext := strings.ToLower(filepath.Ext(p)); (ext == ".gz" || ext == ".zip") && (n == 0 || bytes.IndexByte(head, 0) >= 0) {
		return plain, fmt.Errorf("%s: not a %s file, or damaged", p, ext)
	}
	return plain, nil
}

func hasSuffix(name, suffix string) bool {
	return strings.HasSuffix(strings.ToLower(name), suffix)
}

// IsTraceName reports whether a directory contributes the file name: *.trc
// and *.trc.gz.
func IsTraceName(name string) bool { return hasSuffix(name, ".trc") || hasSuffix(name, ".trc.gz") }

// TraceNames are the trace files among the names of one directory, sorted by
// the name of the trace. leftOut are the *.trc.gz whose *.trc is there too:
// the same trace, it must not count twice.
func TraceNames(names []string) (kept, leftOut []string) {
	have := map[string]bool{}
	for _, n := range names {
		if hasSuffix(n, ".trc") {
			have[n] = true
		}
	}
	for _, n := range names {
		switch {
		case !IsTraceName(n):
		case hasSuffix(n, ".gz") && have[trimGz(n)]:
			leftOut = append(leftOut, n)
		default:
			kept = append(kept, n)
		}
	}
	sort.Slice(kept, func(i, j int) bool { return trimGz(kept[i]) < trimGz(kept[j]) })
	sort.Strings(leftOut)
	return kept, leftOut
}

func trimGz(name string) string {
	if hasSuffix(name, ".gz") {
		return name[:len(name)-len(".gz")]
	}
	return name
}

func leftOutNote(name string) string {
	return fmt.Sprintf("%s left out: %s is there too", filepath.Base(name), filepath.Base(trimGz(name)))
}

// Stem is p without its trace and archive extensions, for the names of
// outputs: x.trc, x.trc.gz and x.zip give x.
func Stem(p string) string {
	p = strings.TrimRight(p, `/\`)
	if hasSuffix(p, ".zip") {
		p = p[:len(p)-len(".zip")]
	}
	return strings.TrimSuffix(trimGz(p), ".trc")
}

// Beside is where outputs named after p go: p itself, for the member of a zip
// archive a file of the member's name next to the archive.
func Beside(p string) string {
	if a, _, ok := member(p); ok {
		return filepath.Join(filepath.Dir(a), filepath.Base(p))
	}
	return p
}

// member splits the path of a zip member (/dir/x.zip/trace/a.trc) into the
// archive and the member's name with slashes; ok only when the archive exists.
func member(p string) (archive, name string, ok bool) {
	if _, err := os.Lstat(p); err == nil {
		return "", "", false
	}
	for a := filepath.Dir(p); ; {
		if fi, err := os.Stat(a); err == nil {
			if !fi.Mode().IsRegular() {
				return "", "", false
			}
			if k, err := kindOf(a); err != nil || k != zipped {
				return "", "", false
			}
			return a, filepath.ToSlash(strings.TrimLeft(p[len(a):], `/\`)), true
		}
		up := filepath.Dir(a)
		if up == a {
			return "", "", false
		}
		a = up
	}
}

// Stat is os.Stat that also knows the path of a zip member: it answers with
// the archive's info (whether the member is there shows when it is unpacked).
func Stat(p string) (os.FileInfo, error) {
	fi, err := os.Stat(p)
	if err != nil {
		if a, _, ok := member(p); ok {
			return os.Stat(a)
		}
	}
	return fi, err
}

// Needed reports whether Inputs changes paths: something to unpack, or a
// file to leave out.
func Needed(paths []string) (bool, error) {
	jobs, notes, err := plan(paths)
	for _, j := range jobs {
		if j.kind != plain {
			return true, err
		}
	}
	return len(notes) > 0, err
}

// job is one planned input.
type job struct {
	path   string
	kind   kind
	member string // zipped: only this member
}

// plan lists the inputs in order, directories that hold *.trc.gz files
// expanded.
func plan(paths []string) (jobs []job, notes []string, err error) {
	seen, given := map[string]bool{}, map[string]bool{}
	abs := func(p string) string {
		if a, err := filepath.Abs(p); err == nil {
			return a
		}
		return p
	}
	for _, p := range paths {
		given[abs(p)] = true
	}
	add := func(p string, k kind, name string) {
		if key := abs(p) + "\x00" + name; k == plain || !seen[key] {
			seen[key] = true
			jobs = append(jobs, job{p, k, name})
		}
	}
	for _, p := range paths {
		fi, err := os.Stat(p)
		if err != nil {
			if a, name, ok := member(p); ok {
				add(a, zipped, name)
			} else {
				add(p, plain, "") // the reader reports it
			}
			continue
		}
		if fi.IsDir() {
			ents, err := os.ReadDir(p)
			if err != nil {
				return nil, nil, err
			}
			var names []string
			for _, e := range ents {
				if !e.IsDir() {
					names = append(names, e.Name())
				}
			}
			kept, left := TraceNames(names)
			for _, n := range left {
				notes = append(notes, leftOutNote(n))
			}
			some := false
			for _, n := range kept {
				some = some || hasSuffix(n, ".gz")
			}
			if !some {
				add(p, plain, "")
				continue
			}
			for _, n := range kept {
				f := filepath.Join(p, n)
				k, err := kindOf(f)
				if err != nil {
					return nil, nil, err
				}
				add(f, k, "")
			}
			continue
		}
		k, err := kindOf(p)
		if err != nil {
			return nil, nil, err
		}
		if k == gz && hasSuffix(p, ".gz") && given[trimGz(abs(p))] {
			notes = append(notes, leftOutNote(p))
			continue
		}
		add(p, k, "")
	}
	return jobs, notes, nil
}

// Progress is called with the bytes unpacked so far and in all, in the
// archives' own measure (compressed bytes of a gzip file).
type Progress func(done, total int64)

const (
	dirPrefix    = "mtkprof-unpack-"
	progressStep = 16 << 20
)

// Inputs unpacks the archives among paths into a new directory under base
// ("" = the system's temporary directory; created 0700 when missing). Without
// an archive the paths come back as they are and nothing is written. On an
// error nothing is left behind.
func Inputs(ctx context.Context, base string, paths []string, prog Progress) (_ *Set, err error) {
	jobs, notes, err := plan(paths)
	if err != nil {
		return nil, err
	}
	s := &Set{Notes: notes, Labels: map[string]string{}}
	any := false
	for _, j := range jobs {
		any = any || j.kind != plain
	}
	if !any {
		for _, j := range jobs {
			s.Files = append(s.Files, j.path)
		}
		return s, nil
	}
	if base == "" {
		base = os.TempDir()
	} else if err := os.MkdirAll(base, 0o700); err != nil {
		return nil, err
	}
	Sweep(base)
	if s.dir, err = os.MkdirTemp(base, dirPrefix+strconv.Itoa(os.Getpid())+"-"); err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			s.Close()
		}
	}()
	w := &writer{ctx: ctx, prog: prog}
	// open every archive first: the total for the progress, and a bad one shows before the work
	zips := make([]*archive, len(jobs))
	defer func() {
		for _, z := range zips {
			if z != nil {
				z.Close()
			}
		}
	}()
	for i, j := range jobs {
		switch j.kind {
		case gz:
			if fi, err := os.Stat(j.path); err == nil {
				w.total += fi.Size()
			}
		case zipped:
			if zips[i], err = openZip(j.path, j.member); err != nil {
				return nil, err
			}
			for _, m := range zips[i].members {
				w.total += int64(m.f.CompressedSize64)
			}
			for _, n := range zips[i].leftOut {
				s.Notes = append(s.Notes, leftOutNote(n))
			}
		}
	}
	for i, j := range jobs {
		// a directory per archive: a chain is looked for next to a file, and the files of another archive are not
		dir := filepath.Join(s.dir, strconv.Itoa(i))
		switch j.kind {
		case plain:
			s.Files = append(s.Files, j.path)
		case gz:
			out, err := w.gzipFile(j.path, dir)
			if err != nil {
				return nil, err
			}
			s.Files = append(s.Files, out)
			s.Labels[out] = j.path
		case zipped:
			for _, m := range zips[i].members {
				out, err := w.member(j.path, m, dir)
				if err != nil {
					return nil, err
				}
				s.Files = append(s.Files, out)
				s.Labels[out] = filepath.Join(j.path, filepath.FromSlash(m.name))
			}
		}
	}
	return s, nil
}

// Sweep removes the directories under base that processes which are gone left
// behind (a crash).
func Sweep(base string) {
	ents, err := os.ReadDir(base)
	if err != nil {
		return
	}
	for _, e := range ents {
		rest, ok := strings.CutPrefix(e.Name(), dirPrefix)
		if !ok || !e.IsDir() {
			continue
		}
		id, _, _ := strings.Cut(rest, "-")
		pid, err := strconv.Atoi(id)
		if err != nil || pid == os.Getpid() || slice.ProcessAlive(pid) {
			continue
		}
		os.RemoveAll(filepath.Join(base, e.Name()))
	}
}

// ---- zip -------------------------------------------------------------------

type archive struct {
	*zip.ReadCloser
	members []zipMember
	leftOut []string
}

type zipMember struct {
	f    *zip.File
	name string // with slashes
}

// openZip opens an archive and picks its trace files (in every folder of it),
// or the one member named only.
func openZip(p, only string) (*archive, error) {
	r, err := zip.OpenReader(p)
	if err != nil {
		return nil, damaged(p, err)
	}
	a := &archive{ReadCloser: r}
	all := map[string]*zip.File{}
	var names []string
	for _, f := range r.File {
		name := strings.TrimLeft(strings.ReplaceAll(f.Name, `\`, "/"), "/")
		base := path.Base(name)
		// macOS adds an AppleDouble file "__MACOSX/._x.trc" for every x.trc
		if strings.HasSuffix(name, "/") || strings.HasPrefix(name, "__MACOSX/") || strings.HasPrefix(base, "._") || !IsTraceName(base) {
			continue
		}
		if all[name] == nil {
			names = append(names, name)
		}
		all[name] = f // of two members with one name the later wins, as unzip does
	}
	if only != "" {
		if names, err = pickMember(names, only); err != nil {
			r.Close()
			return nil, fmt.Errorf("%s: %w", p, err)
		}
	}
	names, a.leftOut = TraceNames(names)
	if len(names) == 0 {
		r.Close()
		return nil, fmt.Errorf("%s: no *.trc files in the archive", p)
	}
	for _, n := range names {
		f := all[n]
		switch {
		case f.Flags&1 != 0:
			err = fmt.Errorf("%s: %s is protected by a password; unpack it first", p, n)
		case f.Method != zip.Store && f.Method != zip.Deflate:
			err = fmt.Errorf("%s: %s is packed with a method mtkprof does not read (%s); unpack it first", p, n, methodName(f.Method))
		}
		if err != nil {
			r.Close()
			return nil, err
		}
		a.members = append(a.members, zipMember{f, n})
	}
	return a, nil
}

// pickMember finds the member of that name, else the only one with that file
// name in any folder of the archive.
func pickMember(names []string, want string) ([]string, error) {
	var byBase []string
	for _, n := range names {
		if n == want {
			return []string{n}, nil
		}
		if b := path.Base(n); b == want || trimGz(b) == want {
			byBase = append(byBase, n)
		}
	}
	switch len(byBase) {
	case 0:
		return nil, fmt.Errorf("no trace file %s in the archive", want)
	case 1:
		return byBase, nil
	}
	return nil, fmt.Errorf("%d files named %s in the archive: give the folder too (%s)", len(byBase), want, strings.Join(byBase, ", "))
}

func methodName(m uint16) string {
	switch m {
	case 9:
		return "Deflate64"
	case 12:
		return "bzip2"
	case 14:
		return "LZMA"
	case 93:
		return "Zstandard"
	case 95:
		return "xz"
	case 99:
		return "AES encryption"
	}
	return fmt.Sprintf("method %d", m)
}

// ---- writing ---------------------------------------------------------------

type writer struct {
	ctx               context.Context
	prog              Progress
	done, total, last int64
}

// counter counts the packed bytes read, and ends the read when the context is done.
type counter struct {
	r io.Reader
	w *writer
}

func (c counter) Read(b []byte) (int, error) {
	if err := c.w.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := c.r.Read(b)
	c.w.done += int64(n)
	return n, err
}

func (w *writer) report() {
	if w.prog != nil {
		w.last = w.done
		w.prog(w.done, w.total)
	}
}

func (w *writer) gzipFile(p, dir string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return "", err
	}
	zr, err := gzip.NewReader(bufio.NewReaderSize(counter{f, w}, 1<<20))
	if err != nil {
		return "", damaged(p, err)
	}
	return w.write(p, zr, dir, trimGz(filepath.Base(p)), fi)
}

func (w *writer) member(p string, m zipMember, dir string) (string, error) {
	start := w.done
	rc, err := m.f.Open()
	if err != nil {
		return "", damaged(p, err)
	}
	defer rc.Close()
	var r io.Reader = &scaled{r: rc, w: w, start: start, packed: int64(m.f.CompressedSize64), size: int64(m.f.UncompressedSize64)}
	base := path.Base(m.name)
	if hasSuffix(base, ".gz") {
		zr, err := gzip.NewReader(r)
		if err != nil {
			return "", damaged(p+": "+m.name, err)
		}
		r, base = zr, trimGz(base)
	}
	// one directory per folder of the archive, so that equal names do not meet
	return w.write(p+": "+m.name, r, filepath.Join(dir, folderName(path.Dir(m.name))), base, m.f.FileInfo())
}

// scaled reads a zip member and moves the progress over its packed size.
type scaled struct {
	r                         io.Reader
	w                         *writer
	start, packed, size, read int64
}

func (s *scaled) Read(b []byte) (int, error) {
	if err := s.w.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := s.r.Read(b)
	s.read += int64(n)
	if s.size > 0 {
		s.w.done = s.start + int64(float64(s.packed)*min(1, float64(s.read)/float64(s.size)))
	}
	return n, err
}

// folderName names the directory of an archive's folder: no name of the
// archive becomes a path.
func folderName(dir string) string {
	if dir == "." {
		return "top"
	}
	return "d-" + fmt.Sprintf("%x", fnv(dir))
}

func fnv(s string) uint64 {
	h := uint64(14695981039346656037)
	for i := 0; i < len(s); i++ {
		h = (h ^ uint64(s[i])) * 1099511628211
	}
	return h
}

// fileName makes a member's file name one that every system takes.
func fileName(n string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || strings.ContainsRune(`<>:"/\|?*`, r) || r == '\uFFFD' {
			return '_'
		}
		return r
	}, strings.ToValidUTF8(n, "_"))
}

// write writes r to a new file name in dir. what names the source in errors.
func (w *writer) write(what string, r io.Reader, dir, name string, fi os.FileInfo) (string, error) {
	br := bufio.NewReaderSize(r, 1<<20)
	head, err := br.Peek(512)
	if err != nil && err != io.EOF {
		return "", damaged(what, err)
	}
	if len(head) >= 262 && string(head[257:262]) == "ustar" {
		return "", fmt.Errorf("%s: a tar archive; unpack it first", what)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	name = fileName(name)
	f, err := os.OpenFile(filepath.Join(dir, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, os.ErrExist) { // names that differ in case only, on a system that does not tell them apart
		if dir, err = os.MkdirTemp(dir, "n-"); err != nil {
			return "", err
		}
		f, err = os.OpenFile(filepath.Join(dir, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	}
	if err != nil {
		return "", err
	}
	buf := make([]byte, 1<<20)
	w.report()
	for {
		n, rerr := br.Read(buf)
		if n > 0 {
			if _, err := f.Write(buf[:n]); err != nil {
				f.Close()
				return "", fmt.Errorf("%s: unpacking failed: %w", what, err)
			}
			if w.done-w.last >= progressStep {
				w.report()
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			f.Close()
			return "", damaged(what, rerr)
		}
	}
	w.report()
	if err := f.Close(); err != nil {
		return "", fmt.Errorf("%s: unpacking failed: %w", what, err)
	}
	os.Chtimes(f.Name(), fi.ModTime(), fi.ModTime())
	return f.Name(), nil
}

// damaged words a read error of an archive; a cancelled read stays what it is.
func damaged(what string, err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	if errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) {
		return fmt.Errorf("%s: the archive is cut short (an incomplete copy?)", what)
	}
	return fmt.Errorf("%s: the archive is damaged: %w", what, err)
}
