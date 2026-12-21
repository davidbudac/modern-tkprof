# Remote traces: SSH and Oracle

How mtkprof reaches traces on other machines: the desktop engine's
connections (`/engine/connections`, `api/engine.openapi.yaml`), the CLI
commands `fetch`, `follow`, `trace` and `ref -db`, and remote files as the
inputs of the commands that read traces and of engine sessions (§ Remote
inputs). User view of the same:
`docs/DESKTOP.md` § Connections. Plan: `docs/PLAN-DESKTOP.md` § 2 "Remote"
and § 6. Two kinds of connection:

- **ssh** (E7): the trace files on the database host, by `ssh` or an SSH
  library. Part 1.
- **db** (E8): an Oracle login, no OS access needed: the trace files through
  the ADR views, the sessions to trace, trace on/off, and the reference
  bundle. Part 2.

Contents: security stance, Part 1 (SSH), Part 2 (Oracle, with the grants),
"Verified on dbmint" (what ran, with numbers), "Open" (what did not), and
"Re-running the lab checks".

## Security stance

Both kinds of connection:

- **No secrets at rest.** Connection definitions carry no password field
  (`POST /engine/connections` rejects unknown fields). Every credential,
  one-time code and host-key confirmation goes through one `Prompter`
  (`internal/remote/prompt.go`): the engine's (`prompt` SSE event, answered
  with `POST /engine/prompts/{id}`), the terminal's (`TerminalPrompter`,
  no echo for secrets) or a test fake.
- Passwords and key passphrases are kept **in engine memory** per
  connection so one run of the app prompts once; `DELETE
  /engine/connections/{id}` or engine exit drops them. One-time codes and
  host-key answers are never cached. Nothing from a prompt is logged.
- A password is never a flag or an environment variable of the CLI; a
  password in a db spec is refused.
- **One login per connection, however the first requests arrive.** The first
  operation on an ssh connection logs in (lib: the dial and handshake; cli: a
  `uname -sr`, which starts the ControlMaster); operations that arrive while it
  runs wait for it (`internal/remote/sshconn`, `login`), so the host-key
  question and the password prompt are asked once, not once per request. When the
  login succeeds the waiting operations go on together, and every later operation
  runs at once (nothing is serialised after the login). When it fails or the user
  cancels the prompt, every waiter gets that one error and no further prompt: the
  next operation after that logs in again. A wrong password is asked again as
  before, by the login itself (two or three prompts in the tests, for all the
  requests that waited together, not that many per request); the cli askpass
  bridge also remembers a cancelled question for the rest of one ssh run, because
  ssh asks a failed askpass up to three times. The answer to the requests of a
  cancelled prompt is 409 `cancelled` on lib and 502 `remote` on cli (the message
  is ssh's own and says the prompt was cancelled).
  Measured by the tests of `internal/engine/prompt_once_test.go` (the picker's
  first requests, concurrent first uses, a cancelled and a wrong password, lib and
  the system ssh): one `hostkey` and one `password` prompt with `state: open`. A
  `prompt` event is also sent with `state: closed` when the question ends, so a
  count of events is not a count of questions. Before this, concurrent first uses of a
  cli connection each started their own ssh (4 parallel listings asked 4 host-key
  questions and 4 password prompts), and a cancelled question was asked again by
  every waiting request (lib 3 prompts for 3 requests; cli 9). Not covered: the login
  after the cli master has expired (`ControlPersist=60`) or after a lib redial when
  the host asks for a one-time code is not gated; two requests that arrive then
  can each ask.

ssh:

- Host keys: unknown keys are a `hostkey` prompt with the SHA256
  fingerprint; `~/.ssh/known_hosts` is appended only on "yes". A key that
  differs from the known one is refused (lib) or handled by ssh's own
  `StrictHostKeyChecking=ask` (cli: it refuses too).
- The only files written are the fetched traces under
  `<cache>/remote/<connection>/<basename>` (0600, directory 0700); the
  copies of remote inputs (§ Remote inputs) under
  `<cache>/remote/<connection or user@host[@port]>/<hash>/<basename>`
  (0600, directories 0700), and the chain parts copied next to them; and, on
  "yes", the known_hosts line. Nothing is written on the host.

db:

- Username/password only, over TCP or TCPS. TCPS verifies the server
  certificate unless `tlsSkipVerify` is set, which encrypts but does not
  authenticate (see "TCPS").
- Read-mostly: the only writes are `DBMS_MONITOR` trace on/off, on the
  session the user names.

## Part 1: SSH

### Transports

`internal/remote/sshconn` picks one per connection (`transport` field):

| transport | what | when |
|---|---|---|
| `cli` | the system `ssh`/`sftp` (`internal/remote/sshcli`) | `auto` with `ssh` on `PATH` (Windows: also `%SystemRoot%\System32\OpenSSH`) |
| `lib` | `golang.org/x/crypto/ssh` + `github.com/pkg/sftp` (`internal/remote/sshlib`) | no ssh binary, forced, or after the askpass failure below |
| `auto` (default) | cli first; the first operation runs `Test`, and if ssh ignored `SSH_ASKPASS` the connection moves to lib for good (`active` in the connection info says which) | |

Both implement `remote.SSH`: `Test` (`uname -sr`), `Ls`, `Diag`, `Fetch`
(from a byte offset, and for at most a length when `FetchOptions.Length` is
set: § Fetch and follow, "Ranged read"), `Follow` (tail -f), `Close`.

#### cli: system binaries and the askpass bridge

The engine spawns ssh with:

```
SSH_ASKPASS=<this mtkprof binary>  SSH_ASKPASS_REQUIRE=force  MTKPROF_ASKPASS=1
MTKPROF_ENGINE=127.0.0.1:<port>  MTKPROF_TOKEN=<engine token>  MTKPROF_PROMPT_CONN=<connection id>
MTKPROF_PROMPT_SPAWN=<id of this ssh run>  MTKPROF_ASKPASS_MARK=<temp file>
DISPLAY=mtkprof:0 (only when unset; OpenSSH < 8.4 needs it to use askpass; -x keeps X11 off)
ssh -o BatchMode=no -o StrictHostKeyChecking=ask [-o User= -o Port=] -o ControlMaster=auto
    -o ControlPath=/tmp/mtkprof-ssh-<uid>/%C -o ControlPersist=60 -x -T -- host "sh -c '...'"
```

in a new session without a controlling terminal (`setsid`; Windows:
`CREATE_NO_WINDOW`), so ssh cannot read the tty and runs the askpass
helper for every question. ssh runs `mtkprof "<prompt text>"`;
`MTKPROF_ASKPASS=1` makes the binary act as the helper whatever its
arguments (`mtkprof askpass "<text>"` is the explicit form). The helper
classifies the text (`remote.ClassifyPrompt`: password, passphrase for
"Enter passphrase for key", otp for "Verification code"/"One-time
password", hostkey for "Are you sure you want to continue connecting" with
the fingerprint, confirm otherwise), posts `{connection, kind, text,
fingerprint, spawn}` to `POST /engine/askpass`, which raises the `prompt`
event and holds the request until the user answers, and prints the answer
(hostkey: `yes`/`no`). Without `MTKPROF_ENGINE` it asks the terminal.

- **Cache per connection, once per run**: a cached password is offered
  once per ssh run (`spawn`); if ssh asks again in the same run the answer
  was wrong, so the user is asked and the cache replaced.
- **Connection sharing** (not on Windows): `ControlMaster=auto` with
  `ControlPersist=60` makes every later ssh/sftp of the connection reuse
  the first authentication: one password or OTP prompt per connection, and
  no handshake per listing. `Close` (connection delete, engine exit) runs
  `ssh -O exit`. The socket directory must be 0700 and short (a Unix socket
  path is at most 104 bytes on macOS); otherwise sharing is off.
- **sftp batch mode**: `sftp -b` adds `-oBatchMode=yes`, which disables
  password prompts; our `-o BatchMode=no` comes first on the command line
  and wins (the first value of an option is used). Verified with OpenSSH 9.6.
- **Cancel** kills ssh's process group (ProxyCommand included; a
  ControlPersist master has its own session and stays for its 60 s).
- **A host that cannot be reached**: ssh and sftp get `-o ConnectTimeout=10`
  unless `ssh -G` (the configuration ssh resolves for the host; nothing is
  connected) shows a `ConnectTimeout` of its own or a `ProxyJump` or
  `ProxyCommand` (behind a proxy the banner wait includes whatever the proxy's
  own ssh is asking). Without it ssh waits for the system's TCP connect
  timeout: against a blackholed address (192.0.2.1) it was still waiting after
  25 s on macOS, and with `ConnectTimeout=3` it failed after 3.0 s (measured
  2026-12-21, OpenSSH 10.6). OpenSSH applies it to the TCP connection and the
  banner exchange, not to questions asked after (`TestConnectTimeoutLeavesPrompts`).
  A negative `Client.ConnectTimeout` leaves ssh's own. lib's dial timeout is 15 s.

OpenSSH takes `~` from the password database, not from `$HOME`: a test or a check by
hand that runs the system ssh against a test server writes that server's key into
the user's real `~/.ssh/known_hosts` whatever `$HOME` is set to (lib does follow
`$HOME`). The engine tests that run the real ssh (`privateSSH` in
`internal/engine/prompt_once_test.go`) put an `ssh` first on `PATH` that adds `-F
/dev/null -o UserKnownHostsFile=<temp> -o GlobalKnownHostsFile=/dev/null`; a
check by hand does the same, or uses `transport: lib` with a scratch `$HOME`.

Tested locally with OpenSSH 9.6 against the in-process test server
(`internal/remote/sshtest`): host-key prompt through the bridge, ssh
writes known_hosts after "yes", password through the bridge, one login for
test + ls + two fetches (multiplexed), wrong password asked
`NumberOfPasswordPrompts` times, follow and fetch.

#### Windows askpass failure

Windows 11's bundled `ssh.exe` is reported to ignore `SSH_ASKPASS`
(Win32-OpenSSH issue #2115). Detection (`sshcli.ErrAskpassIgnored`): ssh
exits non-zero, the askpass helper was never run (it appends to the
`MTKPROF_ASKPASS_MARK` file), and stderr shows that ssh wanted a
credential (`password:`, `passphrase for`, `verification code`, or
`Permission denied (...password...)` / `(...keyboard-interactive...)`).
A plain `Permission denied (publickey)` does not count: no prompt would
have helped. `auto` connections then switch to lib for the rest of the
engine's run (log event "ssh did not use SSH_ASKPASS"). Tested with a fake
ssh that behaves that way; **the real Windows 11 behaviour is unverified**
(see "Open").

#### lib: Go library

Authentication order: the agent (`SSH_AUTH_SOCK`; Windows: the OpenSSH
agent pipe `\\.\pipe\openssh-ssh-agent` opened with `os.OpenFile`, **unverified
on Windows**, see "Open"), identity files (`IdentityFile` from
`~/.ssh/config`, else `id_ed25519`, `id_ecdsa`, `id_rsa`; an encrypted key
is offered by its public half and the passphrase asked only when the
server accepts it, 3 tries), password (3 tries), keyboard-interactive
(password questions share the password cache; other questions are otp
prompts with the server's echo flag). `~/.ssh/config` is read minimally:
`Host` patterns (`*`, `?`, `!`), `HostName` (`%h`), `User`, `Port`,
`IdentityFile` (`~`, `%d %u %h %r %p`); `Match`, `Include`, `ProxyJump`
and the rest are ignored: use the cli transport for those. known_hosts:
`~/.ssh/known_hosts` (hashed entries are read; new entries are written in
plain form); the server is asked for the key types known for the host so a
known host does not trip over another algorithm. Listing is one `ls` on the
host with SFTP `ReadDir` behind it (§ Listing a directory; dotfiles hidden as
in sftp's `ls`), fetch an SFTP read from the offset (concurrent reads),
follow a `Stat` poll every 500 ms.

### Remote commands and shell portability

Every remote command is POSIX sh run as `sh -c '<script>'` (the login
shell may be csh or ksh; scripts are one line because csh rejects a newline
inside quotes), paths single-quoted with the `'\''` escape
(`remote.ShQuote`). Only what AIX, Solaris and Linux all have:

| command | used for | notes |
|---|---|---|
| `tail -c +N -- FILE` | fetch from byte N-1 | POSIX `-c` with `+N`; no size suffixes, no GNU `--bytes` |
| `tail -c +N -f -- FILE & t=$!; cat >/dev/null; kill $t` | follow | POSIX `-f`, never `--follow`/`-F`. sshd only closes its pipes when the client goes, so an idle `tail -f` would stay on the DB host until the file grows; `cat` waits for ssh's stdin to close (we close it to stop, or the connection drops) and kills tail. The test server reports any process that outlives its channel |
| `gzip -1 -c` | compressed fetch | probed once per connection with `command -v gzip >/dev/null 2>&1`; Solaris 10's Bourne `/bin/sh` has no `command`, so the probe fails and the fetch is plain |
| `[ -r F ]`, `[ -d D ]`, `for/do/done`, backquotes | checks, diag | no `$(...)`, no `local`, no arrays (Bourne shell) |
| `uname -sr` | test | |
| `ls -ln --time-style=+%s --quoting-style=literal`, else `ls -ln` | listing | one script, in § Listing a directory. `LC_ALL=C TZ=UTC0`; it runs `ls` inside the directory (`cd`), without `-a` |
| `dd if=F bs=B skip=K count=M 2>/dev/null` | ranged read (`FetchOptions.Length`; the peek's head and tail) | `skip` counts blocks of `bs`; `iseek=` replaces it on SunOS (`case \`uname -s\``): its man page says `skip=` "can be incredibly slow" on a disk file because it reads through, `iseek=` seeks. AIX's man page lists `skip=` only, so AIX uses it. Block size 512 for a range under 16 KiB, 4096 under 8 MiB, 64 KiB beyond; the bytes of the first block before the range and of the last after it are dropped by the client (`rangeWriter`), so at most one block is read over at each end. No gzip, no `tail`/`head -c` in a pipe (a pipe closed early leaves a process behind on the host). The `[ -r F ]` guard stays; a failed `dd` prints `mtkprof: cannot read the file`, exit 3 |

`Diag` (`remote.DiagScript`): `$ORACLE_BASE/diag/rdbms/*/*/trace` (rarely
set in a non-interactive ssh session), then for every home in
`/etc/oratab` or `/var/opt/oracle/oratab` (Solaris) the trace directories
under its ORACLE_BASE (`$ORACLE_HOME/bin/orabase`, else the home cut at
`/product/`), then `/u01/app/oracle/diag/rdbms/*/*/trace`; existing
directories only, duplicates removed. The cli transport's SFTP listing (the
fallback) uses sftp's client-side `ls -ln` format (`sshcli.ParseLs`), the same
whatever the server's OS.

Checked: GNU coreutils/dash locally (tests run the scripts with the local
`sh`, `sh -n` parses `DiagScript`) and the lab's Linux host. AIX and Solaris
syntax: read from the man pages, not run ("Open"). A Windows OpenSSH server is not supported by the cli scripts (the SFTP
listing and fetch of lib would work; diag and follow would not).

### Listing a directory

`Ls` (the remote picker, the peek, `remote.Stat`, remote inputs) runs one `ls`
on the host and reads its output, on both transports. SFTP is the fallback.
SFTP lists a big directory slowly. On dbmint the trace directory (8,661
entries) took 16 s with plain `sftp` and 19 s through the engine, and `ssh ...
ls -ln` took 1.7 s. Measured again for this change (8,376 entries, the build
before it) the engine took 7.7 to 9.7 s; why the first figures were higher is
not established.

The script and the parser are shared (`internal/remote/lscmd.go`: `LsScript`,
`ParseLsOutput`, `Lister`). A transport supplies one function, "run this
command, give me stdout, the exit status and, on failure, what failed"
(`sshcli.runListing`, `sshlib.runListing`), and its SFTP listing (the code that
was `Ls` before, unchanged).

Variants, tried in this order; the one that worked is remembered per client
(as `hasGzip` is):

| variant | command | mtime |
|---|---|---|
| GNU | `ls -ln --time-style=+%s --quoting-style=literal` | epoch seconds |
| POSIX | `ls -ln` (flags every `ls` has: AIX, Solaris, HP-UX, the BSDs, macOS) | `Oct 25 09:11` for the last six months, `Mar  5  2023` before that and for the future: minutes, days |
| SFTP | what `Ls` did before | lib: seconds; cli: minutes, days (`sftp`'s own `ls -ln`) |

The script runs as `sh -c '<one line>'` (`remote.ShCommand`, so a csh login
shell and a path with spaces or quotes work), with `LC_ALL=C` and `TZ=UTC0`
and `TIME_STYLE` and `QUOTING_STYLE` unset. It tries the GNU flags on `/`
inside the same run (one round trip) and takes the POSIX ones if `ls` refuses
them; once the style is known the probe is left out. Output:

```
mtkprof-ls <dir|file|missing|denied> <gnu|posix>
<the ls output>
mtkprof-ls-end <exit status of ls> <names counted by ls -1q | wc -l>
```

The parser reads between the two lines only, so a login banner, an empty
directory and an output cut short are told apart from a listing.

What happens when:

| situation | result |
|---|---|
| the host refuses the command (sshd fails the exec request: `ForceCommand internal-sftp`, no commands for this user), or the script printed no header (restricted shell, Windows sshd, no `ls`, status 126 or 127) | SFTP. "No commands" is remembered once SFTP has worked, so the next listing goes straight to SFTP |
| `ls` does not know the GNU flags | POSIX, remembered |
| output the parser cannot read (an `ls` that ignores `--time-style`, garbage, a name with a newline, a link that leads nowhere named as the file) | SFTP for this directory only; nothing is remembered. A count that disagrees is run once more first (below) |
| the directory is not there, or not readable | the error SFTP gave, in the shape of the transport (cli: `ssh ls: exit 1: Can't ls: "P" not found` and `... remote readdir("P/"): Permission denied`; lib: `ls P: file does not exist`, `ls P: permission denied`); the engine says 502 `remote`. No SFTP attempt and nothing is remembered, so a typo does not demote the client or run the other variants |
| the connection fails (a cancelled prompt, an unreachable host, a refused login, ssh exit 255 with a message, a dropped lib connection, a cancelled request) | that error as it is (`classify.go`, `unreachable.go`), no SFTP attempt: it would only repeat it |
| the listing is larger than `remote.MaxListing` (64 MB, about 500,000 entries) | the error `ls: the listing is larger than 64 MB`; never a cut-short listing |

Detecting a refused command: lib sees the exec request fail and asks the
connection for a keepalive; if it answers, the host refuses commands, else the
original error is returned. cli: OpenSSH exits 255 and prints `exec request
failed on channel 0` without ControlMaster and nothing at all with it (the
default here), so exit 255 with an empty stderr (or that text, and not one of
`UnreachableText`'s) means refused.

The entries are the ones SFTP gave (tests compare them on both transports):

- Dotfiles are not listed, `.` and `..` and the `total` line are skipped,
  names may contain spaces; `Name` is the base name, `Path` is
  `path.Join(p, name)`, absolute when `p` is.
- A symbolic link is an entry with `Link` true and mode `l...`; `Dir` is false
  (not followed). The ` -> target` is cut by the target's length from the size
  field, so a plain name that contains ` -> ` survives.
- `p` a link to a directory lists the target (the script `cd`s into it); `p` a
  file, or a link to one, is one entry with the target's size and time, `Path`
  = `p` as given (callers rely on that).
- A relative path gets `./` in front. `~` is not expanded, as in today's sftp
  on the lab.
- A name with a newline cannot be told from two lines of output. The script
  counts the names with `ls -1q | wc -l` and the parser compares the count
  with the entries it read; a difference (also a name made to look like a
  line) sends this one directory through SFTP. `ls -q` is not used for the
  listing itself: in the C locale it would turn UTF-8 names into `?`. The two
  passes are not atomic, and a busy directory changes between them (a trace
  file created): so a disagreeing count is run once more, and only a second
  disagreement goes to SFTP. Measured with the local `ls`, 8,000 entries, a
  file created or removed every 50 ms: 3 of 100 runs disagreed once, so about
  1 in 1,000 would fall back to SFTP.
- GNU's `-?????????` lines (an entry that vanished while `ls` ran) are
  skipped; device files (`1, 3` instead of a size) are read.

Mtime precision: GNU seconds, POSIX minutes (days past six months), both read
as UTC. On lib that is the same as SFTP's seconds when the host's `ls` is
GNU's, and less on any other host. On cli it is more than before (sftp's text:
minutes and days, in the client's zone), now in UTC. Nothing persisted
compares a listing's time: `RemoteModified` in `.mtkprof-complete` is written
and never compared (`mirror.go`), the peek's summary key (path, size, time) and
the listing cache (20 s) are in memory per connection. So a precision change
invalidates no copy and breaks no offline open. Two small consequences: lib's
entries now come in `ls`'s name order, not the server's (`ChainFile` sorts
stably by time, so equal times follow the name order), and cli's modification
times of old files are midnight UTC, not midnight of the client's zone.

`MTKPROF_REMOTE_LS=sftp` (never run the command) and `=posix` (skip the GNU
flags) are for diagnosing and for timing the variants against each other.

While testing this, `sshcli`'s `limitBuffer` turned out never to stop at its
limit (it embedded `bytes.Buffer`, so `io.Copy` used its `ReadFrom`); it does
now: output of a command over 4 MB and an sftp batch over 64 MB are errors.

### Fetch and follow

- Fetch writes `<cache>/remote/<connection>/<basename>` (engine) or
  `-o dir` (CLI). Resume: a local file shorter than the remote one is
  continued at its size (`tail -c +<size+1>`, or an SFTP read from that
  offset); a longer one means the remote file was replaced or rotated and
  is fetched again from 0. Resume does not compare content: a remote file
  replaced by a longer different one would be appended to wrongly (rare
  for traces, which only grow).
- Ranged read (`FetchOptions.Length`, used by the peek, § Peeking at remote
  files): at most `Length` bytes from `From`; fewer when the file ends first;
  nothing when `From` is at or past the end. lib reads with SFTP `ReadAt` in
  chunks of at most 256 KiB (pkg/sftp asks the server for exactly the length
  of each read, in 32 KiB packets, so nothing beyond the range is requested);
  cli runs the `dd` of § Remote commands through the same ControlMaster. Both
  are proved by counting the bytes the test server saw
  (`sshtest.ProveRanges`, `Server.Traffic`) on `io_waits.trc` (1.6 MB) and a
  118 MB trace: the bytes are equal to the file's at non-aligned offsets, at
  the end of the file, past its end and at its end, and the wire carries the
  range plus a small overhead, never the file (the test fails for more than
  the range + 1/8 + 4 KiB beyond what a one-byte read costs). Beyond a one-byte
  read, a 64 KiB head cost 65,764 bytes on lib (+0.4 %) and 65,068 on cli
  (multiplexed); a 64 KiB tail 65,764 and 65,556-67,720; a read of 700 bytes
  704 and 576; an unaligned 20 KiB 20,480 (lib) and 24,128 (cli, block
  overshoot). A cli read costs one more login (about 7 KB) when ssh runs
  without ControlMaster (`NoMultiplex`, Windows). Run with OpenSSH 10.6 on
  macOS; the lib run needs no ssh. AIX and Solaris: the `dd` options are read
  from the man pages, not run.
- Follow: the engine job appends to the same local file, reopening the
  stream at the local size after a drop (1 s, 2 s, …; 5 failures in a row
  end the job), and a live session parses the mirror as it grows
  (`docs/ARCHITECTURE.md` § Engine mode, "Live sessions"); `mirrorOnly`
  keeps the plain mirror. When the trace continues in another file (`***
  TRACE CONTINUES IN FILE x ***`, a changed `tracefile_identifier`), the
  session starts a follow job for the file of that name in the same remote
  directory (waiting until the host has it), stops the first job (its
  `tail` ends with the stream) and parses on into the second mirror. A
  followed file that starts with `*** TRACE CONTINUED FROM FILE x ***` is
  read after x: before the tail starts, the session finds x on the host
  (the path in the marker, that name in the followed file's directory,
  else the newest `*.trc` files there, at most 64, whose `Trace file`
  header names it), fetches it once (no job, resumed like a fetch) next to
  the mirror under its remote name, and does the same for the files x
  continues; the snapshots list the files head to tail. One not found is
  logged and left out.

### Remote inputs

A trace file on an ssh host is an input like a local one: the commands that
read traces take it as an argument, and an engine session opens it with
`remote`. Both copy it first (the same resumed copy as a fetch) and read the
copy, so the parser, the line index, the spill and the cache identity stay
as they are. Nothing is parsed over the wire; for a growing file use
`follow`.

**Grammar (CLI)** (`remote.ParseFileSpec`, `internal/remote/filespec.go`).
An argument is a remote file when it is `user@host[:port]:/abs/path` (an IPv6
host in brackets: `u@[::1]:2200:/x.trc`) or `ssh://user@host[:port]/abs/path`
(the path percent-decoded; a password, `?` or `#` in the URL is an error).
The user and an absolute path are required, so `C:/x.trc`, `dir/a@b:c`, and
the target alone (`oracle@dbhost:2200`, as `fetch` and `follow` take it) are
not remote files. An argument that exists as a local file is local, whatever
it looks like. An argument that has the form but cannot be used (a bad port,
a relative path in the URL) is an error, not a local file.

**Commands.** Wired through `buildModel`, so every command that builds a
model takes remote files: `report`, `html`, `json`, `export`, `serve` (also
`-aggregate`, `-spill`, `-slice`), `pivot`, `brief`, `plan`, `refscript`,
`ref -db`, `mtkprof <trace...>`. `compare` (and `html|json|serve -compare`)
and `lint` call the resolver themselves; `compare` makes one connection for
both files. Not wired: `mcp` (its stdin is the protocol and cannot answer an
ssh prompt) and `open` (it hands local paths to the desktop app, which has
its own Connections view): both refuse a remote file and say to `fetch`
first. `fetch` and `follow` keep taking the target and the path apart; given
one argument in the file form they print the command that works. `trace` and the
`-db` forms are Oracle connections, not files.

**Where the copy goes.** `<cache>/remote/<target>/<hash>/<basename>`.
`<cache>` is `$MTKPROF_CACHE` if set, else `<user cache dir>/mtkprof` (the
engine's `-cache` and `engine cache -cache` default to the same). In the CLI
`<target>` is `user@host[@port]` with every character outside
`A-Za-z0-9._-` replaced by `_` and the host in lower case (no colon: Windows
file names); in the engine it is the connection id (which has no `@`, so the
two never share a folder). `<hash>` is the first 12 hex digits of the sha256
of the remote directory (cleaned): two files of one name in two directories
of a host get two copies (resume works by size, so one shared copy would
append one trace to the other). The base name must be a plain file name (not
`.`, `..`, nor holding `\` or `:`). The plain `fetch` job keeps
`<cache>/remote/<connection>/<basename>`.

**Resume.** The one of `fetch`: an equal size is a no-op, a shorter copy is
continued, a longer one is fetched again. Content is not compared, so a
remote file replaced by a different file of the same size is not noticed
(the same exposure as `fetch`, and traces only grow). Two `mtkprof`
processes opening the same remote file at the same time are not
coordinated; the engine serialises the writers of one copy within its
process.

**One connection per target, prompts, progress.** The files of one target
are copied over one connection, closed when they are copied. Prompts go to
the terminal (one line of stdin per question when stdin is a pipe),
`-transport auto|cli|lib` is the one of `fetch`. On stderr, never stdout:
`mtkprof: oracle@host:/path/x.trc -> /…/x.trc` per file copied (a no-op
copy too) and, only when stderr is a terminal, the progress. Ctrl-C stops
the copy and says to run again; the partial copy stays and is resumed.

**What is shown.** Outputs named after the input (`outBase`, `defaultOut`,
`compare`'s default page, `ref`'s default `.ref`) use the remote base name
and land in the current directory, never in the cache. The text report prints
the base names and the header's names, already the same. The document
(`json`, `html`, `serve`) shows `file.path` and `file.files[].path` as the
remote name (`report.DocOptions.DisplayPaths`, the CLI's); the model keeps
the path of the copy, which the line index and the 10053 and diag readers
open. The `parsed` and `serving` lines name the remote file.

**Siblings (chain parts).** A trace that continues in another file is read
with it (`model.FindContinuation`: the path in the marker, that name next to
the file, else a sibling whose header names it). The copy has no siblings, so
`inputs.FetchChain` (`internal/remote/inputs`) finds, for every copied file
and every part found, the file its `TRACE CONTINUES IN FILE` and `TRACE
CONTINUED FROM FILE` markers name, on the host, the way the local lookup does
(the path in the marker, that name in the file's directory, else the newest
`*.trc` files there, at most 64, whose `Trace file` header names it), and
copies it next to the copy under its remote name, at most 64 parts. A marker
that names one of the inputs needs nothing. Only a part in the same remote
directory as the file that names it is copied; a part that is not found, is
in another directory (name it as an input), or cannot be copied is one note
(stderr `mtkprof: note: …`; in a session, a `Diag.Notes` entry) and the trace
is read without it. `-no-follow` copies none. PX slave traces (P000…) attach
only among the inputs, so each must be named; they are not looked for on the
host.

**What is refused.** A remote directory (`remote.Stat` says so): `<user@host:/path>
is a directory, not a trace file: name the trace files (a remote directory or
pattern is not expanded)`. No remote glob or
directory expansion in this version. A compressed file (`.gz`, `.zip`): it is
not read on the host, so it is refused with the two commands that work
(`mtkprof fetch <target> <path> -o dir`, then `mtkprof report dir/<file>`), and
the desktop does the two for you (below, "A compressed file"). A file inside an
archive on the host, `user@host:/dir/x.zip/a.trc`: refused, naming the archive:
`user@host:/dir/x.zip/a.trc is inside the archive user@host:/dir/x.zip, and an
archive is not opened from a host: fetch the archive and open the file in the
copy: mtkprof fetch <target> /dir/x.zip -o dir, then mtkprof report
dir/x.zip/a.trc`. The CLI prints exactly those commands (the local form
`dir/x.zip/a.trc` opens a member of a zip, DESIGN § Compressed traces), and the
test runs them as printed. The host decides what a path is: for every proper
ancestor of the path whose name ends in `.zip` (outermost first) one listing of
that path is asked (`remote.StatInput`); if it names a file the path goes
through an archive and is refused, if it is a directory (a real directory that
happens to be called `x.zip`) the path is an ordinary one and opens, and a
failure of the listing is returned as it is (a missing file below a real
directory `x.zip` is "no such file", not an archive error). A path with no `.zip`
ancestor costs no extra listing. The engine refuses the same way: `POST
/engine/sessions` with `remote` is accepted (the host is asked in the job) and the
session fails with the archive named; `POST /engine/connections/{id}/fetch` fails
its job the same way. `-follow` of a remote input is not a
flag of any trace command (`follow -serve` is the live view).

**A compressed file.** `POST /engine/connections/{id}/fetch` copies it whole
under `<cache>/remote/<connection>/<basename>` (no gzip in transit: it is
compressed already; resumes by size), and the desktop opens that copy as a
local tab when the job is done (docs/DESKTOP.md, "Compressed files on a
host"). The tab is local: it does not follow the host and does not remember
the connection. Two paths with the same base name cannot be fetched together
(`two paths named X`, 400), and a copy of the same name from another directory
is taken for the file already there when the size is the same (a copy resumes by
size and the fetch route keeps no marker): delete the copy under
`remote/<connection>/` first. A compressed copy that was cancelled and whose archive
was then written anew longer can resume into a file that does not unpack; delete it
the same way. A failed or cancelled fetch opens nothing.

**Engine.** `POST /engine/sessions` takes `remote: {connection}`: the
`paths` are absolute paths on that ssh connection (all of them, or none
remote). 400 for a db connection, an unknown connection, a relative path,
more than 100 paths, a duplicate path, `options.follow` (the message names
`POST /engine/connections/{id}/follow`), and a 10053 or diag view with more
than one path. The open is one job: phase `fetch` (unit `bytes`, `done` and
`total` over all files; `connection` set) and then the usual `open`, `parse`,
`index`. `DELETE /engine/jobs/{id}` cancels in the fetch too and leaves the
partial copy; a fetch error fails the session with the remote path in the
message. The copies are `<cache>/remote/<connection>/<hash>/<basename>`
(the same rule; `localPaths` of the job lists them, chain parts after the
named files). `SessionInfo.paths` are the copies; `SessionInfo.remote`
(`{connection, paths}`, the remote paths in request order, and when the host
was away `offline`, `copiedAt`, `offlineError`: "When the host is away")
says where they came from and is not part of any cache structure: the cache identity is the
content identity of the local files, so a remote open of a file already
indexed is a hit. Two opens of one remote file at once: the second waits for
the first's copy (a per-copy lock in the server), then finds it complete.
A session that is still fetching counts as a job of the connection: `PUT
/engine/connections/{id}` is refused (409) and `DELETE` cancels it. Once the
copy exists the session no longer needs the connection, so deleting the
connection leaves a ready session working.

The document of a remote session shows the remote name, as the CLI's does:
the engine builds a document for every open (`docOptions`, also the report
and compare routes), not once for the cache, so after the fetch it keeps
`copy -> user@host[:port]:/path` (`Session.display`, set from the connection's
definition) and passes it as `report.DocOptions.DisplayPaths`. `file.path`
and `file.files[].path` of the document, the JSON and HTML reports and a
comparison read `oracle@dbhost:2200:/u01/.../a.trc`, the base names stay, and
the cache's copy never appears in them. `SessionInfo.paths` stay the copies.
Nothing persisted changed, so there is no cache-format bump.

**Desktop.** The app opens remote files through `POST /engine/sessions` with
`remote` (docs/DESKTOP.md § Opening traces): *Open from ssh host…* on the open
screen, *Open* on the Connections page, and `user@host:/path` lines in the
paths box. A trace set stored by the app (`workspace.json`: open tabs and
Recent) has an optional `remote: {connection}` (the connection id), and
its `paths` are then paths on that host; the field is part of the set's
identity, so the same paths on two connections, or on one and on this
computer, are different sets, and a file written before it existed loads
unchanged. Opening registers the connection on the engine first, every time
(a first open, Recent, a restore at start, a new engine), then posts the
open; a connection that no longer exists fails the tab with a plain message.
The session's files, identity and kind are known only after the copy, so the
tab reads the session again before it loads the document. The progress is the
job's `fetch` phase (bytes of all the files). A prompt during the open is the
same prompt as anywhere else. The CLI connects as the argument says; the app
needs a saved connection, matched by user, host and port (a port left out is 22).

**When the host is away.** A copy that was cancelled or broken halfway looks
like a complete one (resume compares sizes only), so an open that has no host
to ask reads a copy only when the copy says it was complete.

- *The marker.* `<copy>.mtkprof-complete` next to the copy (`internal/remote/copymark.go`):
  JSON `{version, size, remoteSize, remoteModified, copiedAt}`, mode 0600,
  written once the copy has the size the host listed (or more: the file grew
  while it was copied) and its data is synced, by write-then-rename. It is
  removed before the copy is written to again, so a crash in the middle of a
  resume never leaves a marker over a partial file, and it counts only while
  the copy's size is the size it records. Engine opens and the CLI's file
  arguments write it, and so do the chain parts copied with a file; the fetch
  job (`POST /engine/connections/{id}/fetch`, `mtkprof fetch`) copies without
  one. A copy made before this existed has none and is not read offline; the
  next online open of it (equal size: nothing is transferred) writes one, dated
  by the file's modification time. The name does not end in `.trc`, so no
  reader of a trace directory takes it for a trace, and a remote file named
  `*.mtkprof-complete` is not copied.
- *When it applies.* Only when the host could not be reached at all: the name
  did not resolve, the connection was refused or timed out, no route, network
  unreachable (`remote.Unreachable`, `internal/remote/unreachable.go`, with a table
  test of the messages of both transports). lib: the error of the dial
  (`*net.OpError` with Op `dial`, `*net.DNSError`). cli: ssh's exit status 255
  with its own `ssh: connect to host H port N: <reason>` or `ssh: Could not
  resolve hostname` line. Not: a failed login, a host key that was not
  accepted, a banner or key exchange that timed out, a closed connection, a
  stale ControlMaster socket, a file or directory that is gone, a cancelled
  prompt, job or Ctrl-C. When in doubt an error is not "unreachable".
  `auto` is not fooled either: the unreachable text is not the askpass failure
  that switches a connection to lib. Learning that takes up to 10 s (cli's
  ConnectTimeout) or 15 s (lib's dial).
- *All or nothing.* Every file of the open needs a valid marker; otherwise the
  open fails with the connection error and the files that have no complete copy
  (`remote.NoCopyError`: `<error> (the host cannot be reached, and there is no
  complete copy here of <path>, ...)`). Chain parts found next to the copies are
  used as they are, the host is not asked for more: a part without a marker is
  read all the same with a note; a marker's file that is not there is a note.
  The session's identity and cache entry are those of the same bytes opened
  online (the origin is metadata, not part of any cache structure), so an
  offline open of a copy already indexed is a cache hit.
- *Saying so.* `SessionInfo.remote.offline: true`, `copiedAt` (the oldest copy
  of the set, UTC) and `offlineError` (additive, optional: protocol 1 and the
  cache formats are unchanged); the job's phase `offline` with `<user@host> is
  unreachable; reading the copy made <time>`; a session note (`... this is the
  copy made <time>, not what the host has now.`). CLI: one stderr line per
  file, `mtkprof: <user@host[:port]> is unreachable (<error>); reading the copy
  of <YYYY-MM-DD HH:MM>: <the copy>`, and the exit status is the command's
  (0). The desktop: docs/DESKTOP.md § Open screen, "A copy because the host is
  away".
- *Not covered.* The fetch route and `mtkprof fetch` and `follow` need the
  host; a reachable host that fails in any other way fails the open as before.

**Lifetime of the copies.** Nothing removes them: the copies under `remote/`
(the CLI's, the engine's opens and the fetch jobs') and their markers are
outside the index cache's size limit, and `DELETE /engine/cache`, the desktop's
*Wipe cache* and `mtkprof engine cache wipe` leave them (read in the code,
2026-12-21). Delete the `remote/` folder by hand. Opening a remote file again
asks the host for its size first: a copy of the same size is not transferred
again; with the host unreachable the complete copy is read (above), else the
open fails and the copy stays.

### Peeking at remote files

The picker of a remote directory shows what is in each trace file (traced from,
to, for how long, sessions, kind), like the local folder picker does, without
copying the files: `POST /engine/connections/{id}/peek {paths}` (ssh
connections; 400 for a db one) answers with the summaries of `POST /engine/peek`
(`TracePeek`) plus `partial`. Only the ends of a large file are read.

- *What is read* (`internal/peek/capped.go`, `peek.DefaultCaps`): a file of at
  most 128 KiB (head 64 KiB + tail 64 KiB) with one ranged read of all of it;
  the summary is then the same as `peek.File` gives on the local copy (tested on
  every fixture, `partial` absent). A larger file: the first 64 KiB (cut at the
  last newline) and the last 64 KiB (from the first newline), two ranged reads
  (§ Fetch and follow), `partial: true`. Kind, the prologue (trace file name,
  version, instance, node, process), the first session and the start come from the head; the end
  and the elapsed time from the tail (the last `tim=`, for a 10053 or dump
  file the last timestamp marker in it); the session count and the dump counts
  are those of the head, so lower bounds. A `kind` that is empty on a partial
  summary means "not seen" (a SQL trace whose first record lies past the head
  reads as `sqlTrace: false`), not "no SQL trace": the picker does not tag it.
- *A compressed file* is not unpacked on the host. The answer has `compressed:
  true` and `size` is the compressed file's. An `x.trc.gz` (the name ends in
  `.trc.gz`, in either case) is read with one ranged read of its first 64 KiB
  (`peek.CappedGzip`, whatever its size) and unpacked there: kind, prologue, first
  session and start are those of the first 64 KiB of the trace, `partial: true`, and no `end` or
  `elapsedUs` (the end of a gzip stream is not reachable without reading it). A
  gzipped file of at most 64 KiB compressed that unpacks to at most 64 KiB is
  read whole, and the summary is the unpacked file's (tested on every fixture). A
  `.trc.gz` that is not gzip data is that file's `error` (`not a gzip file`).
  Any other `.gz` (`alert.log.gz`) and every `.zip` has the listing facts only: no
  read, no error, no kind, `compressed: true`; the picker does not ask for them
  (`peekable` is `.trc` and `.trc.gz`). Measured through the route (loopback, lib, the
  listing and login not counted): `io_waits.trc.gz`, 95 KB compressed (1.6 MB
  unpacked), 66,184 bytes on the wire; a `.zip`, none.
- *How much is enough*, measured on the 131 fixtures of `testdata/traces`,
  `testdata/opt` and `testdata/diag` (70 of them are larger than 128 KiB, so
  partial at the defaults; a scratch harness comparing `Capped` with `File`,
  2026-12-21; End and Elapsed compared within 5 ms because the tail anchors the
  time on a different line):

  | kind (files over 128 KiB) | head for kind, prologue, first session, start | tail for end and elapsed | head for the dump count |
  |---|---|---|---|
  | 10046 (23) | 1 KiB: 1, 2 KiB: 22 | 1 KiB: all 23 | 1 KiB: all |
  | 10053 (29) | 1 KiB: 19, 2 KiB: 10 | 1 KiB: 11, 64 KiB: 14, more: 4 | 2 KiB: 8, more than 64 KiB: 21 |
  | 10046 + 10053 (10) | 2 KiB: 3, 4 KiB: 7 | 1 KiB: 5, 2 KiB: 1, 16 KiB: 4 | 2 KiB: 3, 4 KiB: 6, more: 1 |
  | diagnostic dumps (8) | 2 KiB: 8 | 1 KiB: 3, more than 64 KiB: 5 | 1 KiB: all |

  So 4 KiB of head is enough for everything but counts; 64 KiB of tail is
  enough for the end time of all 10046 and all but 4 of the 10053 files and
  all of the interleaved ones, and a diagnostic dump file often has no
  timestamp in its tail at all (its end is then missing or approximate: the
  picker's `partial` tag and tooltips say the end may be missing). The session
  count equals the full read's on all 70; the number of optimizer dumps does not
  for 21 of the 29 10053 files. The defaults are generous on purpose (a head of 4 KiB would do for the
  prologue), so that the counts and the 10053 end times are right more often;
  the price is the 128 KB a large file costs.
- *Wire cost* (loopback, in-process test server, this laptop, 2026-12-21, through the
  route; the logins and the listing are not in the numbers): a large file
  costs 132.4 KB on lib and 135.6 KB on cli (OpenSSH 10.6) whatever its size
  (`io_waits.trc` 1.6 MB, a 310 KB 10053 file, a 118 MB trace); a 7.8 KB file
  read whole 8.3 KB (lib) and 8.7 KB (cli); asked again, nothing (the cache,
  below). Wall time on loopback: 0.9-1.8 ms per file on lib, 28 ms per file on
  cli (each of the two reads runs a `dd` on the host); a screen of 12 large
  files asked 4 per request and 2 requests at a time took 4 ms on lib and
  about 90-100 ms on cli. Loopback hides the network: the bytes are what scales
  with a slow link (130 KB is about 1.3 s at 100 KB/s).
- *The route* (`internal/engine/peek_remote.go`): at most 64 absolute paths a
  request (400 otherwise); one `Ls` per directory gives each file's size and
  time (kept 20 s, 8 directories; `GET .../ls` feeds the same listing); a
  summary is kept per connection by path, size and modification time (5,000
  of them) and a changed file is read again; errors are not kept. At most four
  reads at once on a connection, whatever the number of requests. The reads end
  with the request (an aborted request cancels them, the `dd` goes with its
  channel). A file that is a directory, a link (not followed), gone from the
  listing or cannot be read is that file's `error` in an answer that is 200;
  a failure of the connection (a cancelled prompt: 409 `cancelled`; a refused
  login, a host key that was not accepted, a host that cannot be reached, a
  failed handshake: 502 `remote`) fails the request, so a screen of rows is one
  error and at most one prompt.
- *Where it is used*: the remote picker and the Connections page's listing
  (docs/DESKTOP.md § Open screen, "Remote picker columns"). The CLI has no use
  for it.

### Measurements (loopback, in-process server, this laptop)

| path | 64 MB trace-like file |
|---|---|
| cli: OpenSSH 9.6 `tail \| gzip -1` | ~320 MB/s |
| cli: OpenSSH 9.6 `tail` | ~330 MB/s |
| lib: x/crypto + pkg/sftp | ~600 MB/s |

Loopback hides the network; on a LAN or VPN, `gzip -1` cuts trace bytes
~5–10× and the network is the limit. Follow latency: cli ≈ the host's
`tail -f` (inotify on Linux: immediate); lib ≤ the 500 ms poll. Numbers
from the real lab VM: "Verified on dbmint".

### CLI

```
mtkprof report oracle@dbmint:2200:/u01/.../cdb1_ora_4711.trc   # a remote file as an input (§ Remote inputs)
mtkprof fetch  oracle@dbmint:2200 /u01/app/oracle/diag/rdbms/cdb1/cdb1/trace/cdb1_ora_4711.trc -o traces/
mtkprof follow oracle@dbmint:2200 /u01/.../cdb1_ora_4711.trc -o live.trc     # Ctrl-C stops; rerun resumes
mtkprof follow oracle@dbmint:2200 /u01/.../cdb1_ora_4711.trc | less           # to stdout
mtkprof follow oracle@dbmint:2200 /u01/.../cdb1_ora_4711.trc -serve            # live report at http://127.0.0.1:8046/
```

`follow -serve[=ADDR]` (default `127.0.0.1:8046`) runs the engine's live
session in-process (`engine.FollowRemote`, `SessionHandler`): the follow job
mirrors the file (`-o file`, else a temporary directory removed at exit),
the session parses the mirror and serves its snapshots at `/api/*`, the
same routes and answers as `/s/{id}/` of the engine (GET and HEAD only, so
no reference bundle upload; CORS open for reads like `serve`'s
`/api/doc`), the UI at `/`. `X-Rev` and `api/doc?rev=` as in the engine.
`-batch-ms` sets the batch, `-bind-values`/`-redact-salt` as for `serve`.
A chain (`TRACE CONTINUES IN FILE x`) is mirrored next to the first file
under the remote names and followed; the files a `TRACE CONTINUED FROM`
file continues are fetched there first. The page follows the snapshots by
itself (one `api/doc?rev=` long poll, a "live · rev N · updated" badge
with pause/resume in the top bar; ARCHITECTURE "Live sessions"). Ctrl-C
closes the listener, cancels the follow (the remote `tail` ends with the
stream) and removes the spill.

Prompts go to the terminal (`/dev/tty`, `CONIN$`); with the cli transport
the CLI starts an in-process askpass bridge on 127.0.0.1 so ssh's prompts
reach the same terminal. `-transport lib` forces the Go library.

## Part 2: Oracle connections (`internal/remote/db`)

A db connection reaches what SSH cannot when there is no OS login on the
database host. Driver: pure-Go `github.com/sijms/go-ora/v2` (v2.9.0) over
`database/sql`, behind `db.Driver` / `db.Conn` so it can be swapped.
Username/password over TCP or TCPS only: no sysdba, wallet, Kerberos or OS
authentication in v1.

### Commands

`<db-spec>` is `user@host[:port]/service` (Easy Connect; port 1521 when
omitted; IPv6 as `[::1]:1521`). A password in the spec (`user/pw@…`,
`user:pw@…`) is refused. The password is prompted on the terminal (`remote.TerminalPrompter`; one
line of stdin when stdin is a pipe), never a flag or an environment
variable, and lives only in the open connection.

```
mtkprof trace <db-spec> -diag                         version, ADR home, trace dir, own trace file
mtkprof trace <db-spec> -sessions [-json]             V$SESSION (type USER); "(this)" marks mtkprof's own
mtkprof trace <db-spec> -files [-sid S -serial N] [-since 2h] [-json]
mtkprof trace <db-spec> -sid S -serial N -on [-waits=true] [-binds=true] [-plan-stat all_executions]
mtkprof trace <db-spec> -sid S -serial N -off
mtkprof fetch -db <db-spec> -name cdb1_ora_4242.trc [-adr-home H] [-o file] [-resume]
mtkprof ref   -db <db-spec> <trace...> [-o dir] [-lite]
```

All take `-tcps` and `-tls-skip-verify`. `trace -on` prints the session's
trace file and the `fetch` / `-off` command lines to use next. `ref -db`
builds the model, runs the queries `refscript` would print, writes the bundle
to `<trace>.ref/` (or `-o`), applies it and prints the `report -ref` line.
`mtkprof fetch` with `-db` anywhere on the line is `fetch -db`.

### Privileges

| What | Needs |
|---|---|
| connect | `CREATE SESSION` |
| `-diag` | `SELECT` on `V$DIAG_INFO`; version: `V$INSTANCE` (else the public `V$VERSION` banner) |
| `-sessions` | `SELECT` on `V$SESSION`, `V$PROCESS` |
| `-files`, `fetch -db` | `SELECT` on `V$DIAG_TRACE_FILE`, `V$DIAG_TRACE_FILE_CONTENTS` (12.2+), `V$PROCESS`, `V$SESSION`. Without `V$DIAG_TRACE_FILE` (ORA-00942) `-files` lists `V$PROCESS.TRACEFILE` of live sessions instead (marked `fromProcess`; usable for an SSH fetch) |
| `trace -on/-off` | `EXECUTE` on `DBMS_MONITOR` |
| own-session trace (`MyTrace`, tests) | `DBMS_SESSION` (granted to PUBLIC) **and** `ALTER SESSION`: without it `SESSION_TRACE_ENABLE` fails with ORA-01031 (verified on 19.27 with a `CREATE SESSION`-only user) |
| from `CDB$ROOT` on a PDB session | a common user (`C##…`) with the grants above `CONTAINER=ALL` **and** `ALTER USER c##u SET CONTAINER_DATA=ALL CONTAINER=CURRENT`; without `CONTAINER_DATA` `V$SESSION` in the root shows only root sessions (verified: `trace -sessions/-on/-off` on a PDB1 session through `cdb1.world`) |
| `ref -db` (full) | as the refscript: `SELECT_CATALOG_ROLE` or `SELECT ANY DICTIONARY` for `DBA_OBJECTS`, `DBA_USERS`; `V$DATAFILE`, `V$TEMPFILE`, `V$TABLESPACE`, `V$PARAMETER` for the datafiles; `V$SQL`, `V$SQL_PLAN`... for DBMS_XPLAN (`DISPLAY_CURSOR`, `DISPLAY_AWR`) |
| `ref -db -lite` | nothing beyond `CREATE SESSION`: `ALL_OBJECTS`, `ALL_USERS` (only what the user may see), no datafiles; plans as far as DBMS_XPLAN is allowed |

`SELECT_CATALOG_ROLE` covers every view above. Grant script, run as a DBA in
the container the user connects to (for a PDB user: `alter session set
container = PDB1;` first):

```sql
-- either the role
grant select_catalog_role to app_reader;
-- or exactly what mtkprof reads (V$ views are granted through their V_$ objects)
grant create session to app_reader;
grant select on sys.v_$diag_info               to app_reader;
grant select on sys.v_$diag_trace_file         to app_reader;
grant select on sys.v_$diag_trace_file_contents to app_reader;
grant select on sys.v_$session                 to app_reader;
grant select on sys.v_$process                 to app_reader;
grant select on sys.v_$instance                to app_reader;
-- trace on/off for other sessions
grant execute on sys.dbms_monitor              to app_reader;
-- ref -db without the role: DBA_ views (or use -lite), datafiles, plans
grant select on sys.dba_objects   to app_reader;
grant select on sys.dba_users     to app_reader;
grant select on sys.v_$datafile   to app_reader;
grant select on sys.v_$tempfile   to app_reader;
grant select on sys.v_$tablespace to app_reader;
grant select on sys.v_$parameter  to app_reader;
grant select on sys.v_$sql_plan   to app_reader;
grant select on sys.v_$sql_plan_statistics_all to app_reader;
grant select on sys.v_$sql        to app_reader;
```

The lab user `mtk` (PDB1) is not a DBA. From `testdata/gen/00_setup_user.sql`
it has `CREATE SESSION`, `ALTER SESSION` and the schema-creation privileges,
`EXECUTE` on `DBMS_MONITOR`, and `SELECT` on `V_$DIAG_INFO`,
`V_$DIAG_TRACE_FILE`, `V_$DIAG_TRACE_FILE_CONTENTS`, `V_$INSTANCE`,
`V_$SESSION`, `V_$PROCESS`, `V_$PARAMETER` (and the `V_$` objects of the
generators: `EVENT_NAME`, `MYSTAT`, `STATNAME`, `SQLCOMMAND`, `PX_SESSION`,
`PQ_SESSTAT`). No role (`SESSION_ROLES` is empty), no `DBA_` views and no
`V_$DATAFILE`, `V_$TEMPFILE`, `V_$TABLESPACE`, `V_$SQL`, `V_$SQL_PLAN`.
Consequences, seen on dbmint:

- `ref -db` (full) gets ORA-00942 for `objects.csv` and `users.csv`
  (`DBA_OBJECTS`, `DBA_USERS`) and for `datafiles.csv` (`V$DATAFILE`). The two
  with an `ALL_` counterpart are **answered by the lite query** (`FetchRef`
  returns a `*db.PartialError` whose `Fallback` lists them, with the refusal;
  the CLI prints a `note:` per file, the engine job puts it in `message`);
  `datafiles.csv` has no lite form, so it stays missing (`Failed`). The same
  fallback happens on ORA-01031. Lite mode itself is clean: the bundle has the
  objects and users `mtk` may see (5 objects, 2 users for `io_waits.trc`: the
  lab database differs from the fixture bundle's, which is fine).
- The full mode needs, besides `SELECT_CATALOG_ROLE` (or `SELECT ANY
  DICTIONARY`, which covers `DBA_` and `V$` alike), nothing else: the role has
  every `V$` view of the table above. Without the role, the explicit grants
  of the script above (`dba_objects`, `dba_users`, `v_$datafile`,
  `v_$tempfile`, `v_$tablespace`, `v_$sql*`) are what each file needs.
- No plans: `DISPLAY_CURSOR` found no cursor of the fixture's sql_ids and
  `mtk` cannot read `V$SQL_PLAN`; the plan files say "no plan found".

#### PDB vs CDB (observed on dbmint, Oracle 19.27, `mtk` in PDB1)

- `V$DIAG_TRACE_FILE`: one container only, `CON_ID` 3 (5313 files); the
  files of CDB$ROOT are not listed. `V$SESSION`: the user's own session plus
  the `CON_ID` 0 background sessions (`Sessions` lists type USER only).
- Background traces such as `cdb1_mmon_*.trc` are listed and **readable**
  through `V$DIAG_TRACE_FILE_CONTENTS`.
- `V$DIAG_INFO` works; `V$INSTANCE.version_full` is `19.27.0.0.0`;
  `DBMS_MONITOR.SESSION_TRACE_ENABLE/DISABLE` on the user's own session works
  (`V$SESSION.SQL_TRACE` follows).
- Not tried: tracing another PDB's session (not possible from a PDB; from
  CDB$ROOT with a common user it is).

If a file is listed but `fetch -db` returns no lines, the file belongs to a
container the user cannot see; use SSH.

### Fetch through `V$DIAG_TRACE_FILE_CONTENTS`

**A row is a record, not a line.** Its `payload` holds one or more lines, and
`line_number` is the file's line count at the *end* of the record (a handful
of single-line STAT records have their FETCH's number, one less than their
own line; several records can share a number). Measured on
`cdb1_ora_133146_mtk_basic_binds.trc` (= `testdata/traces/19c/basic_binds.trc`,
3059 lines, 213 689 bytes): 2707 rows, `line_number` 1..3059 with 363 gaps,
314 rows with inner newlines, max payload 1498 bytes, 20 rows with a NULL
payload (they follow the "Dump of memory" blocks; they add nothing and repeat
the previous row's number). The payloads, **concatenated as they are**, in row
order, are the file byte for byte (sha256 `adfd68fb...`). `db.Fetch` therefore
never adds a newline; NULL is nothing. The view's rows are kept as a fixture
(`testdata/db/basic_binds.view`) for the fake-driver tests.

```sql
select line_number, payload from (
  select line_number, payload, rownum rn from v$diag_trace_file_contents
   where adr_home = :h and trace_filename = :f and line_number between :a and :b)
 order by line_number, rn
```

(`rn` keeps the rows of one number in the order the view returned them.)

Fetch reads `max(line_number)` first, then asks for ranges of line numbers
from 1 up to that maximum. A range starts at 50 000 numbers (`FetchChunk`;
about 43 700 rows on a real trace) and adapts: it doubles after a query that
took under 1 s (`FetchFast`) up to 400 000 (`FetchChunkMax`), and halves after
one over 4 s (`FetchSlow`) down to 50 000 (`chunkSizer`, `fetch.go`). A resume
starts with the 50 000 range as before; the prefix match is independent of the
range sizes. a chunk returns fewer rows than line numbers, so "fewer rows than
asked" cannot end the file, and a file that is an exact multiple needs no
empty query. Each chunk is buffered and written whole, so after a dropped
connection the output holds complete chunks. Rows are fetched 1000 per round
trip (go-ora `PREFETCH_ROWS`, `Spec.PrefetchRows`).

**Resume** (`-resume`, the engine's repeated `fetch` call): `db.OpenResume`
cuts a partial last line and returns `Resume{Lines: '\n' count L, Tail: last
256 KB}`. Counting alone is not a key: `line_number > L` would lose a STAT
line numbered like the FETCH before it, `>= L` repeats the FETCH, and a copy
cut inside a multi-line record has half a row. So Fetch starts at line number
`L - 64` (`ResumeBack`), takes the rows from there, and finds in them the
longest whole-line prefix that is a suffix of the local tail *and* ends in a
row numbered `L-1`..`L+k` (the number check keeps a repetitive trace from
matching too far); only the bytes after it are appended. If no prefix matches
the copy is not this trace and the resume fails
("does not match the database's trace"). Tested at every line end and inside
lines of the fixture, with a truncated file on dbmint, and (unit test) on a
trace made of 40 identical copies.

**Speed.** On dbmint through the SSH tunnel: 1.8 s (quiet lab) to 5 s per
chunk of 50 000 line numbers (about 0.4-1 MB/s), independent of the offset
(not quadratic: first and last chunk take the same); a query costs 2.5-3 s
even for a few rows, so the server, not the network, is the limit. A
117 MB / 2.88 M-line trace takes 2-5 minutes (measured 301 s); SSH is faster
for anything big. Above **200 MB** the CLI prints a note and the UI
must warn and offer SSH instead (the engine job sets its `message` past that
size; `db.BigFetch`).

### TCPS

`-tcps` sets go-ora `SSL=true`. The server certificate is verified against
the system roots and must match the host name in the spec; a self-signed or
internal-CA listener needs `-tls-skip-verify` (`Spec.TLSSkipVerify`, go-ora
`SSL VERIFY=false`), which encrypts but does not authenticate the server.
No client certificates (they need a wallet, out of scope for v1). The usual
TCPS port is 2484. Not tested ("Open"): dbmint has no TCPS listener.

### go-ora notes

- One session per client: the pool is capped at one connection and pinned
  (`sql.Conn`), because `DBMS_SESSION` tracing and `sys_context('USERENV',
  'SID')` are per session.
- 19c cannot bind PL/SQL `BOOLEAN`: `waits` / `binds` go as 1/0 and are
  compared in the block (`waits => :w = 1`). `plan_stat` is bound
  upper-case; empty = NULL = the server default (first execution).
- Binds are positional (`:h, :f, :a, :b` in order).
- `MODIFY_TIME` filters use epoch seconds (`timestamp '1970-01-01 00:00:00
  +00:00' + numtodsinterval(:since, 'SECOND')`) so no driver time-zone
  conversion of a bound time is involved.
- ORA-01017 re-prompts the password up to three times.
- Binary size: go-ora carries ~12 MB of character-set tables; the binary
  grows from 10.8 to 25 MB (`-ldflags "-s -w"`). `go build -tags nooracle`
  leaves it out (every db command then fails with a clear error); `make
  release` ships those as `mtkprof-lite-<os>-<arch>` for linux, aix and
  solaris, the builds copied onto database hosts.
- Native network encryption (`SQLNET.ENCRYPTION_SERVER = required`) and
  old password verifiers: go-ora implements Oracle's advanced negotiation;
  not tested ("Open").

### In the engine

A connection `{"id", "kind":"db", "host", "port", "user", "service",
"adrHome"?, "tcps"?, "tlsSkipVerify"?}` (no password field, as for ssh).
Routes (`api/engine.openapi.yaml`):

| route | what |
|---|---|
| `POST /engine/connections/{id}/test` | connects, asks the password through a `prompt` event if it is not cached; `{server, transport: tcp\|tcps, diag: {adrHome, traceDir}}` |
| `GET .../diag` | `{dirs: [Diag Trace], adrHome}` (V$DIAG_INFO) |
| `GET .../tracefiles?sid&serial&since` | `{files: [...]}`; `since` is `2h`, `30m`, `1d` or RFC 3339 |
| `GET .../sessions` | `{sessions: [...]}` (V$SESSION, `self` marks the connection's own) |
| `POST .../trace {sid, serial, enable, waits, binds, planStat}` or `{self: true, enable}` | DBMS_MONITOR / DBMS_SESSION; `{enabled, traceFile?}` |
| `POST .../fetch {adrHome?, name}` | 202 `{job, localPaths}`; job kind `fetch`, unit `lines` |
| `POST /s/{id}/api/ref {dir}` or `{connection, lite?}` | job kind `ref`; see below |

`ls` and `follow` are ssh-only (400 on a db connection).

- **One password prompt per connection.** The password is kept in engine
  memory like the SSH credentials (offered once per open: a rejected one is
  dropped and asked again, up to three times, then `remote` 502 with
  ORA-01017); `DELETE /engine/connections/{id}` or engine exit forgets it.
  A cancelled prompt is `cancelled` (409). Driver errors are `remote` (502).
- **Sessions.** The connection's quick calls share one pinned database
  session (opened on first use, one statement at a time, reopened with the
  cached password after a dropped network). Long jobs (fetch, ref) open a
  session of their own so they do not block `sessions` or `trace -off`; the
  database sees up to 1 + running jobs sessions of the user.
- **Fetch job.** Writes `<cache>/remote/<connection>/<name>` (0600), 50 000
  lines per query. A partial local file is continued: complete lines are
  counted (a cut last line is dropped) and the next query starts after them,
  so cancelling, a dropped connection or a crash resume where they stopped.
  `done` is the number of lines (`total` unknown); finishing with zero lines is
  an error (wrong `adrHome` or name, or a container the user cannot see).
  Past 200 MB the job's `message` says SSH is faster. `adrHome` defaults to
  the connection's, else V$DIAG_INFO's.
- **Ref job.** `POST /s/{id}/api/ref` obtains a reference bundle
  (`docs/REF-BUNDLE.md`) from `{dir}` (a bundle directory on the engine's
  machine) or `{connection}` (runs `report.RefQueries` of the session's
  trace on the connection, `lite` = ALL_ views only), keeps it, applies it to
  the open session (`model.ApplyRef`, which replaces an earlier bundle),
  rebuilds the document and bumps the session's `rev` (`session` event);
  `GET /s/{id}/api/doc` then returns the new document (`?rev=` is still
  ignored). Queries that fail are skipped like the refscript's `whenever
  sqlerror continue`; the job is `done` and its `message` lists them
  (`queries skipped: users.csv: ORA-00942 ...`). A bundle with no usable file
  fails the job and changes nothing.
- **Where the bundle is kept.** `<cache>/ref/<trace identity>/` (the
  session's `identity`, the content identity of the trace files without
  build options, so every session and every bind mode of the same trace
  share it), in the bundle layout of `internal/ref` (`objects.csv`,
  `datafiles.csv`, `users.csv`, `plans/<sql_id>.txt`). It lives outside the
  index-cache entry (`<cache>/index/<id>/`) on purpose: the entry's manifest
  lists every file and is validated strictly. Opening the same trace again,
  a cache hit or a fresh parse, applies the kept bundle before the first
  document is built (`rev` 1, bundle in). `DELETE /engine/cache` also
  removes the bundles of traces no session has open; evicting an entry does
  not (they are a few KB).
- **TLS.** `tcps` and `tlsSkipVerify` on the definition, as `-tcps` and
  `-tls-skip-verify`.

## Verified on dbmint

Lab: the VM `dbmint` (`ssh -p 2200 oracle@dbmint`; sandboxed agent shells
need `dangerouslyDisableSandbox: true`), Oracle 19.27, user `mtk` in PDB1, OpenSSH
8.7 on the host, 9.6 locally. All on 2026-10-25. The unit and integration
tests elsewhere use fakes and in-process servers; these are the runs against
the real database host.

### ssh (E7)

Key authentication; transport `auto` chose cli.

| Check | Result |
|---|---|
| `TestDbmint`: fetch of `cdb1_ora_133146_mtk_basic_binds.trc` over cli+gzip, cli, lib and scp | same sha256 (213 689 bytes) |
| Resume from a truncated copy | correct |
| `Diag` | finds `/u01/app/oracle/diag/rdbms/cdb1/cdb1/trace` |
| Follow latency | 149 ms (cli, inotify `tail -f`), 501 ms (lib, 500 ms poll); budget 2 s |
| `mtkprof fetch ... cdb1_ora_134678_mtk_big_loop.trc` | 117.7 MB in 0.97 s (gzip, VM loopback); sha256 equal to `testdata/big/big_loop.trc`; second run a 0.4 s no-op |
| Engine: connection (`auto` → cli), `test`, `diag`, `fetch` | job done, 171 216 bytes under `<cache>/remote/lab/` |
| Engine: `follow` | live session (`live`, rev 2, 3 059 lines after 4 s) |
| Prompts | none (key auth); the password round trip is covered by the in-process server (Part 1) |
| Cleanup | deleting the session left no `tail` on the host (`pgrep -a tail` empty) |

### Listing by command (2026-12-21)

The engine's `GET /engine/connections/lab/ls?path=` on a fresh engine with a
private cache, key authentication, transport `cli` and `lib`; seconds, one
request each. "Before" is the build of `HEAD` (SFTP listing), "after" the one
with the listing command. The first request of a run includes the login. The
trace directory held 8,376 entries (it changes: the alert log, `drccdb1.log`).

| path | cli before | cli after | lib before | lib after |
|---|---|---|---|---|
| trace directory, 1st | 9.67 | 1.93 | 8.87 | 1.73 |
| trace directory, 2nd | 8.38 | 0.41 | 7.74 | 0.41 |
| trace directory, 3rd | 8.45 | 0.45 | 7.74 | 0.46 |
| `/etc` (202 entries) | 1.14 | 0.23 | 0.54 | 0.25 |
| `/bin` (930 entries; a link to `usr/bin`) | 1.68 | 0.25 | 1.11 | 0.24 |
| `/usr/bin/python3` (a link to a file) | 0.71 | 0.27 | 0.09 | 0.24 |
| `/etc/mtab` (a link to a file) | 0.76 | 0.28 | 0.09 | 0.23 |
| `/nonexistent`, `/root`, `/etc/passwd/x` (502) | 0.62-0.65 | 0.26-0.28 | 0.08-0.17 | 0.22-0.25 |

The after build with the variants forced (`MTKPROF_REMOTE_LS`), trace
directory 1st, 2nd, 3rd: SFTP cli 9.40, 8.70, 9.51 and lib 8.97, 7.63, 8.01
(the old numbers again); POSIX cli 2.12, 0.68, 0.64 and lib 2.03, 0.71, 0.62.
The host's own `ssh ... ls -ln --time-style=+%s` of that directory takes about
1.9 s from a cold start. Any command costs about 0.23 s here; an SFTP request
on a warm lib connection costs 0.09 s. So a single file or a missing directory
on lib is 0.15 s slower than before, and a directory of 200 entries or more
is faster.

Entries, command listing against SFTP on the same transport (the runs are
minutes apart, so a file that grows differs): the trace directory 8,376 against
8,376, no name on one side only, sizes, modes and the directory and link flags
equal. The time of every file equal to the second on lib (GNU against lib's
SFTP), the one exception `drccdb1.log`, which was written between the runs
(size and time differ). On cli SFTP gives minutes and, for files older than six
months, days: every GNU time falls in that minute (8,375 of the 8,376 entries of
the trace directory, the rest being `drccdb1.log`) or on that day (167 of the 202
entries of `/etc` and 917 of the 930 of `/bin` are day-only in SFTP's listing).

POSIX forced against SFTP: the same entries, the same names, sizes, modes and
flags; the times equal at minute precision (day precision past six months) on
lib, and on cli the same too except that the day of an old file is midnight UTC
in one and midnight of the client's zone in the other (67 of `/etc`'s 202).
`/etc/mtab` differs by its own time (it is `/proc/self/mounts`). The three
error paths gave the same message and a 502 `remote` before and after, on
both transports; `/bin` listed its target and `python3` one entry with the
target's size and time on both, before and after.

### Oracle (E8)

Through an ssh tunnel (`-L 15210`). Gated test `TestDBMint` plus CLI runs.
Re-run 2026-11-01 directly on `dbmint:21521` (no tunnel): passes in 6 s
(own trace fetched, `DBMS_MONITOR`, ref full with the lite fallback as `mtk`).

| Question | Result |
|---|---|
| Do the views answer for `mtk`? | Yes: `v$diag_trace_file`, `v$diag_trace_file_contents`, `v$instance` (`version_full` 19.27.0.0.0), `v$diag_info`. `DBA_` views and `V$DATAFILE` do not (no role). |
| What a PDB user sees | `v$diag_trace_file`: `con_id` 3 only (5313 files); `v$session`: own session plus `con_id` 0 background sessions; background traces (`cdb1_mmon_*`) readable |
| Is `line_number` 1..count? | No. A row is a record of one or more lines; `line_number` is its last line, with gaps and repeats: 2707 rows for the 3059 lines of `basic_binds.trc` |
| Payload | verbatim concatenation is the file: 314 of 2707 rows have inner newlines, 20 have a NULL payload, max 1498 bytes; sha256 equal to the fixture. `fetch -db -resume` of a truncated copy is byte-equal |
| Throughput, 117 MB / 2 881 438 lines | 301 s = 0.39 MB/s = 9 570 lines/s; 58 chunks of 4.4–5.5 s; sha256 equal. A quiet lab measured 1.8 s per chunk (about 1 MB/s, 2 min). Time per chunk is flat in the offset. Ranges of 200 000 numbers are ~1.6× faster per line (hence the adaptive range; its dbmint run is not measured yet) |
| Resume on the big file | cut after 2 875, 1 066 738 and 2 680 613 lines: the first range returned exactly the bytes that follow the local copy |
| Trace on/off | `DBMS_MONITOR` on/off through the test; `V$SESSION.SQL_TRACE` follows; `trace -sessions` lists `mtk` sessions with "(this)" |
| `ref -db -lite` on `io_waits.trc` | clean: 5 objects, 2 users; applied, `report -ref` shows the names |
| `ref -db` (full) as `mtk` | ORA-00942 for `DBA_OBJECTS`, `DBA_USERS` (answered by the lite query, notes printed) and `V$DATAFILE` (`datafiles.csv` missing, no lite form). No plans: `mtk` cannot read `V$SQL_PLAN` |

Second round (2026-10-25, users `mtkcat` = `mtk` + `SELECT_CATALOG_ROLE`,
`mtknoalt` = `CREATE SESSION` + the V$ views, `c##mtkroot` common; all
created by hand as SYSDBA, not by `00_setup_user.sql`):

| Question | Result |
|---|---|
| Full `ref -db` as `mtkcat` vs the `refscript` bundle run with sqlplus | same file set (`objects.csv`, `users.csv`, `datafiles.csv`, 23 `plans/*.txt`); CSVs identical but for the spool's leading blank line; every plan text identical; `report -ref` output identical. 7 objects, 3 datafiles, 2 users, 6 plans found for `io_waits.trc` |
| `TestDBMint` as `mtkcat` | passes (7 s, `basic_binds.trc` fixture byte-equal) |
| `DBMS_SESSION.SESSION_TRACE_ENABLE` without `ALTER SESSION` | ORA-01031 at `SYS.DBMS_SESSION` line 343: `ALTER SESSION` is required (table above) |
| `modify_time` vs `-since` | `V$DIAG_TRACE_FILE.MODIFY_TIME` is `TIMESTAMP(3) WITH TIME ZONE`; the CLI prints it as UTC (`2026-10-22T11:40:12Z`) equal to the file's mtime on the host; `-since 72h`/`96h` exclude/include a 74 h old file correctly from a CET client against a UTC server. `trace -since` now accepts `Nd` like the engine |
| Tracing a PDB session from `CDB$ROOT` | works as `c##mtkroot` through the root service once `CONTAINER_DATA=ALL` is set: the PDB1 session is listed, `trace -on` / `-off` by sid/serial succeed (`DBMS_MONITOR` from the root) |
| Engine db routes end to end (curl, `mtkcat`) | one `prompt` event for the whole run (test → sessions → tracefiles → two fetches → ref): `test` 200 after `POST /engine/prompts/{id}`, `sessions` 3 rows with `self`, `tracefiles?since=96h` = `4d` = 183 files, fetch job; the tunnel killed under the first query fails the job cleanly (`driver: bad connection`, local file 0 bytes, no second prompt), the second `POST fetch` after the tunnel is back finishes in 283 s with sha256 equal to the SSH copy, `POST /s/{id}/api/ref {connection}` done in 13 queries (8 objects, 2 users, 5 plans), `DELETE connection` 204. Events seen: job, log, prompt, session |
| Tunnel killed 75 s into a fetch (binary with the adaptive ranges) | the job fails at `lines 700001-750000: driver: bad connection` with 700 000 complete lines (28.6 MB) on disk and an `error` log event; the next `POST fetch` resumes after them and finishes the remaining 2.18 M lines in 214 s (10 200 lines/s); sha256 equal to the SSH copy; still one prompt. The adaptive range never grew on this lab: a 50 000-line query takes about 5 s here, above the 1 s "fast" threshold, so the ranges stayed at 50 000 (the growth only helps on fast links) |
| 2 GB trace through the engine (the 117 MB lab trace concatenated 17×, 49 M lines, on this laptop) | open 13 s (cache build included), peak RSS 146 MB, cache entry 1.9 GB; reopen from the cache 0.25 s (`hit: true`), RSS 98 MB; `api/doc` 0.7 ms (469 KB), `lines` 0.3 ms, `at` 0.4 ms, `search` 4 ms, `pivot` 0.9 ms, text report 79 ms |

## Open

Not verified yet:

- **Remote inputs** (§ Remote inputs): run against the in-process ssh server
  (lib transport) and, for the engine's slow-output cases, the fake `ssh`
  script, not against `dbmint` or another real host, and not with the system
  `ssh` for the CLI's file arguments. Not covered by a test: a chain part
  that lives in another remote directory than the file that names it, and the
  64-part limit.
- **The copy when the host is away and the peek** (§ Remote inputs, § Peeking
  at remote files): run against the in-process ssh server (lib, and the cli
  transport with OpenSSH 10.6 on macOS), a fake `ssh` for the engine's cli cases
  and a server stopped by hand for the desktop; not against `dbmint` or another
  real host. An unreachable host was a refused connection to a local port: a
  blackholed address was measured for ssh's `ConnectTimeout` only, and the
  messages of a failed name resolution and of the other connect errors come from
  OpenSSH's source and the Go dialer, not from runs. Peek wall times are
  loopback.
- **Windows 11**: whether `ssh.exe` ignores `SSH_ASKPASS` (the detection
  and the switch to lib are tested with a fake ssh), and the OpenSSH agent
  pipe for the lib transport. Needs a real machine; record the result here.
- **TCPS**: dbmint has no TCPS listener; the certificate and
  `-tls-skip-verify` paths are untested, as are native network encryption and
  old password verifiers.
- **Listing by command** (§ Listing a directory): run on the lab host (Oracle
  Linux 9, GNU `ls`) and on this Mac (BSD `ls`, so the POSIX branch; the GNU
  branch through a wrapper over `ls -D %s`), with the in-process server and the
  real `ssh`. Not run: AIX, Solaris, HP-UX and a Windows OpenSSH server (the
  POSIX flags are the ones their manuals list); an `ls` that accepts
  `--time-style` and prints something else; a real sshd with
  `ForceCommand internal-sftp` or a restricted shell (the test server's
  forced commands stand in: `true`, `exit 1`, `cat >/dev/null`); a dangling
  link as the path itself (it goes to SFTP by the parser's rules, tested with
  the local `ls` only); more than about nine listings at once on lib (each is
  a session channel, sshd's default `MaxSessions` is 10, and a refused channel
  is returned as the error, not met by SFTP: the peek lists one directory at
  a time, so the engine does not come near it). On the cli
  transport the engine's login test (`uname -sr`) needs a command, so an
  account that may not run commands at all fails there before listing; only
  lib (and a forced command that exits quietly) reaches the SFTP fallback.
- AIX and Solaris remote scripts (read from the man pages, not run), the
  ranged read's `dd` among them: `skip=` on AIX (its page does not say whether
  it seeks or reads through; `iseek=` is not listed there) and `iseek=` on
  SunOS; a > 2 GB file through AIX `tail -c`.

Deferred by design: adaptive fetch ranges; wallet, sysdba and Kerberos
authentication; `ProxyJump`/`Include`/`Match` in the lib transport (use cli).

## Re-running the lab checks

SSH, gated tests and CLI. The test appends to its trace, so point it at a
scratch copy; its default path (`~/modern-tkprof-gen/out/basic_binds.trc`)
only exists after `testdata/gen/run_gen.sh` has run on the current VM:

```
ssh -p 2200 oracle@dbmint mkdir -p /tmp/mtkprof-test
scp -P 2200 testdata/traces/19c/basic_binds.trc oracle@dbmint:/tmp/mtkprof-test/
MTKPROF_SSH_TEST=oracle@dbmint:2200 MTKPROF_SSH_TEST_PATH=/tmp/mtkprof-test/basic_binds.trc \
  go test ./internal/remote/sshconn -run Dbmint -v
ssh -p 2200 oracle@dbmint rm -rf /tmp/mtkprof-test
mtkprof fetch  oracle@dbmint:2200 <Diag Trace>/<file>.trc -o /tmp/f/     # twice: the second is a no-op
mtkprof follow oracle@dbmint:2200 <file> | head                          # then testdata/gen/run_gen.sh; Ctrl-C
ssh -p 2200 oracle@dbmint pgrep -a tail                                  # must print nothing
```

Oracle (the password is in the variable for the test only; the grants come
from `testdata/gen/00_setup_user.sql`, which `run_gen.sh` runs as SYSDBA).
The dbmint host forwards **21521** to the primary's listener, so no tunnel
is needed. Ports 1521 and 31521 on the host accept TCP and then reset the
connection (not the primary; 31521 is probably the standby). The tunnel
still works when the forward is missing: `ssh -p 2200 -N -L
15210:localhost:1521 oracle@dbmint &`, then use `localhost:15210`.

```
MTKPROF_DB_TEST=mtk/mtk@dbmint:21521/pdb1.world go test ./internal/remote/db -run DBMint -v
MTKPROF_DB_TEST=... MTKPROF_DB_TEST_BIG=<big trace_filename> MTKPROF_DB_TEST_BIG_SHA256=<hash> \
  go test ./internal/remote/db -run DBMint -v -timeout 30m
```

`TestDBMint` checks version, `V$DIAG_INFO`, its own session in `Sessions`,
`MyTrace` on → marked statement → off, its file in `TraceFiles`, the record
semantics of the view, `Fetch` parsed with `model.BuildFiles` containing the
statement, resume of a truncated copy (cut at 0, 1/4, 1/2 and inside the last
quarter, plus a partial line) equal to a fresh fetch, `DBMS_MONITOR` on/off
with `V$SESSION.SQL_TRACE`, and `FetchRef` (full and lite) on `io_waits.trc`
applied with `ApplyRef`. It logs fetch throughput.
`MTKPROF_DB_TEST_FIXTURE=cdb1_ora_133146_mtk_basic_binds.trc` also compares
the lab's copy with `testdata/traces/19c/basic_binds.trc`. Compare any other
fetch with the SSH copy: `ssh -p 2200 oracle@dbmint cat <Diag Trace>/<file> | cmp - /tmp/db.trc`.

Reference bundle against the refscript's (after granting the role):

```
mtkprof refscript testdata/traces/19c/io_waits.trc -o /tmp/ref.sql   # run with sqlplus in the VM, copy ref/ back
mtkprof ref -db mtk@dbmint:21521/pdb1.world testdata/traces/19c/io_waits.trc -o /tmp/refdb
diff <(mtkprof report testdata/traces/19c/io_waits.trc -ref ref) <(mtkprof report testdata/traces/19c/io_waits.trc -ref /tmp/refdb)
```

Engine (loopback; the token is in the environment, prompts are answered with
`POST /engine/prompts/<id>`):

```
export MTKPROF_TOKEN=dev-token; H="Authorization: Bearer $MTKPROF_TOKEN"
bin/mtkprof engine -listen 127.0.0.1:8047 &        # find it later with: ss -ltnp | grep :8047
curl -N -H "$H" localhost:8047/engine/events &     # prompt events appear here
# ssh
curl -H "$H" -XPOST localhost:8047/engine/connections -d '{"id":"lab","kind":"ssh","host":"dbmint","port":2200,"user":"oracle"}'
curl -H "$H" -XPOST localhost:8047/engine/connections/lab/test
curl -H "$H" localhost:8047/engine/connections/lab/diag
curl -H "$H" -XPOST localhost:8047/engine/connections/lab/fetch -d '{"paths":["<Diag Trace>/<file>.trc"]}'
# db (direct; or host localhost, port 15210 through the tunnel)
curl -H "$H" -XPOST localhost:8047/engine/connections -d '{"id":"ora","kind":"db","host":"dbmint","port":21521,"user":"mtk","service":"pdb1.world"}'
curl -H "$H" -XPOST localhost:8047/engine/connections/ora/test       # one password prompt
curl -H "$H" localhost:8047/engine/connections/ora/sessions
curl -H "$H" "localhost:8047/engine/connections/ora/tracefiles?since=1d"
curl -H "$H" -XPOST localhost:8047/engine/connections/ora/trace -d '{"sid":S,"serial":N,"enable":true}'
curl -H "$H" -XPOST localhost:8047/engine/connections/ora/fetch -d '{"adrHome":"<ADR Home>","name":"<file>"}'
curl -H "$H" -XPOST localhost:8047/engine/sessions -d '{"paths":["<localPath>"]}'
curl -H "$H" -XPOST localhost:8047/s/<session>/api/ref -d '{"connection":"ora","lite":true}'
curl -H "$H" localhost:8047/s/<session>/api/doc | head -c 300      # names filled in; rev 2
```

Expected: one password prompt per connection for the whole run (cli:
multiplexed; lib and db: cached); killing the tunnel in the middle of a
fetch fails the job and the same `fetch` call resumes it; `DELETE
/engine/connections/ora` closes the sessions (`select count(*) from v$session
where username='MTK'` drops).
