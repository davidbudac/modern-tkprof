package engine

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/remote/sshtest"
	"github.com/davidbudac/modern-tkprof/internal/unpack/packtest"
)

// remoteLab is an engine with the ssh connection "lab" to an in-process ssh
// server (the library transport) whose file system is this machine's, and a
// directory standing in for the trace directory of the host.
type remoteLab struct {
	t    *testing.T
	e    *env
	ts   *httptest.Server
	host string // the host's trace directory
	jobs *jobWatch
	srv  *sshtest.Server
}

func newRemoteLab(t *testing.T) *remoteLab {
	t.Helper()
	isolate(t)
	srv := sshtest.Start(t, sshtest.Options{Password: "pw"})
	e, ts := newServed(t)
	autoAnswer(t, e, ts, map[string]string{remote.KindHostKey: "yes", remote.KindPassword: "pw"})
	l := &remoteLab{t: t, e: e, ts: ts, host: t.TempDir(), jobs: watchJobs(t, ts), srv: srv}
	l.connect("lab", map[string]any{"host": srv.Host, "port": srv.Port, "user": "oracle", "transport": "lib"})
	return l
}

func (l *remoteLab) connect(id string, def map[string]any) {
	l.t.Helper()
	def["id"], def["kind"] = id, "ssh"
	if r := call(l.t, l.ts, "POST", "/engine/connections", def); r.code != 200 {
		l.t.Fatalf("connection %s: %d %s", id, r.code, r.body)
	}
}

// put writes a copy of the fixture into the host's directory (under name in
// subdir, "" for the directory itself) and returns its path there.
func (l *remoteLab) put(fixture, subdir, name string) string {
	l.t.Helper()
	b, err := os.ReadFile(traces + fixture)
	if err != nil {
		l.t.Fatal(err)
	}
	dir := filepath.Join(l.host, subdir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		l.t.Fatal(err)
	}
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, b, 0o640); err != nil {
		l.t.Fatal(err)
	}
	return p
}

// open posts a session from the remote paths of connection "lab".
func (l *remoteLab) open(paths ...string) openResp {
	l.t.Helper()
	return l.openOn("lab", paths...)
}

func (l *remoteLab) openOn(conn string, paths ...string) openResp {
	l.t.Helper()
	r := call(l.t, l.ts, "POST", "/engine/sessions", map[string]any{"paths": paths, "remote": map[string]any{"connection": conn}})
	if r.code != 202 {
		l.t.Fatalf("open %v: %d %s", paths, r.code, r.body)
	}
	return decode[openResp](l.t, r.body)
}

func (l *remoteLab) ready(paths ...string) SessionInfo {
	l.t.Helper()
	o := l.open(paths...)
	si := l.e.wait(o.Session.ID)
	if si.State != SessionReady {
		l.t.Fatalf("session %s: %s (%s)", si.ID, si.State, si.Error)
	}
	return si
}

// jobWatch records the job events of the engine.
type jobWatch struct {
	mu sync.Mutex
	ev []JobInfo
}

func watchJobs(t *testing.T, ts *httptest.Server) *jobWatch {
	t.Helper()
	w := &jobWatch{}
	ev := openSSE(t, ts)
	go func() {
		typ := ""
		for ev.sc.Scan() {
			switch line := ev.sc.Text(); {
			case strings.HasPrefix(line, "event: "):
				typ = line[7:]
			case strings.HasPrefix(line, "data: ") && typ == "job":
				var j JobInfo
				if json.Unmarshal([]byte(line[6:]), &j) == nil {
					w.mu.Lock()
					w.ev = append(w.ev, j)
					w.mu.Unlock()
				}
			}
		}
	}()
	return w
}

// of returns the events of job id once it has finished.
func (w *jobWatch) of(t *testing.T, id string) []JobInfo {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		var out []JobInfo
		w.mu.Lock()
		for _, j := range w.ev {
			if j.ID == id {
				out = append(out, j)
			}
		}
		w.mu.Unlock()
		if n := len(out); n > 0 && out[n-1].State != JobRunning {
			return out
		}
	}
	t.Fatalf("no final event of job %s", id)
	return nil
}

func phases(evs []JobInfo) []string {
	var out []string
	for _, j := range evs {
		if len(out) == 0 || out[len(out)-1] != j.Phase {
			out = append(out, j.Phase)
		}
	}
	return out
}

func doc(t *testing.T, ts *httptest.Server, id string) (d struct {
	Diag struct{ Notes []string }
	File struct{ Files []struct{ Name, Path string } }
}) {
	t.Helper()
	r := call(t, ts, "GET", "/s/"+id+"/api/doc", nil)
	if r.code != 200 {
		t.Fatalf("doc of %s: %d %s", id, r.code, r.body)
	}
	return decode[struct {
		Diag struct{ Notes []string }
		File struct{ Files []struct{ Name, Path string } }
	}](t, r.body)
}

func reportText(t *testing.T, ts *httptest.Server, id string) string {
	t.Helper()
	r := call(t, ts, "GET", "/s/"+id+"/api/report?format=text", nil)
	if r.code != 200 {
		t.Fatalf("report of %s: %d %s", id, r.code, r.body)
	}
	return string(r.body)
}

func read(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// TestOpenRemote: a remote path opens like a local file. The job goes
// through the fetch phase first (bytes over all the files), the copy is
// <cache>/remote/<connection>/<hash>/<basename>, the session says where it
// came from, and its answers are those of the same bytes opened locally.
func TestOpenRemote(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	src := l.put("basic_binds.trc", "trace", "basic_binds.trc")
	want := read(t, src)

	o := l.open(src)
	si := l.e.wait(o.Session.ID)
	if si.State != SessionReady {
		t.Fatalf("session %+v", si)
	}
	hash := remote.DirHash(src)
	local := filepath.Join(l.e.cache, "remote", "lab", hash, "basic_binds.trc")
	if !slices.Equal(si.Paths, []string{local}) {
		t.Errorf("paths %v, want the copy %s", si.Paths, local)
	}
	if si.Remote == nil || si.Remote.Connection != "lab" || !slices.Equal(si.Remote.Paths, []string{src}) {
		t.Errorf("remote %+v", si.Remote)
	}
	if o.Session.Remote == nil || o.Session.State != SessionOpening || o.Session.Identity != "" {
		t.Errorf("answer to the POST %+v", o.Session)
	}
	if got := read(t, local); !bytes.Equal(got, want) {
		t.Errorf("the copy differs from the host's file")
	}
	if runtime.GOOS != "windows" {
		fi, _ := os.Stat(local)
		di, _ := os.Stat(filepath.Dir(local))
		if fi.Mode().Perm() != 0o600 || di.Mode().Perm() != 0o700 {
			t.Errorf("modes: file %v, directory %v", fi.Mode().Perm(), di.Mode().Perm())
		}
	}

	// one job: fetch (bytes, done = total = the size), then the phases of an open
	evs := l.jobs.of(t, o.Job.ID)
	if ph := phases(evs); !slices.Equal(ph, []string{"fetch", "open", "parse", "index", "ready"}) {
		t.Errorf("phases %v", ph)
	}
	var fetched JobInfo
	for _, j := range evs {
		if j.Phase == "fetch" {
			fetched = j
			if j.Kind != "open" || j.Unit != "bytes" || j.Connection != "lab" || j.Session != si.ID {
				t.Errorf("fetch event %+v", j)
			}
		}
	}
	if fetched.Done != int64(len(want)) || fetched.Total != int64(len(want)) {
		t.Errorf("fetch progress %d of %d, want %d", fetched.Done, fetched.Total, len(want))
	}
	if last := evs[len(evs)-1]; last.State != JobDone || last.Phase != "ready" || !slices.Equal(last.LocalPaths, []string{local}) {
		t.Errorf("last event %+v", last)
	}

	// the same bytes opened as a local file: the same identities and answers
	loc := l.e.srv.sessions[l.e.openReady([]string{local}, nil)].Info()
	if loc.Identity != si.Identity || loc.CacheIdentity != si.CacheIdentity || si.Identity == "" || !loc.Hit || loc.Remote != nil {
		t.Errorf("local open %+v, remote %+v", loc, si)
	}
	if a, b := reportText(t, l.ts, si.ID), reportText(t, l.ts, loc.ID); a != b || a == "" {
		t.Errorf("text reports differ (%d, %d bytes)", len(a), len(b))
	}
	if r := call(t, l.ts, "GET", "/s/"+si.ID+"/api/profile", nil); r.code != 200 {
		t.Errorf("profile: %d", r.code)
	}

	// reopen with the copy there: the same size is left alone, the entry hits the cache
	fi, _ := os.Stat(local)
	again := l.ready(src)
	if fi2, _ := os.Stat(local); !fi2.ModTime().Equal(fi.ModTime()) || !again.Hit || again.Identity != si.Identity {
		t.Errorf("reopen: hit %v, identity %s, copy touched %v", again.Hit, again.Identity, !fi2.ModTime().Equal(fi.ModTime()))
	}
	// a shorter copy is continued; one that is longer than the host's file is fetched again
	for _, damage := range []func(){
		func() { os.Truncate(local, 1000) },
		func() { os.WriteFile(local, append(slices.Clone(want), "junk"...), 0o600) },
	} {
		damage()
		if si := l.ready(src); !si.Hit {
			t.Errorf("after damage: hit %v", si.Hit)
		}
		if got := read(t, local); !bytes.Equal(got, want) {
			t.Fatalf("the copy was not repaired (%d bytes, want %d)", len(got), len(want))
		}
	}

	// the delete of the connection leaves the ready session alone: it reads the copy
	if r := call(t, l.ts, "DELETE", "/engine/connections/lab", nil); r.code != 204 {
		t.Fatalf("delete connection: %d", r.code)
	}
	if r := call(t, l.ts, "GET", "/s/"+si.ID+"/api/profile", nil); r.code != 200 {
		t.Errorf("session after the connection is gone: %d", r.code)
	}
	if got := decode[SessionInfo](t, call(t, l.ts, "GET", "/engine/sessions/"+si.ID, nil).body); got.State != SessionReady || got.Remote == nil {
		t.Errorf("session after the connection is gone: %+v", got)
	}
}

// TestOpenRemoteSeveral: files of one name in two directories get two
// copies; the progress counts the bytes of all of them.
func TestOpenRemoteSeveral(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	a := l.put("io_waits.trc", "a", "x.trc")
	b := l.put("basic_binds.trc", "b", "x.trc")
	o := l.open(a, b)
	si := l.e.wait(o.Session.ID)
	if si.State != SessionReady {
		t.Fatalf("session %+v", si)
	}
	if len(si.Paths) != 2 || si.Paths[0] == si.Paths[1] || filepath.Base(si.Paths[0]) != "x.trc" || filepath.Base(si.Paths[1]) != "x.trc" {
		t.Fatalf("paths %v", si.Paths)
	}
	if !bytes.Equal(read(t, si.Paths[0]), read(t, a)) || !bytes.Equal(read(t, si.Paths[1]), read(t, b)) {
		t.Errorf("a copy holds the other file")
	}
	if !slices.Equal(si.Remote.Paths, []string{a, b}) || len(si.Files) != 2 {
		t.Errorf("remote %+v, files %+v", si.Remote, si.Files)
	}
	total := int64(len(read(t, a)) + len(read(t, b)))
	var last JobInfo
	for _, j := range l.jobs.of(t, o.Job.ID) {
		if j.Phase == "fetch" {
			last = j
		}
	}
	if last.Done != total || last.Total != total {
		t.Errorf("fetch progress %d of %d, want %d", last.Done, last.Total, total)
	}
	// the same two files from one directory each are a set like any other
	if d := doc(t, l.ts, si.ID); len(d.File.Files) != 2 {
		t.Errorf("document files %+v", d.File.Files)
	}
}

// TestOpenRemoteRefused: what a remote open is not.
func TestOpenRemoteRefused(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	src := l.put("level_1.trc", "t", "level_1.trc")
	call(t, l.ts, "POST", "/engine/connections", map[string]any{"id": "ora", "kind": "db", "host": "dbmint", "port": 1521, "user": "mtk", "service": "pdb1"})
	post := func(body map[string]any) resp {
		return call(t, l.ts, "POST", "/engine/sessions", body)
	}
	rem := func(c string) map[string]any { return map[string]any{"connection": c} }
	for name, c := range map[string]struct {
		body map[string]any
		want string
	}{
		"db connection":    {map[string]any{"paths": []string{src}, "remote": rem("ora")}, "ssh connection"},
		"unknown":          {map[string]any{"paths": []string{src}, "remote": rem("nope")}, "nope"},
		"no connection":    {map[string]any{"paths": []string{src}, "remote": rem("")}, "want {connection}"},
		"relative":         {map[string]any{"paths": []string{"t/level_1.trc"}, "remote": rem("lab")}, "not an absolute path"},
		"one relative":     {map[string]any{"paths": []string{src, "level_1.trc"}, "remote": rem("lab")}, "not an absolute path"},
		"twice":            {map[string]any{"paths": []string{src, src}, "remote": rem("lab")}, "twice"},
		"twice, doubled /": {map[string]any{"paths": []string{src, filepath.Dir(src) + "//" + filepath.Base(src)}, "remote": rem("lab")}, "twice"},
		"twice, dot":       {map[string]any{"paths": []string{src, filepath.Dir(src) + "/./" + filepath.Base(src)}, "remote": rem("lab")}, "twice"},
		"follow":           {map[string]any{"paths": []string{src}, "remote": rem("lab"), "options": map[string]any{"follow": true}}, "/engine/connections/{id}/follow"},
		"unknown field":    {map[string]any{"paths": []string{src}, "remote": map[string]any{"connection": "lab", "path": "/x"}}, "unknown field"},
		"diag of several":  {map[string]any{"paths": []string{src, src + "2"}, "remote": rem("lab"), "options": map[string]any{"view": "diag"}}, "opens one file"},
	} {
		if r := post(c.body); r.code != 400 || !strings.Contains(string(r.body), c.want) {
			t.Errorf("%s: %d %s, want a 400 with %q", name, r.code, r.body, c.want)
		}
	}
	if r := post(map[string]any{"paths": make([]string, 101), "remote": rem("lab")}); r.code != 400 {
		t.Errorf("101 paths: %d", r.code)
	}
	if n := len(decode[struct{ Sessions []SessionInfo }](t, call(t, l.ts, "GET", "/engine/sessions", nil).body).Sessions); n != 0 {
		t.Errorf("%d sessions after the refusals", n)
	}

	// refusals that only the host can make fail the session, with the remote path in the message
	for name, c := range map[string]struct{ path, want string }{
		"missing":   {filepath.Join(l.host, "no", "such.trc"), "such.trc"},
		"directory": {filepath.Join(l.host, "t"), "not a file"},
	} {
		si := l.e.wait(l.open(c.path).Session.ID)
		if si.State != SessionFailed || !strings.Contains(si.Error, c.path) || !strings.Contains(si.Error, c.want) {
			t.Errorf("%s: %s %q, want a failure naming %s", name, si.State, si.Error, c.path)
		}
		if j := waitJob(t, l.ts, si.Job); j.State != JobFailed || j.Message != si.Error {
			t.Errorf("%s: job %+v", name, j)
		}
	}
}

// TestOpenRemoteInsideArchive: x.zip/a.trc, the local form of a file of a zip, goes through an archive file of
// the host. The host says so (the open's fetch phase), and the session fails with a message that names the
// archive and where the file is once the archive is fetched; the fetch route copies the archive there, and the
// local open of that path works. A real directory called x.zip is no archive. The system ssh's listing says the
// same as the library's.
func TestOpenRemoteInsideArchive(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	plain := l.put("level_1.trc", "t", "a.trc")
	arch := filepath.Join(l.host, "arch", "x.zip")
	os.MkdirAll(filepath.Dir(arch), 0o755)
	packtest.Zip(t, arch, packtest.Member{Name: "a.trc", Src: plain}, packtest.Member{Name: "sub/b.trc", Src: plain})
	real := l.put("level_1.trc", "real/x.zip", "c.trc") // a real directory called x.zip

	for _, member := range []string{"a.trc", "sub/b.trc"} {
		si, _ := l.openFailed(arch + "/" + member)
		copied := filepath.Join(l.e.srv.remoteDir("lab"), "x.zip", filepath.FromSlash(member))
		for _, want := range []string{arch + "/" + member, "inside the archive " + arch, "an archive is not opened from a host", "fetch the archive", "open the file in the copy, " + copied} {
			if !strings.Contains(si.Error, want) {
				t.Errorf("%s: %q: want it to hold %q", member, si.Error, want)
			}
		}
	}
	if r := call(t, l.ts, "POST", "/engine/sessions", map[string]any{"paths": []string{arch + "/a.trc"}, "remote": map[string]any{"connection": "lab"}}); r.code != 202 {
		t.Errorf("the refusal is the host's: the open is accepted (%d) and fails in the job, got %s", r.code, r.body)
	}

	// the system ssh (real ssh against the same server) reaches the same verdicts
	if _, err := exec.LookPath("ssh"); err == nil && runtime.GOOS != "windows" {
		privateSSH(t) // not the user's known_hosts (see there)
		l.connect("sys", map[string]any{"host": l.srv.Host, "port": l.srv.Port, "user": "oracle", "transport": "cli"})
		o := l.openOn("sys", arch+"/a.trc")
		if si := l.e.wait(o.Session.ID); si.State != SessionFailed || !strings.Contains(si.Error, "inside the archive "+arch) {
			t.Errorf("system ssh: %s %q", si.State, si.Error)
		}
		o = l.openOn("sys", filepath.Join(l.host, "real", "x.zip", "gone.trc"))
		if si := l.e.wait(o.Session.ID); si.State != SessionFailed || strings.Contains(si.Error, "inside the archive") {
			t.Errorf("system ssh, a real directory x.zip: %s %q", si.State, si.Error)
		}
	}

	// the way the message gives works: fetch the archive, open the member in the copy
	fr := call(t, l.ts, "POST", "/engine/connections/lab/fetch", map[string]any{"paths": []string{arch}})
	if fr.code != 202 && fr.code != 200 {
		t.Fatalf("fetch: %d %s", fr.code, fr.body)
	}
	fetched := decode[struct {
		Job        JobInfo
		LocalPaths []string `json:"localPaths"`
	}](t, fr.body)
	if j := waitJob(t, l.ts, fetched.Job.ID); j.State != JobDone {
		t.Fatalf("fetch job: %+v", j)
	}
	local := filepath.Join(l.e.srv.remoteDir("lab"), "x.zip")
	if len(fetched.LocalPaths) != 1 || fetched.LocalPaths[0] != local {
		t.Fatalf("fetched to %v, want %s", fetched.LocalPaths, local)
	}
	lo := call(t, l.ts, "POST", "/engine/sessions", map[string]any{"paths": []string{local + "/a.trc"}})
	if lo.code != 202 {
		t.Fatalf("open the member in the copy: %d %s", lo.code, lo.body)
	}
	if si := l.e.wait(decode[openResp](t, lo.body).Session.ID); si.State != SessionReady {
		t.Errorf("the member in the copy: %s %s", si.State, si.Error)
	}

	// a real directory called x.zip: the file in it opens like any other, and a file missing from it is missing
	if si := l.ready(real); len(si.Paths) != 1 || !strings.HasSuffix(si.Paths[0], "c.trc") {
		t.Errorf("a file in a directory named x.zip: %+v", si)
	}
	for _, p := range []string{filepath.Join(l.host, "real", "x.zip", "gone.trc"), filepath.Join(l.host, "real", "none.zip", "a.trc")} {
		si, _ := l.openFailed(p)
		if !strings.Contains(si.Error, p) || strings.Contains(si.Error, "inside the archive") {
			t.Errorf("%s: %q: want a missing file", p, si.Error)
		}
	}
}

// slowLab is a lab whose connection is the (fake) system ssh and whose
// transfers are slow (10 ms a line), to catch a job in its fetch phase.
type slowLab struct {
	*remoteLab
	logs string
}

func newSlowLab(t *testing.T) *slowLab {
	t.Helper()
	isolate(t)
	logs := fakeSSH(t)
	fakeEnv(t, "FAKE_SSH_NO_GZIP", "1")
	fakeEnv(t, "FAKE_SSH_SLOW", "0.01")
	e, ts := newServed(t)
	l := &slowLab{remoteLab: &remoteLab{t: t, e: e, ts: ts, host: t.TempDir(), jobs: watchJobs(t, ts)}, logs: logs}
	l.connect("lab", map[string]any{"host": "dbmint", "transport": "cli"})
	return l
}

// list makes the fake sftp list file p (the only file the host has).
func (l *slowLab) list(t *testing.T, p string) {
	t.Helper()
	ls := filepath.Join(t.TempDir(), "ls")
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	os.WriteFile(ls, []byte("-rw-r-----    1 54321    54321 "+strconv.FormatInt(fi.Size(), 10)+" Oct 25 09:11 "+p+"\n"), 0o644)
	fakeEnv(t, "FAKE_SFTP_LS", ls)
}

func waitSize(t *testing.T, p string, atLeast int64) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if fi, err := os.Stat(p); err == nil && fi.Size() >= atLeast {
			return
		}
	}
	t.Fatalf("%s never reached %d bytes", p, atLeast)
}

// tails are the byte offsets (1-based, as tail -c +N) of the fetches the
// fake ssh ran.
func tails(logs string) []int {
	var out []int
	for _, c := range sshtest.Calls(logs) {
		for _, a := range c.Args {
			if _, rest, ok := strings.Cut(a, "tail -c +"); ok {
				n, _, _ := strings.Cut(rest, " ")
				if v, err := strconv.Atoi(n); err == nil {
					out = append(out, v)
				}
			}
		}
	}
	return out
}

// TestOpenRemoteClose: closing a session that is still fetching cancels its
// job, leaves the partial copy and releases the copy, so the next open
// resumes it.
func TestOpenRemoteClose(t *testing.T) {
	t.Parallel()
	l := newSlowLab(t)
	src := l.put("stats_basic.trc", "t", "stats_basic.trc")
	want := read(t, src)
	l.list(t, src)

	o := l.open(src)
	local := o.Session.Paths[0]
	waitSize(t, local, 600)
	if r := call(t, l.ts, "DELETE", "/engine/sessions/"+o.Session.ID, nil); r.code != 204 {
		t.Fatalf("close: %d %s", r.code, r.body)
	}
	if j := waitJob(t, l.ts, o.Job.ID); j.State != JobCancelled || j.Phase != "fetch" {
		t.Errorf("job after the close: %+v", j)
	}
	partial := read(t, local)
	if len(partial) >= len(want) {
		t.Fatalf("the copy is complete (%d bytes)", len(partial))
	}
	fakeEnv(t, "FAKE_SSH_SLOW", "")
	l.ready(src)
	if got := read(t, local); !bytes.Equal(got, want) {
		t.Errorf("resumed copy differs (%d bytes, want %d)", len(got), len(want))
	}
}

// TestOpenRemoteCancel: DELETE /engine/jobs/{id} cancels the open in its
// fetch phase and keeps the partial copy; opening again resumes it.
func TestOpenRemoteCancel(t *testing.T) {
	t.Parallel()
	l := newSlowLab(t)
	src := l.put("stats_basic.trc", "t", "stats_basic.trc")
	want := read(t, src)
	l.list(t, src)

	o := l.open(src)
	local := o.Session.Paths[0]
	waitSize(t, local, 600)
	start := time.Now()
	if r := call(t, l.ts, "DELETE", "/engine/jobs/"+o.Job.ID, nil); r.code != 202 {
		t.Fatalf("cancel: %d %s", r.code, r.body)
	}
	si := l.e.wait(o.Session.ID)
	j := waitJob(t, l.ts, o.Job.ID)
	if si.State != SessionFailed || si.Error != "cancelled" || j.State != JobCancelled || j.Phase != "fetch" || time.Since(start) > 3*time.Second {
		t.Errorf("cancelled open: session %s %q, job %+v, after %s", si.State, si.Error, j, time.Since(start))
	}
	partial := read(t, local)
	if len(partial) < 600 || len(partial) >= len(want) || !bytes.HasPrefix(want, partial) {
		t.Fatalf("partial copy %d bytes of %d", len(partial), len(want))
	}
	if j.Total != int64(len(want)) {
		t.Errorf("total %d, want %d", j.Total, len(want))
	}

	// the next open continues at the size of the partial copy
	fakeEnv(t, "FAKE_SSH_SLOW", "")
	si = l.ready(src)
	if got := read(t, local); !bytes.Equal(got, want) {
		t.Fatalf("resumed copy differs (%d bytes, want %d)", len(got), len(want))
	}
	if tl := tails(l.logs); len(tl) < 2 || tl[len(tl)-1] != len(partial)+1 {
		t.Errorf("fetches at %v, want the last at %d", tl, len(partial)+1)
	}
	if si.Remote == nil {
		t.Errorf("no remote in %+v", si)
	}
}

// TestOpenRemoteTwice: a second open of a file that the first is still
// copying waits for it and then uses the copy: no 409, no second writer (the
// copy is the file, not the file twice), and a plain fetch of the same file
// does not collide with it.
func TestOpenRemoteTwice(t *testing.T) {
	t.Parallel()
	l := newSlowLab(t)
	src := l.put("stats_basic.trc", "t", "stats_basic.trc")
	want := read(t, src)
	l.list(t, src)

	a := l.open(src)
	waitSize(t, a.Session.Paths[0], 300)
	b := l.open(src)
	if a.Session.Paths[0] != b.Session.Paths[0] {
		t.Fatalf("copies %v and %v", a.Session.Paths, b.Session.Paths)
	}
	// a plain fetch of the same remote file goes to its own directory: no conflict
	r := call(t, l.ts, "POST", "/engine/connections/lab/fetch", map[string]any{"paths": []string{src}})
	if r.code != 202 {
		t.Errorf("fetch beside an open: %d %s", r.code, r.body)
	}
	time.Sleep(300 * time.Millisecond)
	if j := call(t, l.ts, "GET", "/engine/jobs", nil); !strings.Contains(string(j.body), b.Job.ID) {
		t.Fatalf("no job %s", b.Job.ID)
	}
	for _, j := range decode[struct{ Jobs []JobInfo }](t, call(t, l.ts, "GET", "/engine/jobs", nil).body).Jobs {
		if j.ID == b.Job.ID && (j.State != JobRunning || j.Phase != "fetch" || j.Done != 0) {
			t.Errorf("the second open is not waiting: %+v", j)
		}
	}
	fakeEnv(t, "FAKE_SSH_SLOW", "")
	sa, sb := l.e.wait(a.Session.ID), l.e.wait(b.Session.ID)
	if sa.State != SessionReady || sb.State != SessionReady || sa.Identity != sb.Identity || sa.Identity == "" {
		t.Fatalf("sessions %+v %+v", sa, sb)
	}
	if got := read(t, sa.Paths[0]); !bytes.Equal(got, want) {
		t.Errorf("the copy holds %d bytes, want %d", len(got), len(want))
	}
	// the first open copied from the start (and the plain fetch); the second found the copy complete and asked the
	// host for nothing but the size
	if tl := tails(l.logs); len(tl) != 2 || tl[0] != 1 || tl[1] != 1 {
		t.Errorf("fetches at %v, want the first open's and the plain fetch's, both from the start", tl)
	}
	for _, id := range []string{a.Job.ID, b.Job.ID} {
		if j := waitJob(t, l.ts, id); j.State != JobDone {
			t.Errorf("job %+v", j)
		}
	}
}

// TestOpenRemoteConnectionBusy: a connection is busy while an open of it
// fetches.
func TestOpenRemoteConnectionBusy(t *testing.T) {
	t.Parallel()
	l := newSlowLab(t)
	src := l.put("stats_basic.trc", "t", "stats_basic.trc")
	l.list(t, src)
	o := l.open(src)
	waitSize(t, o.Session.Paths[0], 300)
	if r := call(t, l.ts, "POST", "/engine/connections", map[string]any{"id": "lab", "kind": "ssh", "host": "other"}); r.code != 409 {
		t.Errorf("replace while fetching: %d %s", r.code, r.body)
	}
	// deleting it cancels the fetch
	if r := call(t, l.ts, "DELETE", "/engine/connections/lab", nil); r.code != 204 {
		t.Fatalf("delete: %d", r.code)
	}
	si := l.e.wait(o.Session.ID)
	if j := waitJob(t, l.ts, o.Job.ID); si.State != SessionFailed || j.State != JobCancelled {
		t.Errorf("session %s %q, job %+v", si.State, si.Error, j)
	}
}

// TestOpenRemoteChain: a trace that continues in another file of the host's
// directory is opened with it; one whose predecessor is not there says so.
func TestOpenRemoteChain(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	part1 := l.put("midtrace_start_part1.trc", "t", "cdb1_ora_134416_mtk_midtrace_start_part1.trc")
	part2 := l.put("midtrace_start.trc", "t", "cdb1_ora_134416_mtk_midtrace_start.trc")
	si := l.ready(part1)
	if len(si.Files) != 2 || si.Files[1].Name != filepath.Base(part2) || si.Files[1].Size != int64(len(read(t, part2))) {
		t.Fatalf("files %+v, want the first file and the part it continues in", si.Files)
	}
	if want := filepath.Join(filepath.Dir(si.Paths[0]), filepath.Base(part2)); si.Files[1].Path != want {
		t.Errorf("part copied to %s, want %s", si.Files[1].Path, want)
	}
	loc := l.e.srv.sessions[l.e.openReady([]string{part1}, nil)].Info()
	if a, b := reportText(t, l.ts, si.ID), reportText(t, l.ts, loc.ID); a != b || len(loc.Files) != 2 {
		t.Errorf("the chain opened remotely differs from the local one (%d, %d bytes)", len(a), len(b))
	}

	// the second file alone on a host that lacks the first (the cache entry of the pair is not this one's)
	lone := l.put("midtrace_start.trc", "lone", "cdb1_ora_134416_mtk_midtrace_start.trc")
	si = l.ready(lone)
	found := false
	d := doc(t, l.ts, si.ID)
	for _, n := range d.Diag.Notes {
		found = found || strings.Contains(n, "cdb1_ora_134416_mtk_midtrace_start.trc continues cdb1_ora_134416_mtk_midtrace_start_part1.trc: not found on the host")
	}
	if !found || len(si.Files) != 1 {
		t.Errorf("files %+v, notes %q", si.Files, d.Diag.Notes)
	}
}

// TestOpenRemoteShowsOrigin: the document of a remote session names the files as they are on the host
// (user@host:port:/path, the form the command line takes), never the copy in the cache; the session's own
// paths stay the copies. The document is built per open, so a hit on an entry indexed from a local file shows
// the origin too, and so do the chain parts, the JSON report and the comparison.
func TestOpenRemoteShowsOrigin(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	ci := decode[struct{ Connections []ConnectionInfo }](t, call(t, l.ts, "GET", "/engine/connections", nil).body).Connections[0]
	origin := func(p string) string { return "oracle@" + ci.Host + ":" + strconv.Itoa(ci.Port) + ":" + p }

	// the entry is indexed from a local file first: the remote open is a hit, and still shows the origin
	src := l.put("basic_binds.trc", "trace", "basic_binds.trc")
	l.e.openReady([]string{src}, nil)
	si := l.ready(src)
	if !si.Hit {
		t.Fatalf("want a cache hit (the fixture was opened locally first): %+v", si)
	}
	d := doc(t, l.ts, si.ID)
	if len(d.File.Files) != 1 || d.File.Files[0].Path != origin(src) || d.File.Files[0].Name != "basic_binds.trc" {
		t.Errorf("document files %+v, want %s", d.File.Files, origin(src))
	}
	var top struct{ File struct{ Path string } }
	if r := call(t, l.ts, "GET", "/s/"+si.ID+"/api/doc", nil); json.Unmarshal(r.body, &top) != nil || top.File.Path != origin(src) {
		t.Errorf("document path %q, want %s", top.File.Path, origin(src))
	}
	if strings.Contains(string(call(t, l.ts, "GET", "/s/"+si.ID+"/api/doc", nil).body), l.e.cache) {
		t.Errorf("the document names the cache")
	}
	if !strings.HasPrefix(si.Paths[0], l.e.cache) {
		t.Errorf("the session's paths are the copies: %v", si.Paths)
	}
	r := call(t, l.ts, "GET", "/s/"+si.ID+"/api/report?format=json", nil)
	if r.code != 200 || !strings.Contains(string(r.body), origin(src)) || strings.Contains(string(r.body), l.e.cache) {
		t.Errorf("json report: %d, origin shown %v, cache named %v", r.code, strings.Contains(string(r.body), origin(src)), strings.Contains(string(r.body), l.e.cache))
	}

	// a chain: the part is shown under its remote name too
	part1 := l.put("midtrace_start_part1.trc", "t", "cdb1_ora_134416_mtk_midtrace_start_part1.trc")
	part2 := l.put("midtrace_start.trc", "t", "cdb1_ora_134416_mtk_midtrace_start.trc")
	ch := l.ready(part1)
	cd := doc(t, l.ts, ch.ID)
	if len(cd.File.Files) != 2 || cd.File.Files[0].Path != origin(part1) || cd.File.Files[1].Path != origin(part2) {
		t.Errorf("chain files %+v, want %s and %s", cd.File.Files, origin(part1), origin(part2))
	}

	// the comparison of two remote sessions
	other := l.ready(l.put("io_waits.trc", "trace", "io_waits.trc"))
	r = call(t, l.ts, "GET", "/engine/compare?a="+si.ID+"&b="+other.ID, nil)
	if r.code != 200 || strings.Contains(string(r.body), l.e.cache) || !strings.Contains(string(r.body), origin(src)) {
		t.Errorf("comparison: %d, cache named %v", r.code, strings.Contains(string(r.body), l.e.cache))
	}

	// a local session of the same bytes shows its own path
	loc := l.e.openReady([]string{si.Paths[0]}, nil)
	if got := doc(t, l.ts, loc).File.Files[0].Path; got != si.Paths[0] {
		t.Errorf("a local open shows %s, want its path %s", got, si.Paths[0])
	}
}

// openFailed posts the open of remote paths and returns the failed session and its job's last event.
func (l *remoteLab) openFailed(paths ...string) (SessionInfo, JobInfo) {
	l.t.Helper()
	o := l.open(paths...)
	si := l.e.wait(o.Session.ID)
	if si.State != SessionFailed {
		l.t.Fatalf("session %s (%s), want failed", si.State, si.Error)
	}
	evs := l.jobs.of(l.t, o.Job.ID)
	return si, evs[len(evs)-1]
}

// TestOpenRemoteOffline: the host is away (here the ssh server is stopped, so the dial is refused) and the file
// has a complete copy from an earlier open: the open reads the copy. It says so (the session's remote, the job's
// phase, a note in the document), its identities are those of the online open of the same bytes (a cache hit),
// and the host is asked for nothing more.
func TestOpenRemoteOffline(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	src := l.put("basic_binds.trc", "trace", "basic_binds.trc")
	online := l.ready(src)
	if online.Remote == nil || online.Remote.Offline || online.Remote.CopiedAt != "" || online.Remote.OfflineError != "" {
		t.Fatalf("an open with the host there: remote %+v", online.Remote)
	}
	local := online.Paths[0]
	mk, ok := remote.ReadMark(local)
	if !ok || mk.Size != int64(len(read(t, src))) {
		t.Fatalf("the open left no marker on its copy: %+v %v", mk, ok)
	}

	l.srv.Close()
	o := l.open(src)
	si := l.e.wait(o.Session.ID)
	if si.State != SessionReady {
		t.Fatalf("offline open: %s (%s)", si.State, si.Error)
	}
	r := si.Remote
	if r == nil || !r.Offline || r.Connection != "lab" || !slices.Equal(r.Paths, []string{src}) {
		t.Fatalf("remote %+v", r)
	}
	copied, err := time.Parse(time.RFC3339, r.CopiedAt)
	if err != nil || copied.Unix() != mk.CopiedAt.Unix() {
		t.Errorf("copiedAt %q, want the copy's time %s (%v)", r.CopiedAt, mk.CopiedAt.UTC().Format(time.RFC3339), err)
	}
	if !strings.Contains(r.OfflineError, "refused") && !strings.Contains(r.OfflineError, "dial") {
		t.Errorf("offlineError %q", r.OfflineError)
	}
	if !si.Hit || si.Identity != online.Identity || si.CacheIdentity != online.CacheIdentity || si.Identity == "" {
		t.Errorf("offline %+v vs online identity %s cache %s: want the same, from the cache", si, online.Identity, online.CacheIdentity)
	}
	if !slices.Equal(si.Paths, online.Paths) {
		t.Errorf("paths %v, want the copy %v", si.Paths, online.Paths)
	}
	// the job: the phase says so, then the usual ones; its message names the host and the copy
	evs := l.jobs.of(t, o.Job.ID)
	if ph := phases(evs); !slices.Equal(ph, []string{"fetch", "offline", "open", "ready"}) {
		t.Errorf("phases %v", ph)
	}
	for _, j := range evs {
		if j.Phase == "offline" && (!strings.Contains(j.Message, "unreachable") || !strings.Contains(j.Message, "copy made")) {
			t.Errorf("offline event %+v", j)
		}
	}
	// the document shows the origin as ever and carries a note
	d := doc(t, l.ts, si.ID)
	if len(d.File.Files) != 1 || !strings.HasSuffix(d.File.Files[0].Path, ":"+src) || strings.Contains(d.File.Files[0].Path, l.e.cache) {
		t.Errorf("document files %+v", d.File.Files)
	}
	found := false
	for _, n := range d.Diag.Notes {
		found = found || (strings.Contains(n, "is unreachable") && strings.Contains(n, "the copy made"))
	}
	if !found {
		t.Errorf("notes %q", d.Diag.Notes)
	}
	// the answers are those of the online open
	if a, b := reportText(t, l.ts, si.ID), reportText(t, l.ts, online.ID); a != b || a == "" {
		t.Errorf("the offline report differs (%d, %d bytes)", len(a), len(b))
	}
	if !bytes.Equal(read(t, local), read(t, src)) {
		t.Errorf("the copy changed")
	}
	// the session reads as it did when the host was there once the host is back: a reopen is online again
	if got := decode[SessionInfo](t, call(t, l.ts, "GET", "/engine/sessions/"+si.ID, nil).body); got.Remote == nil || !got.Remote.Offline {
		t.Errorf("session info %+v", got.Remote)
	}
}

// TestOpenRemoteOfflineNeedsEveryCopy: all or nothing. One file of the request without a complete copy (never
// copied, cancelled halfway, changed since) fails the open with the connection error and names the file; a
// failed login is not "away", whatever copies there are.
func TestOpenRemoteOfflineNeedsEveryCopy(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	a := l.put("basic_binds.trc", "trace", "a.trc")
	b := l.put("io_waits.trc", "trace", "b.trc")
	c := l.put("level_1.trc", "trace", "c.trc") // never opened
	on := l.ready(a, b)
	la, lb := on.Paths[0], on.Paths[1]
	l.srv.Close()

	if si := l.e.wait(l.open(a, b).Session.ID); si.State != SessionReady || !si.Remote.Offline || !si.Hit {
		t.Fatalf("both copies complete: %+v %+v", si, si.Remote)
	}
	// a file never copied
	si, _ := l.openFailed(a, b, c)
	if !strings.Contains(si.Error, c) || strings.Contains(si.Error, a+",") || !strings.Contains(si.Error, "no complete copy") || !(strings.Contains(si.Error, "refused") || strings.Contains(si.Error, "dial")) {
		t.Errorf("error %q: want the connection error and %s", si.Error, c)
	}
	// a copy cancelled halfway (its marker is gone, whatever its size)
	os.Remove(remote.MarkPath(lb))
	os.Truncate(lb, 1000)
	si, j := l.openFailed(a, b)
	if !strings.Contains(si.Error, b) || strings.Contains(si.Error, "a.trc") || j.State != JobFailed || !strings.Contains(j.Message, b) {
		t.Errorf("a partial copy: error %q, job %+v", si.Error, j)
	}
	if fi, _ := os.Stat(lb); fi.Size() != 1000 {
		t.Errorf("a failed offline open changed the copy")
	}
	// a copy whose marker is there but whose size is not the recorded one
	mk, _ := os.ReadFile(remote.MarkPath(la))
	os.WriteFile(la, append(read(t, la), '\n'), 0o600)
	os.WriteFile(remote.MarkPath(lb), mk, 0o600) // a marker copied over another file's: not its size
	si, _ = l.openFailed(a)
	if !strings.Contains(si.Error, a) {
		t.Errorf("a copy that grew: %q", si.Error)
	}
}

// TestOpenRemoteNotAway: what is not "the host could not be reached" fails as it did, with copies or not.
func TestOpenRemoteNotAway(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	src := l.put("basic_binds.trc", "trace", "basic_binds.trc")
	l.ready(src)
	// a refused login: another host answers on the connection's name, and wants another password
	other := sshtest.Start(t, sshtest.Options{Password: "other"})
	l.connect("lab", map[string]any{"host": other.Host, "port": other.Port, "user": "oracle", "transport": "lib"})
	si, _ := l.openFailed(src)
	if !strings.Contains(si.Error, "authenticate") && !strings.Contains(si.Error, "password") {
		t.Errorf("a wrong password: %q", si.Error)
	}
	if strings.Contains(si.Error, "no complete copy") {
		t.Errorf("the copy was looked at for a refused login: %q", si.Error)
	}
	// a file that is gone from the host (the host answers: no such file)
	l.connect("lab", map[string]any{"host": l.srv.Host, "port": l.srv.Port, "user": "oracle", "transport": "lib"})
	os.Remove(src)
	si, _ = l.openFailed(src)
	if !strings.Contains(si.Error, src) || strings.Contains(si.Error, "no complete copy") {
		t.Errorf("a file that is gone: %q", si.Error)
	}
	// a directory
	si, _ = l.openFailed(filepath.Dir(src))
	if strings.Contains(si.Error, "no complete copy") {
		t.Errorf("a directory: %q", si.Error)
	}
}

// TestOpenRemoteOfflineChain: the parts an online open copied are used as they are when the host is away, shown
// under their remote names; a part without a marker is read too, with a note; the same identities as online.
func TestOpenRemoteOfflineChain(t *testing.T) {
	t.Parallel()
	l := newRemoteLab(t)
	part1 := l.put("midtrace_start_part1.trc", "t", "cdb1_ora_134416_mtk_midtrace_start_part1.trc")
	part2 := l.put("midtrace_start.trc", "t", "cdb1_ora_134416_mtk_midtrace_start.trc")
	on := l.ready(part1)
	if len(on.Files) != 2 {
		t.Fatalf("online files %+v", on.Files)
	}
	copy2 := on.Files[1].Path
	if _, ok := remote.ReadMark(copy2); !ok {
		t.Fatalf("the chain part has no marker")
	}
	lone := l.put("midtrace_start.trc", "lone", "cdb1_ora_134416_mtk_midtrace_start.trc")
	lo := l.ready(lone)
	srvNote := false
	for _, n := range doc(t, l.ts, lo.ID).Diag.Notes {
		srvNote = srvNote || strings.Contains(n, "not found on the host")
	}
	l.srv.Close()
	si := l.e.wait(l.open(part1).Session.ID)
	if si.State != SessionReady || !si.Remote.Offline || len(si.Files) != 2 || si.Files[1].Path != copy2 || !si.Hit || si.Identity != on.Identity || si.CacheIdentity != on.CacheIdentity {
		t.Fatalf("offline chain: %+v (remote %+v), online %+v", si, si.Remote, on)
	}
	d := doc(t, l.ts, si.ID)
	if len(d.File.Files) != 2 || !strings.HasSuffix(d.File.Files[1].Path, ":"+part2) {
		t.Errorf("document files %+v, want the part under its remote name", d.File.Files)
	}
	for _, n := range d.Diag.Notes {
		if strings.Contains(n, "not known to be complete") {
			t.Errorf("a part with a marker is noted as incomplete: %q", n)
		}
	}
	// a part whose copy was cancelled halfway: it is read as it is, and the note says so
	os.Remove(remote.MarkPath(copy2))
	si = l.e.wait(l.open(part1).Session.ID)
	d = doc(t, l.ts, si.ID)
	found := false
	for _, n := range d.Diag.Notes {
		found = found || strings.Contains(n, "not known to be complete")
	}
	if si.State != SessionReady || len(si.Files) != 2 || !found {
		t.Errorf("part without a marker: %s files %+v notes %q", si.State, si.Files, d.Diag.Notes)
	}
	// the part that was never copied (the first file of the pair alone on the host): read without it, with a note
	si = l.e.wait(l.open(lone).Session.ID)
	d = doc(t, l.ts, si.ID)
	found = false
	for _, n := range d.Diag.Notes {
		found = found || strings.Contains(n, "no copy of it here")
	}
	if si.State != SessionReady || !si.Remote.Offline || len(si.Files) != 1 || !found || !srvNote {
		t.Errorf("part never copied: %s files %+v notes %q (online note %v)", si.State, si.Files, d.Diag.Notes, srvNote)
	}
}
