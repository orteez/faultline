package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/store"
)

// setEnv sets every required variable, then applies the overrides.
func setEnv(t *testing.T, overrides map[string]string) {
	t.Helper()
	env := map[string]string{
		"API_TOKEN_SECRET":        "configured-secret-xyz",
		"API_TICKET_PRIVATE_KEY":  base64.StdEncoding.EncodeToString(make([]byte, 32)),
		"FAULTLINE_SERVICE_TOKEN": "service-token",
		"API_DATA_DIR":            t.TempDir(),
		"FAULTLINE_DEV_INSECURE":  "",
		"RELAY_PUBLIC_URL":        "",
		"API_CORS_ORIGIN":         "",
	}
	for k, v := range overrides {
		env[k] = v
	}
	for k, v := range env {
		t.Setenv(k, v)
	}
}

var required = []string{"API_TOKEN_SECRET", "API_TICKET_PRIVATE_KEY", "FAULTLINE_SERVICE_TOKEN", "API_DATA_DIR"}

func TestNewHandlerDevInsecure(t *testing.T) {
	overrides := map[string]string{"FAULTLINE_DEV_INSECURE": "1"}
	for _, name := range required {
		overrides[name] = ""
	}
	setEnv(t, overrides)

	var logBuf bytes.Buffer
	h, err := newHandler(slog.New(slog.NewTextHandler(&logBuf, nil)))
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
	t.Cleanup(func() { _ = h.Close() })
	for _, name := range append([]string{"RELAY_TICKET_PUBLIC_KEYS"}, required...) {
		if !strings.Contains(logBuf.String(), name) {
			t.Fatalf("expected a warning naming %s, got log: %q", name, logBuf.String())
		}
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != `{"ok":true}` {
		t.Fatalf("GET /healthz = %d %q", rec.Code, rec.Body.String())
	}
}

func TestNewHandlerEnvWiring(t *testing.T) {
	setEnv(t, map[string]string{
		"RELAY_PUBLIC_URL": "wss://relay.prod.example/ws",
		"API_CORS_ORIGIN":  "https://app.prod.example",
	})

	var logBuf bytes.Buffer
	h, err := newHandler(slog.New(slog.NewTextHandler(&logBuf, nil)))
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
	t.Cleanup(func() { _ = h.Close() })
	if logBuf.Len() != 0 {
		t.Fatalf("did not expect a warning, got %q", logBuf.String())
	}

	token, _, err := auth.NewSigner([]byte("configured-secret-xyz")).SignGuest("g_1", "Guest")
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/matches", strings.NewReader(`{"versions":{"sim":1,"protocol":3,"content":3}}`))
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /v1/matches = %d %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://app.prod.example" {
		t.Fatalf("CORS origin = %q", got)
	}
}

func TestNewHandlerFailsClosed(t *testing.T) {
	for _, name := range required {
		for _, flag := range []string{"", "0", "true"} {
			setEnv(t, map[string]string{name: "", "FAULTLINE_DEV_INSECURE": flag})
			if _, err := newHandler(nil); err == nil || !strings.Contains(err.Error(), name) {
				t.Fatalf("FAULTLINE_DEV_INSECURE=%q: err = %v, want %s required", flag, err, name)
			}
		}
	}
	setEnv(t, map[string]string{"API_TICKET_PRIVATE_KEY": "not-a-key", "FAULTLINE_DEV_INSECURE": "1"})
	if _, err := newHandler(nil); err == nil || !strings.Contains(err.Error(), "API_TICKET_PRIVATE_KEY") {
		t.Fatalf("bad key: err = %v", err)
	}
}

func TestNewHandlerRejectsBadLimits(t *testing.T) {
	setEnv(t, nil)
	for key, value := range map[string]string{"API_DISK_QUOTA_BYTES": "-1", "API_TRUSTED_PROXIES": "lb.local"} {
		t.Setenv("API_DISK_QUOTA_BYTES", "")
		t.Setenv("API_TRUSTED_PROXIES", "")
		t.Setenv(key, value)
		if _, err := newHandler(nil); err == nil || !strings.Contains(err.Error(), key) {
			t.Fatalf("%s=%s: err = %v", key, value, err)
		}
	}
	got, err := trustedProxies(" 10.0.0.0/8, ::1 ")
	if err != nil || len(got) != 2 || got[1].String() != "::1/128" {
		t.Fatalf("trustedProxies = %v, %v", got, err)
	}
}

func TestRedactedServerLog(t *testing.T) {
	var buf bytes.Buffer
	w := redactedLog{slog.New(slog.NewTextHandler(&buf, nil))}
	_, _ = w.Write([]byte("http: panic serving 203.0.113.7:5123: boom from [2001:db8::1]:80\n"))
	out := buf.String()
	if strings.Contains(out, "203.0.113.7") || strings.Contains(out, "2001:db8") || !strings.Contains(out, "boom") {
		t.Fatalf("log = %q", out)
	}
}

// TestSecondProcessExitsNonZero re-runs this test binary as the api itself on a
// data dir that is already locked (ADR-0031).
func TestSecondProcessExitsNonZero(t *testing.T) {
	if os.Getenv("FAULTLINE_TEST_RUN_MAIN") == "1" {
		main()
		return
	}
	dir := t.TempDir()
	lock, err := store.LockDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestSecondProcessExitsNonZero$")
	cmd.Env = append(os.Environ(), "FAULTLINE_TEST_RUN_MAIN=1", "FAULTLINE_DEV_INSECURE=1", "API_DATA_DIR="+dir, "API_ADDR=127.0.0.1:0")
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 || !strings.Contains(string(out), "locked by another process") {
		t.Fatalf("second process: err = %v, output = %s", err, out)
	}
}
