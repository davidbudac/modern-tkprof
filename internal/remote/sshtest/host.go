package sshtest

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The host of a Server is this machine, and a path on a host is a POSIX one.
// On Windows a test's folder has two such names: `/Users/me/Temp/x` (no drive:
// Windows takes it on the current drive, so os.Open, the sftp subsystem and
// the client all use the same string) and `/c/Users/me/Temp/x` (what Git for
// Windows' sh, which runs the exec requests, calls it). Tests use the first;
// the server puts the second into the commands it runs.

// HostDir is a temporary directory by its name on the host: t.TempDir(), with
// slashes and no drive on Windows. Join names to it with path.Join, not
// filepath.Join. The test also opens the files by these names.
func HostDir(t testing.TB) string {
	t.Helper()
	dir := t.TempDir()
	if runtime.GOOS != "windows" {
		return dir
	}
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	vol := filepath.VolumeName(dir)
	if !strings.EqualFold(vol, filepath.VolumeName(cwd)) {
		t.Skipf("the temporary folder (%s) is not on the drive of the repository (%s): set TMP to a folder there", dir, cwd)
	}
	return filepath.ToSlash(dir[len(vol):])
}

// ShellPath is what the host's shell calls the HostDir path p, or every such
// path in a command: p itself but on Windows.
func ShellPath(p string) string {
	if runtime.GOOS != "windows" {
		return p
	}
	tmp := os.TempDir()
	vol := filepath.VolumeName(tmp)
	if len(vol) != 2 { // a network share has no such name
		return p
	}
	root := strings.TrimSuffix(filepath.ToSlash(tmp[len(vol):]), "/") + "/"
	return strings.ReplaceAll(p, root, "/"+strings.ToLower(vol[:1])+root)
}

// windowsSh is the sh.exe of Git for Windows ("" when there is none): the one
// on PATH, else the one of the git on PATH. Looked up once, at the start: a
// test may empty PATH.
var windowsSh = func() string {
	if runtime.GOOS != "windows" {
		return ""
	}
	git, _ := exec.LookPath("git")
	sh, _ := exec.LookPath("sh")
	up := func(p string, n int) string {
		for ; n > 0; n-- {
			p = filepath.Dir(p)
		}
		return p
	}
	// usr\bin\sh.exe before bin\sh.exe, which is a launcher that puts its own directories on PATH
	for _, p := range []string{
		filepath.Join(up(git, 2), "usr", "bin", "sh.exe"), // cmd\git.exe
		filepath.Join(up(git, 3), "usr", "bin", "sh.exe"), // mingw64\bin\git.exe
		sh,
	} {
		if _, err := os.Stat(p); err == nil && filepath.IsAbs(p) {
			return p
		}
	}
	return ""
}()
