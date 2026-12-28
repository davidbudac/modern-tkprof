package main

import (
	"path/filepath"
	"runtime"
	"strings"
)

// Windows shells (cmd, PowerShell) hand * and ? to the program as typed, so
// the commands expand their file arguments there, as a Unix shell does before
// mtkprof starts.

// expandFiles is the file arguments of a command with their wildcards
// expanded on Windows; elsewhere they are what the shell made of them.
func expandFiles(args []string) []string {
	if runtime.GOOS != "windows" {
		return args
	}
	return globArgs(args)
}

// globArgs replaces each argument holding * or ? by the files it matches, in
// name order. An argument that matches nothing stays as it is (the command
// then reports it), and so does a remote one, which matches no local file.
// [ is an ordinary character in Windows file names, not a pattern.
func globArgs(args []string) []string {
	var out []string
	for _, a := range args {
		// the ? of the long path prefix \\?\ is not a wildcard
		if strings.ContainsAny(strings.TrimPrefix(a, `\\?\`), "*?") {
			if m, err := filepath.Glob(strings.ReplaceAll(a, "[", "[[]")); err == nil && len(m) > 0 {
				out = append(out, m...)
				continue
			}
		}
		out = append(out, a)
	}
	return out
}
