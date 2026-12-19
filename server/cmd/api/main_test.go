package main

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/orteez/faultline/server/internal/auth"
)

func TestNewHandlerDevFallbackAndWarning(t *testing.T) {
	t.Setenv("API_TOKEN_SECRET", "")
	t.Setenv("RELAY_PUBLIC_URL", "")
	t.Setenv("API_CORS_ORIGIN", "")
	t.Setenv("API_DATA_DIR", "")

	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, nil))
	h, err := newHandler(log)
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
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

	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, nil))
	h, err := newHandler(log)
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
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
