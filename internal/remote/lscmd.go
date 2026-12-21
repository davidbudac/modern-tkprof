package remote

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Listing a directory by a remote command (docs/REMOTE.md § Listing a
// directory). The SFTP server's listing of a big
// directory is slow (8,400 entries took 8 to 19 s on the lab host, where
// `ssh host ls -ln` took 1.7 s), so both transports first run one `ls` on the
// host and read its output, and use SFTP when that cannot be done. The script
// and the parser are here; a transport only says how to run a command.
//
// The script prints what it found before the listing and the exit status of
// ls after it, so the parser reads exactly what the script wrote: a login
// script that prints a banner, a host that does not run the script at all (an
// sftp-only account, a restricted shell, a Windows sshd), an output that was
// cut short and an empty directory are all told apart from a listing.

// Words of the listing script's output (the protocol between LsScript and
// ParseLsOutput).
const (
	lsBegin = "mtkprof-ls"     // mtkprof-ls <dir|file|missing|denied> <gnu|posix>
	lsEnd   = "mtkprof-ls-end" // mtkprof-ls-end <exit status of ls> <entries ls -1q counts>
)

// Styles of ls output.
const (
	// LsGNU is `ls -ln --time-style=+%s`: the time in epoch seconds.
	LsGNU = "gnu"
	// LsPOSIX is `ls -ln`: `Oct 25 09:11` for the last six months, `Mar  5  2023`
	// before (and for a time in the future), the host's local time, which the
	// script sets to UTC (TZ=UTC0). Only POSIX flags: what AIX, Solaris, HP-UX
	// and the BSDs have.
	LsPOSIX = "posix"
)

// MaxListing is the most listing output read from a host: a listing larger
// than this is an error, never a cut-short one. 64 MB holds about 500,000
// entries. A variable so that a test can make it small.
var MaxListing = 64 << 20

// ListingTooLarge is the error of a listing that went past MaxListing.
func ListingTooLarge() error {
	if MaxListing%(1<<20) == 0 {
		return fmt.Errorf("ls: the listing is larger than %d MB", MaxListing>>20)
	}
	return fmt.Errorf("ls: the listing is larger than %d bytes", MaxListing)
}

// ErrExecRefused is the error of a transport's command runner when the host
// refuses to run commands for this connection (sshd answers the exec request
// with a failure): the listing then goes through SFTP, and the client
// remembers it.
var ErrExecRefused = errors.New("the host does not run commands")

// ErrNoListingCommand: the host answered, but the listing script did not run
// there (no output of ours; ls is not there). Like ErrExecRefused it is a
// property of the host, remembered.
var ErrNoListingCommand = errors.New("the listing command did not run on the host")

// LsFormatError: the script ran, but this directory's listing cannot be read
// by the parser (a name with a newline, a vanished entry that left a hole, an
// ls that does not print the format asked for). Only this listing goes
// through SFTP; nothing is remembered. Count is set when the script's second
// count of the entries disagreed with the listing: that is a name with a
// newline in it, or a directory that changed between the two passes (a busy
// trace directory does), which a second run tells apart.
type LsFormatError struct {
	Why   string
	Count bool
}

func (e *LsFormatError) Error() string { return "ls output not understood: " + e.Why }

// LsScript is the one-line `sh` script that lists p: the entries of the
// directory p (a symbolic link to a directory is followed, as SFTP does;
// dotfiles are not listed), or the one file p names (a link is followed).
// style is the style of the host once known (LsGNU, LsPOSIX), else "" and the
// script tries GNU's flags on `/` and takes the POSIX ones when ls refuses
// them. No `$(...)`, no `!`, no newline: Solaris 10's /bin/sh and a csh login
// shell must both take it (it runs as `sh -c '<script>'`, ShCommand).
func LsScript(p, style string) string {
	d := p
	if !strings.HasPrefix(d, "/") {
		d = "./" + d // an option or CDPATH must not read it
	}
	const gnuFlags = "--time-style=+%s --quoting-style=literal"
	var f string
	switch style {
	case LsPOSIX:
		f = "f=; "
	case LsGNU:
		f = "f='" + gnuFlags + "'; "
	default:
		f = "f='" + gnuFlags + "'; ls -dn $f / >/dev/null 2>&1 || f=; "
	}
	return "LC_ALL=C; TZ=UTC0; export LC_ALL TZ; unset TIME_STYLE QUOTING_STYLE; " +
		"d=" + ShQuote(d) + "; " + f +
		`if [ -n "$f" ]; then s=` + LsGNU + `; else s=` + LsPOSIX + `; fi; ` +
		`if [ -d "$d" ]; then ` +
		`if [ -r "$d" ] && [ -x "$d" ] && cd "$d" 2>/dev/null; then ` +
		`echo ` + lsBegin + ` dir $s; ls -ln $f; r=$?; n=` + "`ls -1q 2>/dev/null | wc -l`" + `; echo ` + lsEnd + ` $r $n; ` +
		`else echo ` + lsBegin + ` denied $s; echo ` + lsEnd + ` 0 0; fi; ` +
		`elif ls -d "$d" >/dev/null 2>&1; then ` +
		`echo ` + lsBegin + ` file $s; ls -lnL -d $f "$d"; r=$?; echo ` + lsEnd + ` $r 1; ` +
		`else echo ` + lsBegin + ` missing $s; echo ` + lsEnd + ` 0 0; fi`
}

// LsResult is what a listing script printed, read.
type LsResult struct {
	Kind    string // "dir", "file", "missing", "denied"
	Style   string // LsGNU or LsPOSIX
	Entries []Entry
}

// ParseLsOutput reads the output of LsScript(p, ...). Names are made as
// SFTP's listing makes them: for a directory Path is path.Join(p, name); for
// a file Path is p as given. now places the dates without a year (POSIX style).
//
// The errors: ErrNoListingCommand when the script did not run (no header, or
// ls could not be run: status 126/127) and *LsFormatError when it ran but
// this output cannot be read.
func ParseLsOutput(out, p string, now time.Time) (*LsResult, error) {
	lines := strings.Split(out, "\n")
	h := -1
	var res LsResult
	for i, l := range lines {
		f := strings.Fields(l)
		if len(f) == 3 && f[0] == lsBegin {
			h, res.Kind, res.Style = i, f[1], f[2]
			break
		}
	}
	if h < 0 {
		return nil, ErrNoListingCommand
	}
	if res.Style != LsGNU && res.Style != LsPOSIX {
		return nil, &LsFormatError{Why: "unknown style " + strconv.Quote(res.Style)}
	}
	end := -1
	for i := len(lines) - 1; i > h; i-- {
		if f := strings.Fields(lines[i]); len(f) == 3 && f[0] == lsEnd {
			end = i
			break
		}
	}
	if end < 0 {
		return nil, &LsFormatError{Why: "the output ends early"}
	}
	f := strings.Fields(lines[end])
	status, err1 := strconv.Atoi(f[1])
	count, err2 := strconv.Atoi(f[2])
	if err1 != nil || err2 != nil || status < 0 || count < 0 {
		return nil, &LsFormatError{Why: "bad end line " + strconv.Quote(lines[end])}
	}
	switch res.Kind {
	case "missing", "denied":
		return &res, nil
	case "dir", "file":
	default:
		return nil, &LsFormatError{Why: "unknown kind " + strconv.Quote(res.Kind)}
	}
	switch {
	case status == 126 || status == 127:
		return nil, ErrNoListingCommand // ls itself is not there or cannot be run
	case status > 1:
		// 1 is GNU ls's "minor problem" (an entry that vanished between readdir and lstat); the rest is trouble
		return nil, &LsFormatError{Why: "ls exited " + strconv.Itoa(status)}
	}
	body := lines[h+1 : end]
	res.Entries = []Entry{}
	listed := 0
	for i, l := range body {
		l = strings.TrimRight(l, "\r")
		if i == 0 && strings.HasPrefix(l, "total ") {
			continue
		}
		listed++
		e, name, skip, err := parseCmdLine(l, res.Style, now)
		if err != nil {
			return nil, err
		}
		if skip {
			continue // GNU ls prints a hole for an entry that vanished
		}
		if res.Kind == "file" {
			if e.Link { // -L followed it: a link that is still one leads nowhere (BSD's ls shows it as it is), and SFTP tells that
				return nil, &LsFormatError{Why: "a link that leads nowhere in " + strconv.Quote(l)}
			}
			e.Name, e.Path = path.Base(p), p
		} else {
			if name == "." || name == ".." {
				continue
			}
			if name == "" || strings.Contains(name, "/") {
				return nil, &LsFormatError{Why: "bad name in " + strconv.Quote(l)}
			}
			e.Name, e.Path = name, path.Join(p, name)
		}
		res.Entries = append(res.Entries, e)
	}
	if res.Kind == "file" {
		if listed != 1 || len(res.Entries) != 1 {
			return nil, &LsFormatError{Why: fmt.Sprintf("%d lines for one file", listed)}
		}
	} else if status == 0 && listed != count {
		// a name with a newline in it is two lines of output; only a second count of the entries sees that
		return nil, &LsFormatError{Why: fmt.Sprintf("%d lines for %d entries (a name with a newline, or the directory changed?)", listed, count), Count: true}
	}
	return &res, nil
}

// parseCmdLine reads one line of `ls -ln` in the given style. skip: the line
// is a hole (GNU prints `-????????? ? ? ? ?  ? name` for an entry that
// vanished).
func parseCmdLine(line, style string, now time.Time) (e Entry, name string, skip bool, err error) {
	bad := func(why string) (Entry, string, bool, error) {
		return e, "", false, &LsFormatError{Why: why + " in " + strconv.Quote(line)}
	}
	pos := 0
	next := func() (string, bool) {
		for pos < len(line) && line[pos] == ' ' {
			pos++
		}
		start := pos
		for pos < len(line) && line[pos] != ' ' {
			pos++
		}
		return line[start:pos], start < pos
	}
	var f [8]string
	for i := 0; i < 5; i++ { // mode, links, uid, gid, size (or "major,")
		s, ok := next()
		if !ok {
			return bad("short line")
		}
		f[i] = s
	}
	mode := f[0]
	if len(mode) < 10 {
		return bad("mode")
	}
	if strings.ContainsRune(mode[:10], '?') {
		return e, "", true, nil
	}
	if !strings.ContainsRune("-dlpscbD", rune(mode[0])) {
		return bad("mode")
	}
	e.Mode = mode[:10]
	e.Dir, e.Link = mode[0] == 'd', mode[0] == 'l'
	if strings.HasSuffix(f[4], ",") { // a device: "major, minor" where the size is
		if _, ok := next(); !ok {
			return bad("short line")
		}
		f[4] = "0"
	}
	size, err1 := strconv.ParseInt(f[4], 10, 64)
	if err1 != nil || size < 0 {
		return bad("size")
	}
	e.Size = size
	switch style {
	case LsGNU:
		s, ok := next()
		sec, err2 := strconv.ParseInt(s, 10, 64)
		if !ok || err2 != nil {
			return bad("time")
		}
		e.ModTime = time.Unix(sec, 0).UTC()
	default:
		for i := 5; i < 8; i++ {
			s, ok := next()
			if !ok {
				return bad("short line")
			}
			f[i] = s
		}
		mon, err2 := time.Parse("Jan", f[5])
		day, err3 := strconv.Atoi(f[6])
		if err2 != nil || err3 != nil || day < 1 || day > 31 {
			return bad("date")
		}
		if hh, mm, ok := strings.Cut(f[7], ":"); ok {
			h, err4 := strconv.Atoi(hh)
			m, err5 := strconv.Atoi(mm)
			if err4 != nil || err5 != nil {
				return bad("time")
			}
			t := time.Date(now.Year(), mon.Month(), day, h, m, 0, 0, time.UTC)
			if t.After(now.Add(24 * time.Hour)) {
				t = t.AddDate(-1, 0, 0)
			}
			e.ModTime = t
		} else {
			y, err4 := strconv.Atoi(f[7])
			if err4 != nil {
				return bad("year")
			}
			e.ModTime = time.Date(y, mon.Month(), day, 0, 0, 0, 0, time.UTC)
		}
	}
	// the name follows the single space after the time
	if pos+1 >= len(line) || line[pos] != ' ' {
		return bad("no name")
	}
	name = line[pos+1:]
	if e.Link {
		name = linkName(name, size)
	}
	return e, name, false, nil
}

// linkName cuts " -> target" from the name of a symbolic link as ls prints it
// (name -> target). The size of a link is the length of its target, which
// tells where the target starts when the name holds " -> " itself; a name that
// is not a link is never cut.
func linkName(s string, size int64) string {
	if i := len(s) - int(size) - 4; size >= 0 && size < int64(len(s)) && i > 0 && s[i:i+4] == " -> " {
		return s[:i]
	}
	if i := strings.LastIndex(s, " -> "); i > 0 {
		return s[:i]
	}
	return s
}

// CmdOutput is what one remote command printed and how it ended.
type CmdOutput struct {
	Stdout string
	Status int // the exit status of the command
}

// LsHost is what a transport gives the Lister.
type LsHost struct {
	// Run runs `sh -c script` on the host and returns its stdout (at most
	// MaxListing bytes; an error when it is more) and exit status. An error is
	// anything but the command running: ErrExecRefused when the host will not
	// run commands for this connection; every other error (a cancelled
	// context, an unreachable host, a failed login, a dropped connection) is
	// the caller's and is never turned into an SFTP listing.
	Run func(ctx context.Context, script string) (CmdOutput, error)
	// SFTP lists p through SFTP.
	SFTP func(ctx context.Context, p string) ([]Entry, error)
	// Missing and Denied are the errors of a path that is not there and a
	// directory that cannot be read, in the form SFTP's own errors have on
	// this transport.
	Missing func(p string) error
	Denied  func(p string) error
}

// EnvListing makes a client's listing diagnostic: "sftp" never runs the
// command, "posix" does not try GNU's flags, anything else is the default.
const EnvListing = "MTKPROF_REMOTE_LS"

// Lister lists directories by command with SFTP behind it, and remembers what
// the host can do (per client, as sshcli remembers whether the host has
// gzip): the style of ls it speaks, and that it runs no commands at all. Safe
// for concurrent use. The zero value is ready.
type Lister struct {
	mu    sync.Mutex
	once  sync.Once
	style string // "", LsGNU or LsPOSIX
	noCmd bool
}

func (l *Lister) init() {
	l.once.Do(func() {
		switch strings.ToLower(strings.TrimSpace(os.Getenv(EnvListing))) {
		case "sftp":
			l.noCmd = true
		case "posix":
			l.style = LsPOSIX
		}
	})
}

// Style is the style of ls the host spoke (LsGNU, LsPOSIX), "" when not yet
// known, and whether commands are used at all.
func (l *Lister) Style() (style string, commands bool) {
	l.init()
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.style, !l.noCmd
}

// Ls lists p: by command, in the order
//
//  1. the script, which tries GNU's `ls -ln --time-style=+%s` and takes plain
//     `ls -ln` when the host's ls refuses it (one round trip either way);
//  2. SFTP, when the host runs no commands for us (exec refused, the script
//     did not run) or this one output cannot be read (a count that disagrees
//     twice: a name with a newline).
//
// What the host answers about the path itself (it is not there, it cannot be
// read) is the answer: no SFTP listing is made to hear it again. A failure of
// the connection is returned as it is, without a try of SFTP: an unreachable
// host, a refused login or a cancelled prompt must reach the caller as
// themselves, not after a second attempt that would wait for the same
// timeout.
func (l *Lister) Ls(ctx context.Context, p string, h *LsHost) ([]Entry, error) {
	style, commands := l.Style()
	if !commands {
		return h.SFTP(ctx, p)
	}
	var res *LsResult
	for attempt := 0; ; attempt++ {
		out, err := h.Run(ctx, LsScript(p, style))
		switch {
		case errors.Is(err, ErrExecRefused):
			return l.sftpInstead(ctx, p, h)
		case err != nil:
			return nil, err
		}
		res, err = ParseLsOutput(out.Stdout, p, time.Now().UTC())
		var fe *LsFormatError
		switch {
		case errors.Is(err, ErrNoListingCommand):
			return l.sftpInstead(ctx, p, h)
		case err == nil:
		case ctx.Err() != nil:
			return nil, ctx.Err()
		case errors.As(err, &fe) && fe.Count && attempt == 0:
			continue // the directory may have changed between the script's two passes: once more
		default:
			return h.SFTP(ctx, p)
		}
		break
	}
	l.mu.Lock()
	if l.style == "" {
		l.style = res.Style
	}
	l.mu.Unlock()
	switch res.Kind {
	case "missing":
		return nil, h.Missing(p)
	case "denied":
		return nil, h.Denied(p)
	}
	return res.Entries, nil
}

// sftpInstead lists p through SFTP because the host does not run commands for
// us, and remembers that once SFTP has answered: the connection is then
// known to be up, so what failed was the command and not a transient
// failure that the next listing should try again.
func (l *Lister) sftpInstead(ctx context.Context, p string, h *LsHost) ([]Entry, error) {
	ents, err := h.SFTP(ctx, p)
	if err == nil {
		l.mu.Lock()
		l.noCmd = true
		l.mu.Unlock()
	}
	return ents, err
}
