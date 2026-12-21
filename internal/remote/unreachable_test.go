package remote

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// stderrErr is the shape of internal/remote/sshcli.Error.
type stderrErr struct {
	code int
	text string
}

func (e *stderrErr) Error() string      { return fmt.Sprintf("ssh ls: exit %d: %s", e.code, e.text) }
func (e *stderrErr) ExitStatus() int    { return e.code }
func (e *stderrErr) StderrText() string { return e.text }

// realDialError dials addr and returns the error of the dial.
func realDialError(t *testing.T, ctx context.Context, network, addr string) error {
	t.Helper()
	_, err := (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, network, addr)
	if err == nil {
		t.Fatalf("dial %s succeeded", addr)
	}
	return err
}

func TestUnreachableLib(t *testing.T) {
	// a closed loopback port: connection refused (a real error value)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dead := ln.Addr().String()
	ln.Close()
	refused := realDialError(t, context.Background(), "tcp", dead)
	// a name that cannot resolve (RFC 6761 .invalid): the resolver's error
	nohost := realDialError(t, context.Background(), "tcp", "nosuchhost.invalid:22")
	// a dial whose context was cancelled
	cctx, cancel := context.WithCancel(context.Background())
	cancel()
	cancelled := realDialError(t, cctx, "tcp", dead)
	// a dial that ran out of time (the dialer's own timeout, as sshlib sets one): the error's shape, os.ErrDeadlineExceeded
	timeout := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 22}, Err: os.ErrDeadlineExceeded}

	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"connection refused", refused, true},
		{"no such host", nohost, true},
		{"i/o timeout", timeout, true},
		{"network unreachable", &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", syscall.ENETUNREACH)}, true},
		{"no route to host", &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", syscall.EHOSTUNREACH)}, true},
		{"wrapped as the mirror does", fmt.Errorf("%s: %w", "/u01/x.trc", refused), true},
		{"wrapped twice, as the engine does", fmt.Errorf("session: %w", fmt.Errorf("%s: %w", "/u01/x.trc", nohost)), true},
		{"a cancelled dial", cancelled, false},
		{"context.Canceled", context.Canceled, false},
		{"wrapped context.Canceled", fmt.Errorf("fetch: %w", context.Canceled), false},
		{"the caller's deadline", context.DeadlineExceeded, false},
		{"a read that timed out after the connection", &net.OpError{Op: "read", Net: "tcp", Err: os.ErrDeadlineExceeded}, false},
		{"a connection reset", &net.OpError{Op: "read", Net: "tcp", Err: os.NewSyscallError("read", syscall.ECONNRESET)}, false},
		{"a failed login", errors.New("ssh 127.0.0.1:22: ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain"), false},
		{"a host key that was not accepted", errors.New("ssh 127.0.0.1:22: ssh: handshake failed: host key not accepted"), false},
		{"a cancelled prompt", errors.New("cancelled"), false},
		{"the file is gone", errors.New("ls /u01/x.trc: file does not exist"), false},
		{"a directory", &NotFileError{Path: "/u01"}, false},
		{"text that only looks like it", errors.New("dial tcp 127.0.0.1:22: connect: connection refused"), false}, // a string, not a net error: not recognised
		{"nil", nil, false},
	} {
		if got := Unreachable(tc.err); got != tc.want {
			t.Errorf("%s: Unreachable(%v) = %v, want %v", tc.name, tc.err, got, tc.want)
		}
	}
}

func TestUnreachableCLI(t *testing.T) {
	// the stderr text of ssh and sftp, as sshcli reports it (the lines joined by " | ")
	for _, tc := range []struct {
		name string
		code int
		text string
		want bool
	}{
		// captured with OpenSSH 10.6 on macOS (ssh and sftp -b -, the runs of sshcli)
		{"sftp: connection refused (captured)", 255, "ssh: connect to host 127.0.0.1 port 1: Connection refused | Connection closed", true},
		{"ssh: connection refused (captured)", 255, "ssh: connect to host 127.0.0.1 port 1: Connection refused", true},
		{"ssh: IPv6 refused (captured)", 255, "ssh: connect to host ::1 port 1: Connection refused", true},
		{"ssh: no such host (captured)", 255, "ssh: Could not resolve hostname nosuchhost.invalid: nodename nor servname provided, or not known", true},
		{"sftp: no such host (captured)", 255, "ssh: Could not resolve hostname nosuchhost.invalid: nodename nor servname provided, or not known | Connection closed", true},
		{"ssh: ConnectTimeout elapsed, macOS (captured)", 255, "ssh: connect to host 192.0.2.1 port 22: Operation timed out", true},
		// the wording of other systems, from OpenSSH's connect() error and the resolver / strerror texts
		{"Linux: timed out", 255, "ssh: connect to host db1 port 2200: Connection timed out", true},
		{"Linux: no route", 255, "ssh: connect to host db1 port 22: No route to host", true},
		{"Linux: network unreachable", 255, "ssh: connect to host db1 port 22: Network is unreachable", true},
		{"host down", 255, "ssh: connect to host db1 port 22: Host is down", true},
		{"Linux: resolver", 255, "ssh: Could not resolve hostname db1: Name or service not known", true},
		{"Linux: no resolver", 255, "ssh: Could not resolve hostname db1: Temporary failure in name resolution", true},
		{"Windows: resolver", 255, "ssh: Could not resolve hostname db1: No such host is known.", true},
		{"a warning first", 255, "Warning: Permanently added 'db1' (ED25519) to the list of known hosts. | ssh: connect to host db1 port 22: Connection refused", true},
		// the host answered, or ssh cannot tell
		{"login refused", 255, "oracle@db1: Permission denied (publickey,password).", false},
		{"host key", 255, "Host key verification failed.", false},
		{"closed by the host", 255, "Connection closed by 10.1.2.3 port 22", false},
		{"reset by the host", 255, "kex_exchange_identification: read: Connection reset by peer", false},
		{"banner timed out (a proxy that is still asking, or a silent host)", 255, "Connection timed out during banner exchange | Connection to UNKNOWN port 65535 timed out", false},
		{"a stale control socket, then a refused login", 255, "Control socket connect(/tmp/mtkprof-ssh-501/abc): Connection refused | oracle@db1: Permission denied (publickey).", false},
		{"a jump host's target refused", 255, "channel 0: open failed: connect failed: Connection refused | stdio forwarding failed | Connection closed by UNKNOWN port 65535", false},
		{"the remote command failed", 1, "ssh: connect to host db1 port 22: Connection refused", false},
		{"the file cannot be read", 3, "mtkprof: cannot read the file", false},
		{"nothing said", 255, "", false},
		{"killed", -1, "", false},
	} {
		err := fmt.Errorf("%s: %w", "/u01/x.trc", &stderrErr{tc.code, tc.text})
		if got := Unreachable(err); got != tc.want {
			t.Errorf("%s: %q (exit %d) = %v, want %v", tc.name, tc.text, tc.code, got, tc.want)
		}
	}
	if UnreachableText("ssh: connect to host db1 port 22: Connection refused") != true || UnreachableText("Permission denied (publickey).") {
		t.Errorf("UnreachableText")
	}
	// stderr is never split by anything but " | ": a line of the remote command's own output is not ssh's
	if strings.Contains(connectFailedRe.String(), "(?m)") {
		t.Errorf("the pattern must anchor at the start of the text or a separator")
	}
}
