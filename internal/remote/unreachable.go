package remote

import (
	"context"
	"errors"
	"net"
	"regexp"
	"strings"
)

// A host that could not be reached at all (docs/REMOTE.md § Remote inputs,
// "When the host is away"): the name did not resolve, the connection was
// refused, timed out, or had no route. Only then may an open read a complete
// copy it made earlier. An error that says the host answered (a failed login,
// a host key that was not accepted, a file that is gone or a directory) is not
// one, whatever the transport; neither is a cancelled prompt, job or process.
// When in doubt an error is not "unreachable".

// StderrError is the error of a failed ssh or sftp run: its exit status and
// the text it wrote (internal/remote/sshcli.Error). Unreachable reads the
// system ssh's own words from it.
type StderrError interface {
	error
	ExitStatus() int
	StderrText() string
}

// Unreachable reports whether err says the host could not be reached at all.
//
//   - lib (golang.org/x/crypto/ssh): the error of net.Dialer.DialContext, a
//     *net.OpError of Op "dial" (connection refused, i/o timeout, network or
//     host unreachable) or a *net.DNSError (no such host). Errors after the
//     connection was made (the handshake, authentication, the sftp session)
//     are not.
//   - cli (OpenSSH): exit status 255 with ssh's `ssh: connect to host H port
//     N: <why>` (the connection failed) or `ssh: Could not resolve hostname`
//     line. A banner or key exchange that timed out, a closed connection, a
//     refused login and a stale ControlMaster socket's `Control socket
//     connect(...): Connection refused` are not.
func Unreachable(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) {
		return false
	}
	var dns *net.DNSError
	if errors.As(err, &dns) {
		return true
	}
	var op *net.OpError
	if errors.As(err, &op) {
		return op.Op == "dial"
	}
	var se StderrError
	if errors.As(err, &se) {
		return se.ExitStatus() == 255 && UnreachableText(se.StderrText())
	}
	return false
}

// connectFailedRe: OpenSSH's error() of a connect(2) that failed
// (sshconnect.c: "connect to host %s port %s: %s"), the reasons of an
// unreachable host (strerror of ECONNREFUSED, ETIMEDOUT, EHOSTUNREACH,
// ENETUNREACH, EHOSTDOWN, ENETDOWN: glibc and musl say "Connection timed
// out", macOS "Operation timed out"). It is anchored at the start of ssh's
// line (the text is the stderr's lines joined by " | ").
var connectFailedRe = regexp.MustCompile(`(?i)(^|\| )ssh: connect to host \S+ port \d+: (connection refused|connection timed out|operation timed out|no route to host|network is unreachable|host is down|network is down)`)

// resolveFailedRe: `ssh: Could not resolve hostname H: <why>` (the resolver's
// words vary: "Name or service not known", "nodename nor servname provided",
// "Temporary failure in name resolution", Windows' "No such host is known.").
var resolveFailedRe = regexp.MustCompile(`(?i)(^|\| )ssh: could not resolve hostname \S+`)

// UnreachableText reports whether the stderr text of an ssh or sftp run (its
// lines joined by " | ") says the connection to the host could not be made.
func UnreachableText(s string) bool {
	s = strings.TrimSpace(s)
	return connectFailedRe.MatchString(s) || resolveFailedRe.MatchString(s)
}
