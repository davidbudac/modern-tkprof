package engine

import (
	"bufio"
	"net/http"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/davidbudac/modern-tkprof/internal/analyze"
	"github.com/davidbudac/modern-tkprof/internal/assist"
	"github.com/davidbudac/modern-tkprof/internal/cut"
	"github.com/davidbudac/modern-tkprof/internal/diag"
	"github.com/davidbudac/modern-tkprof/internal/opt"
	"github.com/davidbudac/modern-tkprof/internal/peek"
	"github.com/davidbudac/modern-tkprof/internal/remote"
	"github.com/davidbudac/modern-tkprof/internal/report"
)

// The contract test reads api/engine.openapi.yaml with a line scanner (no
// YAML dependency): the file keeps 2-space indentation, one mapping key per
// line, and block scalars (`|`) only for text.

const contractFile = "../../api/engine.openapi.yaml"

type yamlKey struct {
	indent int
	key    string
	value  string
}

var yamlKeyRe = regexp.MustCompile(`^( *)("[^"]*"|[^\s#"\-][^:]*):(?: (.*))?$`)

// readYAMLKeys returns the mapping keys of the file in order, skipping list
// items, comments and the text of block scalars.
func readYAMLKeys(t *testing.T) []yamlKey {
	t.Helper()
	f, err := os.Open(contractFile)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var out []yamlKey
	block := -1 // indent of the key whose block scalar is being skipped
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		trimmed := strings.TrimLeft(line, " ")
		indent := len(line) - len(trimmed)
		if trimmed == "" {
			continue
		}
		if block >= 0 {
			if indent > block {
				continue
			}
			block = -1
		}
		if strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.Contains(line, "\t") {
			t.Fatalf("tab in %s: %q", contractFile, line)
		}
		m := yamlKeyRe.FindStringSubmatch(line)
		if m == nil {
			continue // list items and their continuation
		}
		if indent%2 != 0 {
			t.Fatalf("odd indentation in %s: %q", contractFile, line)
		}
		k := yamlKey{indent: indent, key: strings.Trim(m[2], `"`), value: strings.TrimSpace(m[3])}
		if v := k.value; v == "|" || v == ">" || v == "|-" || v == ">-" {
			block = indent
		}
		out = append(out, k)
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// children are the indexes of the direct child keys of keys[i] (i = -1: the
// top level).
func children(keys []yamlKey, i int) []int {
	parent := -2
	if i >= 0 {
		parent = keys[i].indent
	}
	var out []int
	want := -1
	for j := i + 1; j < len(keys); j++ {
		if keys[j].indent <= parent {
			break
		}
		if want < 0 {
			want = keys[j].indent
		}
		if keys[j].indent == want {
			out = append(out, j)
		}
	}
	return out
}

// lookup finds the key at path (from the top level); -1 if there is none.
func lookup(keys []yamlKey, path ...string) int {
	i := -1
	for _, p := range path {
		found := -1
		for _, c := range children(keys, i) {
			if keys[c].key == p {
				found = c
				break
			}
		}
		if found < 0 {
			return -1
		}
		i = found
	}
	return i
}

// contractRoutes are "METHOD /path" of every operation under paths.
func contractRoutes(t *testing.T, keys []yamlKey) []string {
	t.Helper()
	p := lookup(keys, "paths")
	if p < 0 {
		t.Fatal("no paths")
	}
	methods := map[string]bool{"get": true, "post": true, "put": true, "patch": true, "delete": true, "head": true, "options": true}
	var out []string
	for _, c := range children(keys, p) {
		path := keys[c].key
		if keys[c].indent != 2 || !strings.HasPrefix(path, "/") {
			t.Errorf("paths: %q at indent %d", path, keys[c].indent)
		}
		n := 0
		for _, m := range children(keys, c) {
			if methods[keys[m].key] {
				out = append(out, strings.ToUpper(keys[m].key)+" "+path)
				n++
			}
		}
		if n == 0 {
			t.Errorf("paths: %s has no operation", path)
		}
	}
	return out
}

// TestContractRoutes: the routes the engine serves are exactly the ones the
// OpenAPI file documents.
func TestContractRoutes(t *testing.T) {
	t.Parallel()
	keys := readYAMLKeys(t)
	doc := contractRoutes(t, keys)
	e := newEnv(t)
	have := e.srv.Routes()
	for _, list := range [][]string{doc, have} {
		s := slices.Clone(list)
		slices.Sort(s)
		if d := slices.Compact(s); len(d) != len(list) {
			t.Errorf("duplicate routes in %v", list)
		}
	}
	for _, r := range have {
		if !slices.Contains(doc, r) {
			t.Errorf("route %s is not documented in %s", r, contractFile)
		}
	}
	for _, r := range doc {
		if !slices.Contains(have, r) {
			t.Errorf("%s documents %s, which the engine does not serve", contractFile, r)
		}
	}
	if n := len(slices.DeleteFunc(slices.Clone(have), func(r string) bool { return !strings.Contains(r, sessionPrefix+"/api/") })); n != 53 {
		t.Errorf("%d session routes, want doc, report, the 23 slice endpoints, the 12 line endpoints, the 3 cut endpoints, ref (status, apply, script, paste), brief, the assist tools, the 2 opt routes and the 5 diag routes", n)
	}
}

// TestRoutesServed: every route of Routes reaches a handler (no catch-all
// 404) on a live engine.
func TestRoutesServed(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	sid := e.openReady([]string{traces + "io_waits.trc"}, nil)
	sub := strings.NewReplacer("{id}", "x", "{identity}", strings.Repeat("0", 64))
	for _, r := range e.srv.Routes() {
		method, path, _ := strings.Cut(r, " ")
		if path == "/engine/events" {
			continue // a stream; TestOpenEvents
		}
		if strings.HasPrefix(path, sessionPrefix+"/") {
			path = strings.Replace(path, "{id}", sid, 1)
		} else {
			path = sub.Replace(path)
		}
		g := e.req(method, path, nil)
		if bytes := string(g.body); strings.Contains(bytes, "no route") || g.code == http.StatusMethodNotAllowed || bytes == "404 page not found\n" {
			t.Errorf("%s %s: not routed (%d %s)", method, path, g.code, g.body)
		}
	}
}

// TestContractProtocol: the file's protocol is Protocol.
func TestContractProtocol(t *testing.T) {
	t.Parallel()
	keys := readYAMLKeys(t)
	want := strconv.Itoa(Protocol)
	if i := lookup(keys, "x-mtkprof-protocol"); i < 0 || keys[i].value != want {
		t.Errorf("x-mtkprof-protocol is not %s", want)
	}
	if i := lookup(keys, "info", "version"); i < 0 || strings.Trim(keys[i].value, `"`) != want {
		t.Errorf("info.version is not %q", want)
	}
	if i := lookup(keys, "openapi"); i < 0 || !strings.HasPrefix(keys[i].value, "3.1") {
		t.Errorf("not OpenAPI 3.1")
	}
}

// jsonFields are the JSON names of the fields of a struct type; the fields of
// an embedded struct without a name of its own count as the struct's.
func jsonFields(typ reflect.Type) []string {
	var have []string
	for i := 0; i < typ.NumField(); i++ {
		f := typ.Field(i)
		tag, _, _ := strings.Cut(f.Tag.Get("json"), ",")
		switch {
		case f.Anonymous && tag == "" && f.Type.Kind() == reflect.Struct:
			have = append(have, jsonFields(f.Type)...)
		case tag != "" && tag != "-":
			have = append(have, tag)
		}
	}
	return have
}

// TestContractSchemas: the control-plane schemas have exactly the JSON
// fields of the Go types, the error codes are the engine's, and every $ref
// resolves.
func TestContractSchemas(t *testing.T) {
	t.Parallel()
	keys := readYAMLKeys(t)
	for name, v := range map[string]any{
		"Health": Health{}, "CacheHealth": CacheHealth{}, "JobInfo": JobInfo{}, "FileInfo": FileInfo{},
		"SessionInfo": SessionInfo{}, "SessionRemote": SessionRemote{}, "SessionEvent": SessionEvent{}, "PromptEvent": PromptEvent{}, "LogEvent": LogEvent{},
		"CacheItem": CacheItem{}, "CacheList": CacheList{}, "CacheWipe": CacheWipe{}, "SessionOptions": SessionOptions{},
		"ToolInfo": assist.Info{}, "BackendInfo": assist.BackendInfo{}, "BriefRequest": BriefRequest{}, "BriefOptions": BriefOptions{}, "BriefScope": BriefScope{}, "Note": report.Note{}, "NoteStmt": report.NoteStmt{},
		"ConversationRequest": ConversationRequest{}, "MessageRequest": MessageRequest{}, "Provider": assist.Provider{}, "View": assist.View{},
		"ConversationInfo": assist.ConversationInfo{}, "Usage": assist.Usage{}, "Intent": assist.Intent{}, "PivotIntent": assist.PivotIntent{},
		"TextEvent": assist.TextEvent{}, "ToolCallEvent": assist.ToolCallEvent{}, "ToolResultEvent": assist.ToolResultEvent{}, "IntentEvent": assist.IntentEvent{},
		"UsageEvent": assist.UsageEvent{}, "StateEvent": assist.StateEvent{}, "DoneEvent": assist.DoneEvent{}, "ErrorEvent": assist.ErrorEvent{},
		"StmtStats": analyze.StmtStats{}, "ScopeProfile": analyze.ScopeProfile{},
		"Experiences": analyze.Experiences{}, "ExpSession": analyze.ExpSession{}, "Experience": analyze.Experience{}, "ExpStmt": analyze.ExpStmt{},
		"ExpEvent": analyze.ExpEvent{}, "ExpComponent": analyze.ExpComponent{}, "CallStats": analyze.CallStats{}, "Link": analyze.Link{},
		"IOMap": analyze.IOMap{}, "IOMapFile": analyze.IOMapFile{}, "IOHot": analyze.IOHot{}, "IOHotRun": analyze.IOHotRun{},
		"IOObjStat": analyze.IOObjStat{}, "IOStmtStat": analyze.IOStmtStat{}, "IODensity": analyze.IODensity{}, "IODensityPanel": analyze.IODensityPanel{},
		"Gaps": analyze.Gaps{}, "GapCell": analyze.GapCell{}, "GapEvent": analyze.GapEvent{}, "GapRow": analyze.GapRow{},
		"RefCounts": report.RefCounts{}, "RefStatus": RefStatus{}, "RefScript": RefScript{}, "RefPasteRequest": RefPasteRequest{}, "RefPasted": RefPasted{},
		"CutPlan": cut.Plan{}, "CutPiece": cut.Piece{}, "CutRun": cut.Run{}, "CutFileRuns": cut.FileRuns{}, "CutStmt": cut.StmtCut{}, "CutCheck": cut.Check{},
		"ListedFile": ListedFile{}, "FileList": FileList{}, "TracePeek": peek.Summary{}, "PeekSession": peek.Session{}, "PeekSection": peek.SectionCount{},
		"OptDoc": report.OptDoc{}, "OptDigest": report.OptDigest{}, "OptLines": report.OptLines{}, "OptRange": opt.Range{},
		"OptFile": opt.File{}, "OptDumpInfo": opt.DumpInfo{}, "OptDump": opt.Dump{}, "OptNode": opt.Node{}, "OptVerdict": opt.Verdict{},
		"OptLandmark": opt.Landmark{}, "OptFold": opt.Fold{}, "OptRun": opt.Run{}, "OptSQL": opt.SQL{}, "OptPlan": opt.Plan{},
		"OptPlanRow": opt.PlanRow{}, "OptPlanQB": opt.PlanQB{}, "OptPlanPred": opt.PlanPred{}, "OptTerm": opt.Term{},
		"OptBanner": opt.Banner{}, "OptHint": opt.Hint{}, "OptBind": opt.Bind{}, "OptParam": opt.Param{},
		"DiagDoc": report.DiagDoc{}, "DiagDigest": diag.Digest{}, "DiagFile": diag.File{}, "DiagSection": diag.Section{}, "DiagIncident": diag.Incident{},
		"DiagNode": diag.Node{}, "DiagOutline": diag.Outline{},
		"DiagHeapReading": diag.HeapReading{}, "DiagHeapFlags": diag.HeapFlags{}, "DiagHeapContents": diag.HeapContents{}, "DiagHeapCheck": diag.HeapCheck{}, "DiagHeapType": diag.HeapType{},
		"DiagHeapVariant": diag.HeapVariant{}, "DiagHeapComment": diag.HeapComment{}, "DiagHeapTypeShare": diag.HeapTypeShare{}, "DiagHeapOther": diag.HeapOther{},
		"DiagHeapFreeLists": diag.HeapFreeLists{}, "DiagHeapBucket": diag.HeapBucket{}, "DiagHeapReserved": diag.HeapReserved{}, "DiagHeapPermanent": diag.HeapPermanent{},
		"DiagHeapUnpinned": diag.HeapUnpinned{}, "DiagHeapSub": diag.HeapSub{}, "DiagHeapLargest": diag.HeapLargest{}, "DiagHeapRun": diag.HeapRun{}, "DiagHeapLines": diag.HeapLines{},
		"DiagPGASummary": diag.PGASummary{}, "DiagPGAUse": diag.PGAUse{}, "DiagPGASize": diag.PGASize{}, "DiagPGABlock": diag.PGABlock{}, "DiagPGABlockRow": diag.PGABlockRow{},
		"DiagPGAInstance": diag.PGAInstance{}, "DiagPGAProcesses": diag.PGAProcesses{}, "DiagPGAProc": diag.PGAProc{}, "DiagPGASession": diag.PGASession{},
		"DiagPGAEstimated": diag.PGAEstimated{}, "DiagPGAKV": diag.PGAKV{}, "DiagPGADetail": diag.PGADetail{},
		"DiagCallStack": diag.CallStack{}, "DiagDumpStart": diag.DumpStart{}, "DiagDumpLine": diag.DumpLine{}, "DiagDumpError": diag.DumpError{}, "DiagDumpSignal": diag.DumpSignal{},
		"DiagDumpIncident": diag.DumpIncident{}, "DiagDumpStatement": diag.DumpStatement{}, "DiagPLSQLFrame": diag.PLSQLFrame{}, "DiagStackFrame": diag.StackFrame{},
		"DiagDumpCursor": diag.DumpCursor{}, "DiagDumpBind": diag.DumpBind{}, "DiagDumpLink": diag.DumpLink{},
		"DiagProcState": diag.ProcState{}, "DiagProcInfo": diag.ProcInfo{}, "DiagProcSession": diag.ProcSession{}, "DiagProcWait": diag.ProcWait{}, "DiagWaitEntry": diag.WaitEntry{},
		"DiagSessionRef": diag.SessionRef{}, "DiagProcWaiter": diag.ProcWaiter{}, "DiagRowWait": diag.RowWait{}, "DiagWaitHistory": diag.WaitHistory{}, "DiagProcObjects": diag.ProcObjects{},
		"DiagObjectType": diag.ObjectType{}, "DiagProcEnqueue": diag.ProcEnqueue{}, "DiagProcTransaction": diag.ProcTransaction{}, "DiagBlockRow": diag.BlockRow{},
		"DiagProcDMLLock": diag.ProcDMLLock{}, "DiagProcLibObject": diag.ProcLibObject{},
		"DiagSysState": diag.SysState{}, "DiagSysCaller": diag.SysCaller{}, "DiagSysCounts": diag.SysCounts{}, "DiagSysProc": diag.SysProc{}, "DiagSysTreeNode": diag.SysTreeNode{},
		"DiagHangReading": diag.HangReading{}, "DiagHangListed": diag.HangListed{}, "DiagHangChain": diag.HangChain{}, "DiagHangSession": diag.HangSession{}, "DiagHangWait": diag.HangWait{},
		"DiagHangNodes": diag.HangNodes{}, "DiagHangNode": diag.HangNode{}, "DiagHangDumps": diag.HangDumps{},
		"DiagSGASummary": diag.SGASummary{}, "DiagMemError": diag.MemError{}, "DiagSGARequest": diag.SGARequest{}, "DiagSGAPool": diag.SGAPool{}, "DiagSGAUse": diag.SGAUse{}, "DiagSGAName": diag.SGAName{}, "DiagSGAPDB": diag.SGAPDB{}, "DiagSGAExtents": diag.SGAExtents{}, "DiagSGAReserved": diag.SGAReserved{}, "DiagSGAStateObj": diag.SGAStateObj{}, "DiagSGACount": diag.SGACount{}, "DiagSGAStateRow": diag.SGAStateRow{}, "DiagSGAComponent": diag.SGAComponent{}, "DiagPGALimit": diag.PGALimit{},
		"DiagPX": diag.PXReading{}, "DiagPXRun": diag.PXRun{}, "DiagPXQueue": diag.PXQueue{}, "DiagPXReduction": diag.PXReduction{}, "DiagPXStep": diag.PXStep{},
		"DiagPXServer": diag.PXServer{}, "DiagPXObject": diag.PXObject{}, "DiagPXWork": diag.PXWork{}, "DiagPXShare": diag.PXShare{}, "DiagPXCount": diag.PXCount{},
		"DiagDeadlock": diag.Deadlock{}, "DiagDeadlockGraph": diag.DeadlockGraph{}, "DiagDeadlockRow": diag.DeadlockRow{}, "DiagDeadlockParty": diag.DeadlockParty{},
		"DiagDeadlockCycle": diag.DeadlockCycle{}, "DiagDeadlockEdge": diag.DeadlockEdge{}, "DiagDeadlockSession": diag.DeadlockSession{}, "DiagDeadlockVictim": diag.DeadlockVictim{},
		"DiagDeadlockRowsWaited": diag.DeadlockRowsWaited{}, "DiagDeadlockRowWaits": diag.DeadlockRowWaits{}, "DiagDeadlockDump": diag.DeadlockDump{}, "DiagPath": diag.Path{},
		"LockWaits": analyze.LockWaits{}, "LockWait": analyze.LockWait{},
		"ExecSwarm": analyze.ExecSwarm{}, "ExecSwarmRow": analyze.ExecSwarmRow{},
		"CursorLives": analyze.CursorLives{}, "CursorLife": analyze.CursorLife{}, "CursorStmtStat": analyze.CursorStmtStat{},
	} {
		p := lookup(keys, "components", "schemas", name, "properties")
		if p < 0 {
			t.Errorf("schema %s: no properties", name)
			continue
		}
		var doc []string
		for _, c := range children(keys, p) {
			doc = append(doc, keys[c].key)
		}
		have := jsonFields(reflect.TypeOf(v))
		slices.Sort(doc)
		slices.Sort(have)
		if !slices.Equal(doc, have) {
			t.Errorf("schema %s has %v, the Go type %v", name, doc, have)
		}
	}
	i := lookup(keys, "components", "schemas", "ErrorCode", "enum")
	codes := []Code{CodeBadRequest, CodeUnauthorized, CodeNotFound, CodeConflict, CodeCancelled, CodeNeedsPrompt, CodeInternal, CodeRemote}
	var want []string
	for _, c := range codes {
		want = append(want, string(c))
	}
	if i < 0 || keys[i].value != "["+strings.Join(want, ", ")+"]" {
		t.Errorf("ErrorCode enum is not %v", want)
	}
	for name, want := range map[string][]string{
		"TurnErrorCode":     {assist.CodeCancelled, assist.CodeSessionClosed, assist.CodeNoKey, assist.CodeAuth, assist.CodeProvider, assist.CodeTooManySteps, assist.CodeInternal},
		"ConversationState": {string(assist.StateIdle), string(assist.StateRunning), string(assist.StateWaitingKey), string(assist.StateCancelled), string(assist.StateFailed)},
	} {
		if i := lookup(keys, "components", "schemas", name, "enum"); i < 0 || keys[i].value != "["+strings.Join(want, ", ")+"]" {
			t.Errorf("%s enum is not %v", name, want)
		}
	}
	if i := lookup(keys, "components", "schemas", "PromptEvent", "properties", "kind", "enum"); i < 0 ||
		keys[i].value != "["+strings.Join([]string{remote.KindPassword, remote.KindPassphrase, remote.KindOTP, remote.KindHostKey, remote.KindConfirm, remote.KindAPIKey}, ", ")+"]" {
		t.Errorf("PromptEvent kind enum is not the prompt kinds")
	}
	for typ, schema := range map[string]string{"text": "TextEvent", "tool_call": "ToolCallEvent", "tool_result": "ToolResultEvent", "intent": "IntentEvent",
		"usage": "UsageEvent", "state": "StateEvent", "done": "DoneEvent", "error": "ErrorEvent"} {
		if i := lookup(keys, "components", "schemas", schema, "properties", "type", "const"); i < 0 || keys[i].value != typ {
			t.Errorf("%s: type is not %q", schema, typ)
		}
		if i := lookup(keys, "components", "schemas", "TurnEvent", "discriminator", "mapping", typ); i < 0 || keys[i].value != `"#/components/schemas/`+schema+`"` {
			t.Errorf("TurnEvent maps %s elsewhere", typ)
		}
	}

	b, err := os.ReadFile(contractFile)
	if err != nil {
		t.Fatal(err)
	}
	refs := regexp.MustCompile(`\$ref: "#/([^"]+)"`).FindAllStringSubmatch(string(b), -1)
	if len(refs) < 50 {
		t.Fatalf("only %d refs", len(refs))
	}
	for _, m := range refs {
		if lookup(keys, strings.Split(m[1], "/")...) < 0 {
			t.Errorf("$ref %s does not resolve", m[1])
		}
	}
}
