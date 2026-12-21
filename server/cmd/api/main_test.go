package main

import (
	"bytes"
	"context"
	"encoding/json"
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

func TestNewHandlerDevFallbackAndWarning(t *testing.T) {
	t.Setenv("API_TOKEN_SECRET", "")
	t.Setenv("RELAY_PUBLIC_URL", "")
	t.Setenv("API_CORS_ORIGIN", "")
	t.Setenv("API_DATA_DIR", "")
	t.Setenv("FAULTLINE_DEV_INSECURE", "1")

	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, nil))
	h, err := newHandler(log)
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
	t.Cleanup(func() { _ = h.Close() })
	if !strings.Contains(logBuf.String(), "API_TOKEN_SECRET") {
		t.Fatalf("expected warning about unset API_TOKEN_SECRET, got log: %q", logBuf.String())
	}

	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != `{"ok":true}` {
		t.Fatalf("GET /healthz = %d %q", rec.Code, rec.Body.String())
	}
}

func TestNewHandlerEnvWiring(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("API_TOKEN_SECRET", "configured-secret-xyz")
	t.Setenv("RELAY_PUBLIC_URL", "wss://relay.prod.example/ws")
	t.Setenv("API_CORS_ORIGIN", "https://app.prod.example")
	t.Setenv("API_DATA_DIR", dir)
	t.Setenv("FAULTLINE_DEV_INSECURE", "")

	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, nil))
	h, err := newHandler(log)
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
	t.Cleanup(func() { _ = h.Close() })
	if logBuf.Len() != 0 {
		t.Fatalf("did not expect warning when secret is set, got %q", logBuf.String())
	}

	req := httptest.NewRequest(http.MethodPost, "/v1/matches", strings.NewReader(`{"versions":{"sim":1,"protocol":2,"content":3}}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /v1/matches = %d %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://app.prod.example" {
		t.Fatalf("CORS origin = %q", got)
	}

	var resp struct {
		MatchID  string `json:"matchId"`
		RelayURL string `json:"relayUrl"`
		Ticket   string `json:"ticket"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode match response: %v", err)
	}
	if resp.RelayURL != "wss://relay.prod.example/ws" {
		t.Fatalf("relayUrl = %q", resp.RelayURL)
	}
	signer := auth.NewSigner([]byte("configured-secret-xyz"))
	if _, err := signer.VerifyMatchTicket(resp.Ticket, resp.MatchID); err != nil {
		t.Fatalf("ticket did not verify with configured secret: %v", err)
	}
}

func TestNewHandlerRequiresDataDir(t *testing.T) {
	t.Setenv("API_TOKEN_SECRET", "secret")
	t.Setenv("API_DATA_DIR", "")
	for _, flag := range []string{"", "0", "true"} {
		t.Setenv("FAULTLINE_DEV_INSECURE", flag)
		if _, err := newHandler(nil); err == nil || !strings.Contains(err.Error(), "API_DATA_DIR") {
			t.Fatalf("FAULTLINE_DEV_INSECURE=%q: err = %v, want API_DATA_DIR required", flag, err)
		}
	}
}

func TestNewHandlerRejectsBadLimits(t *testing.T) {
	t.Setenv("API_DATA_DIR", t.TempDir())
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
	cmd.Env = append(os.Environ(), "FAULTLINE_TEST_RUN_MAIN=1", "API_DATA_DIR="+dir, "API_ADDR=127.0.0.1:0")
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 || !strings.Contains(string(out), "locked by another process") {
		t.Fatalf("second process: err = %v, output = %s", err, out)
	}
}
