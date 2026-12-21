package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestConfigureFailsClosed(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	pub, _, _ := ed25519.GenerateKey(nil)
	key := base64.StdEncoding.EncodeToString(pub)
	for _, c := range []struct {
		env  map[string]string
		want string // "" = starts
	}{
		{nil, "RELAY_TICKET_PUBLIC_KEYS is required"},
		{map[string]string{"FAULTLINE_DEV_INSECURE": "true"}, "RELAY_TICKET_PUBLIC_KEYS is required"},
		{map[string]string{"FAULTLINE_DEV_INSECURE": "1"}, ""},
		{map[string]string{"RELAY_TICKET_PUBLIC_KEYS": "junk"}, "invalid ed25519 key"},
		{map[string]string{"RELAY_TICKET_PUBLIC_KEYS": key}, ""},
		{map[string]string{"RELAY_TICKET_PUBLIC_KEYS": key, "RELAY_API_URL": "http://api"}, "FAULTLINE_SERVICE_TOKEN"},
		{map[string]string{
			"RELAY_TICKET_PUBLIC_KEYS": key, "RELAY_API_URL": "http://api",
			"FAULTLINE_SERVICE_TOKEN": "t", "RELAY_SPOOL_DIR": t.TempDir(),
		}, ""},
	} {
		for _, k := range []string{"FAULTLINE_DEV_INSECURE", "RELAY_TICKET_PUBLIC_KEYS", "RELAY_API_URL", "FAULTLINE_SERVICE_TOKEN", "RELAY_SPOOL_DIR"} {
			t.Setenv(k, c.env[k])
		}
		rs, err := configure(log)
		if c.want == "" {
			if err != nil {
				t.Fatalf("%v: %v", c.env, err)
			}
			rs.ws.Close()
		} else if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("%v: err = %v, want %q", c.env, err, c.want)
		}
	}
}

func TestReadyzAndMetricsWhileDraining(t *testing.T) {
	t.Setenv("FAULTLINE_DEV_INSECURE", "1")
	rs, err := configure(slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	get := func(path string) (int, string) {
		rec := httptest.NewRecorder()
		rs.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		return rec.Code, rec.Body.String()
	}
	if code, _ := get("/readyz"); code != http.StatusOK {
		t.Fatal(code)
	}
	rs.ws.StartDraining()
	if code, _ := get("/readyz"); code != http.StatusServiceUnavailable {
		t.Fatal(code)
	}
	_, body := get("/metrics")
	for _, name := range []string{`rooms{state="running"} 0`, "spool_depth 0", "upload_failures_total 0", "hashes_rejected_total 0", "checkpoints_short_total 0"} {
		if !strings.Contains(body, "faultline_relay_"+name) {
			t.Fatalf("missing %s in %s", name, body)
		}
	}
}
