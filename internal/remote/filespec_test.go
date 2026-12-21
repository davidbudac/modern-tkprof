package remote

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestParseFileSpec(t *testing.T) {
	type want struct {
		user, host string
		port       int
		path       string
	}
	for _, c := range []struct {
		arg string
		w   want
	}{
		{"oracle@dbhost:/u01/a.trc", want{"oracle", "dbhost", 0, "/u01/a.trc"}},
		{"oracle@dbhost:2200:/u01/a.trc", want{"oracle", "dbhost", 2200, "/u01/a.trc"}},
		{"oracle@db.example.com:22:/a.trc", want{"oracle", "db.example.com", 22, "/a.trc"}},
		{"oracle@[::1]:/a.trc", want{"oracle", "::1", 0, "/a.trc"}},
		{"oracle@[::1]:2200:/a.trc", want{"oracle", "::1", 2200, "/a.trc"}},
		{"oracle@[fe80::1]:/x y/a.trc", want{"oracle", "fe80::1", 0, "/x y/a.trc"}},
		{"oracle@dbhost:/home/a@b/x:y.trc", want{"oracle", "dbhost", 0, "/home/a@b/x:y.trc"}}, // @ and : after the first :/
		{"oracle@dbhost:/", want{"oracle", "dbhost", 0, "/"}},                                 // a directory: the caller says so
		{"a@b:/", want{"a", "b", 0, "/"}},
		{"ssh://oracle@dbhost/u01/a.trc", want{"oracle", "dbhost", 0, "/u01/a.trc"}},
		{"ssh://oracle@dbhost:2200/u01/a.trc", want{"oracle", "dbhost", 2200, "/u01/a.trc"}},
		{"SSH://oracle@dbhost/u01/a.trc", want{"oracle", "dbhost", 0, "/u01/a.trc"}},
		{"ssh://oracle@[::1]:2200/u01/a.trc", want{"oracle", "::1", 2200, "/u01/a.trc"}},
		{"ssh://oracle@dbhost/u01/a%20b%23c.trc", want{"oracle", "dbhost", 0, "/u01/a b#c.trc"}},
	} {
		got, ok, err := ParseFileSpec(c.arg)
		if !ok || err != nil {
			t.Errorf("%q: ok %v err %v", c.arg, ok, err)
			continue
		}
		if got.Target.User != c.w.user || got.Target.Host != c.w.host || got.Target.Port != c.w.port || got.Path != c.w.path {
			t.Errorf("%q: got %+v, want %+v", c.arg, got, c.w)
		}
		// the scp form of the spec parses back to it
		if back, ok, err := ParseFileSpec(got.String()); !ok || err != nil || back != got {
			t.Errorf("%q: String() %q parses as %+v ok %v err %v", c.arg, got.String(), back, ok, err)
		}
	}
}

func TestParseFileSpecNotRemote(t *testing.T) {
	for _, arg := range []string{
		"", "x.trc", "C:/x.trc", `C:\x.trc`, "/abs/x.trc", "./a@b:/x", "dir/a@b:c", "a@b:c",
		"oracle@dbhost", "oracle@dbhost:2200", "oracle@[::1]:2200", "oracle@dbhost:2200:x.trc", "oracle@dbhost:x.trc",
		"@dbhost:/x", "oracle@:/x", "oracle@:2200:/x", "user name@dbhost:/x", "oracle@[::1:/x", "oracle@[::1]x:/x",
		"oracle@dbhost:22a:/x", "https://oracle@dbhost/x", "sftp://oracle@dbhost/x",
	} {
		spec, ok, err := ParseFileSpec(arg)
		if ok || err != nil {
			t.Errorf("%q: %+v ok %v err %v, want a local argument", arg, spec, ok, err)
		}
	}
}

func TestParseFileSpecErrors(t *testing.T) {
	for arg, want := range map[string]string{
		"oracle@dbhost:99999:/x":          "bad port",
		"oracle@dbhost:0:/x":              "bad port",
		"ssh://oracle@dbhost:99999/x":     "bad port",
		"ssh://dbhost/x":                  "user is required",
		"ssh://:pw@dbhost/x":              "user is required",
		"ssh://oracle:pw@dbhost/x":        "password",
		"ssh://oracle@dbhost/x?y":         "percent-encoded",
		"ssh://oracle@dbhost/x#y":         "percent-encoded",
		"ssh://oracle@dbhost":             "absolute path",
		"ssh://oracle@dbhost/a%zz":        "invalid URL escape",
		"ssh:///x":                        "user is required",
		"ssh://oracle@/x":                 "no host",
		"ssh://oracle@dbhost/a%0Ab":       "bad character",
		"-oProxyCommand=x@dbhost:/x":      "bad host or user",
		"oracle@-oProxyCommand=x:/x":      "bad host or user",
		"ssh://oracle@-oProxyCommand=x/x": "bad host or user",
		"oracle@db'host:/x":               "bad host or user",
	} {
		_, ok, err := ParseFileSpec(arg)
		if !ok || err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%q: ok %v err %v, want an error with %q", arg, ok, err, want)
		}
	}
}

func TestCopyPath(t *testing.T) {
	sum := sha256.Sum256([]byte("/u01/trace"))
	hash := hex.EncodeToString(sum[:])[:12]
	if got := DirHash("/u01/trace/a.trc"); got != hash {
		t.Errorf("DirHash = %s, want %s", got, hash)
	}
	if DirHash("/u01//trace/./a.trc") != hash {
		t.Errorf("DirHash does not clean the path")
	}
	dir := t.TempDir()
	a, err := CopyPath(dir, "/u01/trace/a.trc")
	if err != nil || a != filepath.Join(dir, hash, "a.trc") {
		t.Errorf("CopyPath = %s, %v", a, err)
	}
	b, _ := CopyPath(dir, "/u02/trace/a.trc")
	if a == b || filepath.Base(a) != filepath.Base(b) {
		t.Errorf("one name in two directories: %s and %s", a, b)
	}
	for _, p := range []string{"", "/", "/u01/..", `/u01/a\b.trc`, "/u01/C:a.trc", "/u01/a\nb.trc"} {
		if got, err := CopyPath(dir, p); err == nil {
			t.Errorf("CopyPath(%q) = %s, want an error", p, got)
		}
	}
}

func TestTargetDirName(t *testing.T) {
	for _, c := range []struct {
		t    Target
		want string
	}{
		{Target{User: "oracle", Host: "dbhost"}, "oracle@dbhost"},
		{Target{User: "oracle", Host: "DBHost.Example.com", Port: 2200}, "oracle@dbhost.example.com@2200"},
		{Target{User: "oracle", Host: "::1", Port: 22}, "oracle@__1@22"},
		{Target{User: "o r", Host: "h"}, "o_r@h"},
	} {
		got := c.t.DirName()
		if got != c.want || strings.ContainsAny(got, `:/\`) {
			t.Errorf("%+v: %q, want %q", c.t, got, c.want)
		}
	}
	// the port and the host cannot run into each other
	if (Target{User: "a", Host: "b", Port: 22}).DirName() == (Target{User: "a", Host: "b_22"}).DirName() {
		t.Errorf("a port and a host name share a folder")
	}
}

func TestCopyPathCompressed(t *testing.T) {
	for _, p := range []string{"/u01/trace/a.trc.gz", "/u01/trace/set.ZIP"} {
		if _, err := CopyPath(t.TempDir(), p); err == nil || !strings.Contains(err.Error(), "fetch it and open the copy") {
			t.Errorf("CopyPath(%q): %v, want it refused with what to do", p, err)
		}
	}
}

// lsFake lists a few paths and counts the listings.
type lsFake struct {
	SSH
	dirs, files map[string]bool
	calls       []string
}

func (f *lsFake) Ls(ctx context.Context, p string) ([]Entry, error) {
	f.calls = append(f.calls, p)
	switch {
	case f.files[p]:
		return []Entry{{Name: path.Base(p), Path: p, Size: 10}}, nil
	case f.dirs[p]:
		return []Entry{{Name: "x", Path: p + "/x"}, {Name: "y", Path: p + "/y"}}, nil
	}
	return nil, fmt.Errorf("ls %s: file does not exist", p)
}

// StatInput asks the host about the *.zip names above a path, outermost
// first and only while they are directories, and nothing else: a path without
// one is a plain Stat.
func TestStatInput(t *testing.T) {
	f := &lsFake{
		files: map[string]bool{"/d/x.zip": true, "/d/a.zip": true, "/d/real.zip/in.zip": true, "/d/real.zip/t.trc": true, "/d/t.trc": true},
		dirs:  map[string]bool{"/d": true, "/d/real.zip": true},
	}
	for _, c := range []struct {
		p       string
		archive string // "" = a file
		err     string // "" = none
		calls   []string
	}{
		{"/d/t.trc", "", "", []string{"/d/t.trc"}},
		{"/d/x.zip/a.trc", "/d/x.zip", "", []string{"/d/x.zip"}},
		{"/d/x.zip/sub/b.trc", "/d/x.zip", "", []string{"/d/x.zip"}},
		{"/d/X.ZIP/a.trc", "", "file does not exist", []string{"/d/X.ZIP"}}, // the name is looked up as given
		{"/d/a.zip/b.zip/c.trc", "/d/a.zip", "", []string{"/d/a.zip"}},
		{"/d/real.zip/t.trc", "", "", []string{"/d/real.zip", "/d/real.zip/t.trc"}},
		{"/d/real.zip/in.zip/m.trc", "/d/real.zip/in.zip", "", []string{"/d/real.zip", "/d/real.zip/in.zip"}},
		{"/d/real.zip/gone.trc", "", "file does not exist", []string{"/d/real.zip", "/d/real.zip/gone.trc"}},
		{"/d/none.zip/a.trc", "", "file does not exist", []string{"/d/none.zip"}},
	} {
		f.calls = nil
		e, err := StatInput(context.Background(), f, c.p)
		var am *ArchiveMemberError
		switch {
		case c.archive != "":
			if !errors.As(err, &am) || am.Archive != c.archive || am.Path != c.p || am.Member != strings.TrimPrefix(c.p, c.archive+"/") {
				t.Errorf("%s: %v (%+v), want a member of %s", c.p, err, am, c.archive)
			}
		case c.err != "":
			if err == nil || !strings.Contains(err.Error(), c.err) || errors.As(err, &am) {
				t.Errorf("%s: %v, want %q", c.p, err, c.err)
			}
		case err != nil || e.Path != c.p:
			t.Errorf("%s: %+v %v", c.p, e, err)
		}
		if !slices.Equal(f.calls, c.calls) {
			t.Errorf("%s: listed %v, want %v", c.p, f.calls, c.calls)
		}
	}
}
