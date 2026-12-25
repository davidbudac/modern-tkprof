package engine

import (
	"net/http"
	"strings"
	"testing"
)

// TestPlanViz: the built-in plan visualizer is served behind the token, like every route but health.
func TestPlanViz(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	if g := e.req("GET", "/planviz/", nil, "Authorization", ""); g.code != http.StatusUnauthorized {
		t.Errorf("without the token: %d", g.code)
	}
	g := e.req("GET", "/planviz/", nil)
	if g.code != http.StatusOK || !strings.Contains(string(g.body), "<html") {
		t.Fatalf("with the token: %d, %.80q", g.code, g.body)
	}
	if csp := g.hdr.Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'none'") || !strings.Contains(csp, "script-src 'sha256-") {
		t.Errorf("CSP: %q", csp)
	}
	if g := e.req("GET", "/planviz/x", nil); g.code != http.StatusNotFound {
		t.Errorf("another path: %d", g.code)
	}
}
