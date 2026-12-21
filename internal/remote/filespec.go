package remote

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"path"
	"path/filepath"
	"strconv"
	"strings"
)

// FileSpec is a remote file named where a command takes a trace file: the
// ssh target and the absolute path on the host.
type FileSpec struct {
	Target Target
	Path   string // absolute, slash-separated, as the host knows it
}

// String is the scp form, user@host[:port]:/path (an IPv6 host in brackets).
func (f FileSpec) String() string {
	host := f.Target.Host
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	s := f.Target.User + "@" + host
	if f.Target.Port > 0 {
		s += ":" + strconv.Itoa(f.Target.Port)
	}
	return s + ":" + f.Path
}

// ParseFileSpec reads arg as a remote file: "user@host[:port]:/abs/path" (an
// IPv6 host in brackets) or "ssh://user@host[:port]/abs/path" (the path
// percent-decoded). The user and an absolute path are required, so a
// Windows path (C:/x.trc), a relative path that holds an @ and a colon
// (dir/a@b:c) and the target alone ("oracle@dbhost:2200", as fetch and
// follow take it) are not remote files: ok is false. ok with an error says
// the argument has the form but cannot be used (a bad port, a password in
// the URL). A caller that also accepts local files tries the file system
// first: an existing file is a local one whatever it looks like.
func ParseFileSpec(arg string) (spec FileSpec, ok bool, err error) {
	if len(arg) >= 6 && strings.EqualFold(arg[:6], "ssh://") {
		spec, err = parseSSHURL(arg)
		return spec, true, err
	}
	return parseSCP(arg)
}

func parseSCP(arg string) (FileSpec, bool, error) {
	var spec FileSpec
	at := strings.IndexByte(arg, '@')
	if at <= 0 {
		return spec, false, nil
	}
	user, rest := arg[:at], arg[at+1:]
	if strings.ContainsAny(user, ":/\\ \t\r\n") {
		return spec, false, nil
	}
	var host string
	if strings.HasPrefix(rest, "[") {
		j := strings.IndexByte(rest, ']')
		if j < 0 {
			return spec, false, nil
		}
		host, rest = rest[1:j], rest[j+1:]
	} else {
		k := strings.IndexByte(rest, ':')
		if k <= 0 {
			return spec, false, nil
		}
		host, rest = rest[:k], rest[k:]
	}
	if host == "" || !strings.HasPrefix(rest, ":") {
		return spec, false, nil
	}
	rest = rest[1:]
	port := ""
	if !strings.HasPrefix(rest, "/") { // user@host:port:/path
		p := strings.IndexByte(rest, ':')
		if p <= 0 || !strings.HasPrefix(rest[p+1:], "/") || strings.Trim(rest[:p], "0123456789") != "" {
			return spec, false, nil
		}
		port, rest = rest[:p], rest[p+1:]
	}
	spec, err := buildSpec(arg, user, host, port, rest)
	return spec, true, err
}

func parseSSHURL(arg string) (FileSpec, error) {
	var spec FileSpec
	u, err := url.Parse(arg)
	if err != nil {
		return spec, fmt.Errorf("%q: %v", arg, err)
	}
	switch {
	case u.User == nil || u.User.Username() == "":
		return spec, fmt.Errorf("%q: want ssh://user@host[:port]/absolute/path (the user is required)", arg)
	case func() bool { _, has := u.User.Password(); return has }():
		return spec, fmt.Errorf("%q: a password is never part of an argument (it is asked on the terminal)", arg)
	case u.Hostname() == "":
		return spec, fmt.Errorf("%q: no host", arg)
	case u.RawQuery != "" || u.Fragment != "" || u.ForceQuery:
		return spec, fmt.Errorf("%q: a ? or # in the path must be percent-encoded (%%3F, %%23)", arg)
	case !strings.HasPrefix(u.Path, "/"):
		return spec, fmt.Errorf("%q: want an absolute path (ssh://user@host/abs/path)", arg)
	}
	return buildSpec(arg, u.User.Username(), u.Hostname(), u.Port(), u.Path)
}

// buildSpec checks the pieces of an argument that has the form of a remote
// file.
func buildSpec(arg, user, host, port, p string) (FileSpec, error) {
	t := Target{Host: host, User: user}
	if port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n <= 0 || n > 65535 {
			return FileSpec{}, fmt.Errorf("%q: bad port %q", arg, port)
		}
		t.Port = n
	}
	if err := t.Check(); err != nil {
		return FileSpec{}, fmt.Errorf("%q: %v", arg, err)
	}
	if strings.ContainsAny(p, "\x00\r\n") {
		return FileSpec{}, fmt.Errorf("%q: bad character in the path", arg)
	}
	return FileSpec{Target: t, Path: p}, nil
}

// LocalBase is the base name of the remote file p, checked to be safe as a
// local file name (no separators or drive colons of the local system, not
// "." or "..", not a name that ends in MarkSuffix: the marker of another copy).
func LocalBase(p string) (string, error) {
	base := path.Base(p)
	if p == "" || strings.ContainsAny(p, "\x00\r\n") || base == "/" || base == "." || base == ".." || strings.ContainsAny(base, `\:`) || strings.HasSuffix(base, MarkSuffix) {
		return "", fmt.Errorf("path %q: want a remote file", p)
	}
	return base, nil
}

// DirHash is the first 12 hex digits of the sha256 of the directory of the
// remote file p (cleaned): the folder that keeps two files of one name from
// two directories of a host apart.
func DirHash(p string) string {
	sum := sha256.Sum256([]byte(path.Dir(path.Clean(p))))
	return hex.EncodeToString(sum[:])[:12]
}

// CopyPath is where the local copy of the remote file p goes below dir:
// <dir>/<DirHash(p)>/<base name>. FetchFile resumes by size, so two files
// of one name must never share a copy: that would append one trace to the
// other. Compressed files are refused for the same reason: a trace only grows,
// an archive is written anew, and its new end behind the old start is garbage.
func CopyPath(dir, p string) (string, error) {
	base, err := LocalBase(p)
	if err != nil {
		return "", err
	}
	if ext := strings.ToLower(path.Ext(base)); ext == ".gz" || ext == ".zip" {
		return "", fmt.Errorf("%s: a compressed file is not opened from a host; fetch it and open the copy", p)
	}
	return filepath.Join(dir, DirHash(p), base), nil
}

// DirName is the name of the folder that keeps the copies of this target
// below <cache>/remote: user@host[@port] with every character outside A-Z
// a-z 0-9 . _ - replaced by _ (no colon: Windows), the host in lower case.
// The @ separators cannot occur in a user or host name, so two targets never
// share a name, and an engine connection id (which has no @) never matches
// one.
func (t Target) DirName() string {
	clean := func(s string) string {
		return strings.Map(func(r rune) rune {
			switch {
			case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '_', r == '-':
				return r
			}
			return '_'
		}, s)
	}
	s := clean(t.User) + "@" + clean(strings.ToLower(t.Host))
	if t.Port > 0 {
		s += "@" + strconv.Itoa(t.Port)
	}
	return s
}
