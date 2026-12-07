package planviz

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// TestVendoredPage: the page is the one SOURCE describes and loads nothing
// from the network by default (scripts/sync-planviz.mjs checks the same).
func TestVendoredPage(t *testing.T) {
	html, err := Page()
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^html: (\d+) bytes`).FindStringSubmatch(Source)
	if m == nil {
		t.Fatalf("SOURCE has no html size:\n%s", Source)
	}
	if n, _ := strconv.Atoi(m[1]); n != len(html) {
		t.Errorf("page is %d bytes, SOURCE says %d", len(html), n)
	}
	if !strings.Contains(Source, "commit: ") {
		t.Error("SOURCE names no commit")
	}
	for _, bad := range []string{"data-goatcounter", "gc.zgo.at/count", "fonts.googleapis.com/css", "rel=\"manifest\""} {
		if bytes.Contains(html, []byte(bad)) {
			t.Errorf("page contains %q", bad)
		}
	}
	if regexp.MustCompile(`(?i)<script\b[^>]*\bsrc\s*=`).Match(html) {
		t.Error("page loads an external script")
	}
	scripts := InlineScripts(html)
	if len(scripts) == 0 {
		t.Fatal("no inline script found: the CSP would block the page")
	}
	csp := CSP(scripts)
	if src := strings.SplitN(strings.SplitN(csp, "script-src", 2)[1], ";", 2)[0]; strings.Contains(src, "unsafe") {
		t.Errorf("script-src allows unsafe code: %s", src)
	}
	if len(scripts[0]) < 100_000 {
		t.Errorf("first inline script is %d bytes, want the app's module", len(scripts[0]))
	}
}

func TestInlineScripts(t *testing.T) {
	html := `<!doctype html><html><head>
<!-- <script>not this</script> -->
<style>a::after{content:"<script>no</script>"}</style>
<script src="x.js"></script>
<SCRIPT type="module" crossorigin>let a = "<script>";
</SCRIPT >
<script>two</script>
<scripts>not a tag</scripts>
</head></html>`
	got := InlineScripts([]byte(html))
	want := []string{"let a = \"<script>\";\n", "two"}
	if len(got) != len(want) {
		t.Fatalf("got %d scripts %q, want %q", len(got), got, want)
	}
	for i := range want {
		if string(got[i]) != want[i] {
			t.Errorf("script %d: %q, want %q", i, got[i], want[i])
		}
	}
	csp := CSP(got)
	if n := strings.Count(csp, "'sha256-"); n != 2 {
		t.Errorf("%d hashes in %s", n, csp)
	}
	if !strings.Contains(csp, "'sha256-P8TM/nRYcOLA2Z9x8w/wZWyN7dQcwdfT03aw2+aF4vM='") { // sha256("two")
		t.Errorf("no hash of \"two\" in %s", csp)
	}
	if CSP(nil) != strings.Replace(csp, strings.SplitN(strings.SplitN(csp, "script-src ", 2)[1], ";", 2)[0], "'none'", 1) {
		t.Errorf("no scripts: %s", CSP(nil))
	}
}

func TestHandler(t *testing.T) {
	html, err := Page()
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(Handler())
	defer srv.Close()
	tr := &http.Transport{DisableCompression: true}
	get := func(method, path string, hdr map[string]string) (*http.Response, []byte) {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL+path, nil)
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		res, err := tr.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res, b
	}

	res, body := get("GET", Path, map[string]string{"Accept-Encoding": "gzip, br"})
	if res.StatusCode != 200 || res.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("gzip GET: %d %q", res.StatusCode, res.Header.Get("Content-Encoding"))
	}
	zr, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	plain, _ := io.ReadAll(zr)
	if !bytes.Equal(plain, html) {
		t.Error("gzip body is not the page")
	}
	csp := res.Header.Get("Content-Security-Policy")
	for _, want := range []string{"default-src 'none'", "script-src 'sha256-", "frame-ancestors 'none'", "connect-src https:"} {
		if !strings.Contains(csp, want) {
			t.Errorf("CSP %q lacks %q", csp, want)
		}
	}
	for k, want := range map[string]string{"Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"} {
		if got := res.Header.Get(k); got != want {
			t.Errorf("%s: %q, want %q", k, got, want)
		}
	}
	etag := res.Header.Get("ETag")

	res, body = get("GET", Path, nil)
	if res.StatusCode != 200 || res.Header.Get("Content-Encoding") != "" || !bytes.Equal(body, html) {
		t.Errorf("plain GET: %d %q, %d bytes", res.StatusCode, res.Header.Get("Content-Encoding"), len(body))
	}
	if res, _ = get("GET", Path, map[string]string{"Accept-Encoding": "gzip;q=0"}); res.Header.Get("Content-Encoding") != "" {
		t.Error("gzip;q=0 got gzip")
	}
	if res, body = get("HEAD", Path, map[string]string{"Accept-Encoding": "gzip"}); res.StatusCode != 200 || len(body) != 0 {
		t.Errorf("HEAD: %d, %d bytes", res.StatusCode, len(body))
	}
	if res, _ = get("GET", Path, map[string]string{"If-None-Match": etag}); res.StatusCode != http.StatusNotModified {
		t.Errorf("If-None-Match: %d", res.StatusCode)
	}
	if res, _ = get("GET", Path+"other.js", nil); res.StatusCode != http.StatusNotFound {
		t.Errorf("other path: %d", res.StatusCode)
	}
	if res, _ = get("POST", Path, nil); res.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST: %d", res.StatusCode)
	}
}
