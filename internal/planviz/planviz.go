// Package planviz serves the plan visualizer (davidbudac/ora-explain-plan-viz,
// same owner) that ships inside mtkprof: its single-file build, vendored
// gzip-compressed by scripts/sync-planviz.mjs (SOURCE names the commit).
// `serve` and `engine` mount it at Path; "Open in plan viz" links point there
// by default wherever a server runs (docs/DESIGN.md § Plans).
//
// The page is static and holds no trace data: a plan travels in the link's
// fragment (`#gz=`), which never reaches the server. Its Content-Security-Policy
// lets only the page's own inline scripts run (by hash), loads nothing from
// the network, and allows connections only to https and loopback http (the
// visualizer's optional AI features, with the user's own key or local model).
package planviz

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
)

// Path is where the visualizer is served.
const Path = "/planviz/"

//go:embed viz.html.gz
var page []byte

// Source is SOURCE: the visualizer commit and build the page comes from.
//
//go:embed SOURCE
var Source string

var meta struct {
	once sync.Once
	csp  string
	etag string
	size int
	err  error
}

// Page returns the visualizer's HTML (decompressed).
func Page() ([]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(page))
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	return io.ReadAll(zr)
}

func load() {
	meta.once.Do(func() {
		html, err := Page()
		if err != nil {
			meta.err = fmt.Errorf("planviz: %w", err)
			return
		}
		meta.size = len(html)
		meta.csp = CSP(InlineScripts(html))
		sum := sha256.Sum256(page)
		meta.etag = `"` + hex.EncodeToString(sum[:12]) + `"`
	})
}

// CSP is the page's Content-Security-Policy for the given inline scripts.
func CSP(scripts [][]byte) string {
	src := make([]string, 0, len(scripts))
	for _, s := range scripts {
		h := sha256.Sum256(s)
		src = append(src, "'sha256-"+base64.StdEncoding.EncodeToString(h[:])+"'")
	}
	if len(src) == 0 {
		src = append(src, "'none'")
	}
	return strings.Join([]string{
		"default-src 'none'",
		"script-src " + strings.Join(src, " "),
		"style-src 'unsafe-inline'",
		"img-src data: blob:",
		"font-src data:",
		// the AI features (opt-in, the user's key): a provider over https, or a model on this machine
		"connect-src https: http://localhost:* http://127.0.0.1:* data: blob:",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
		"object-src 'none'",
	}, "; ")
}

// InlineScripts are the contents of the page's <script> elements without a
// src, as an HTML parser sees them: a script's text ends at the first
// "</script"; comments and <style> elements are skipped.
func InlineScripts(html []byte) [][]byte {
	var out [][]byte
	lower := bytes.ToLower(html)
	for i := 0; i < len(lower); {
		j := bytes.IndexByte(lower[i:], '<')
		if j < 0 {
			break
		}
		i += j
		rest := lower[i:]
		switch {
		case bytes.HasPrefix(rest, []byte("<!--")):
			k := bytes.Index(rest, []byte("-->"))
			if k < 0 {
				return out
			}
			i += k + 3
		case tagStart(rest, "<style"):
			k := bytes.Index(rest, []byte("</style"))
			if k < 0 {
				return out
			}
			i += k + 7
		case tagStart(rest, "<script"):
			end := bytes.IndexByte(rest, '>')
			if end < 0 {
				return out
			}
			tag := rest[:end]
			k := bytes.Index(rest[end+1:], []byte("</script"))
			if k < 0 {
				return out
			}
			if !hasAttr(tag, "src") {
				out = append(out, html[i+end+1:i+end+1+k])
			}
			i += end + 1 + k + 8
		default:
			i++
		}
	}
	return out
}

// tagStart: s starts with the tag name followed by a delimiter.
func tagStart(s []byte, name string) bool {
	if !bytes.HasPrefix(s, []byte(name)) || len(s) == len(name) {
		return false
	}
	switch s[len(name)] {
	case '>', ' ', '\t', '\n', '\r', '\f', '/':
		return true
	}
	return false
}

func hasAttr(tag []byte, name string) bool {
	for _, f := range bytes.FieldsFunc(tag, func(r rune) bool { return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '\f' }) {
		k, _, _ := bytes.Cut(f, []byte("="))
		if string(k) == name {
			return true
		}
	}
	return false
}

// Handler serves the page at Path (GET, HEAD; gzip as stored when the client
// takes it). Any other path under it is not found.
func Handler() http.Handler {
	return http.HandlerFunc(ServeHTTP)
}

// ServeHTTP is Handler's function.
func ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != Path {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	load()
	if meta.err != nil {
		http.Error(w, meta.err.Error(), http.StatusInternalServerError)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", meta.csp)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cache-Control", "no-cache")
	h.Set("ETag", meta.etag)
	h.Add("Vary", "Accept-Encoding")
	if inm := r.Header.Get("If-None-Match"); inm != "" && strings.Contains(inm, meta.etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	if acceptsGzip(r) {
		h.Set("Content-Encoding", "gzip")
		h.Set("Content-Length", fmt.Sprint(len(page)))
		if r.Method == http.MethodGet {
			w.Write(page)
		}
		return
	}
	h.Set("Content-Length", fmt.Sprint(meta.size))
	if r.Method == http.MethodHead {
		return
	}
	zr, err := gzip.NewReader(bytes.NewReader(page))
	if err != nil {
		return
	}
	defer zr.Close()
	io.Copy(w, zr)
}

func acceptsGzip(r *http.Request) bool {
	for _, p := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		name, q, _ := strings.Cut(strings.TrimSpace(p), ";")
		if strings.EqualFold(strings.TrimSpace(name), "gzip") {
			q = strings.ReplaceAll(strings.TrimSpace(q), " ", "")
			return q != "q=0" && q != "q=0.0" && q != "q=0.00" && q != "q=0.000"
		}
	}
	return false
}
