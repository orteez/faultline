package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/orteez/faultline/server/internal/auth"
)

func newTestServer(t *testing.T, mutate func(*Config)) *Server {
	t.Helper()
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	cfg := Config{
		Secret: []byte("test-api-secret"),
		Now:    func() time.Time { return now },
		// The fixed clock never refills; rate limits have their own tests.
		PostLimit:  RateLimit{PerSecond: 1, Burst: 1e9},
		GuestLimit: RateLimit{PerSecond: 1, Burst: 1e9},
	}
	if mutate != nil {
		mutate(&cfg)
	}
	srv, err := New(cfg)
	if err != nil {
		t.Fatalf("api.New: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return srv
}

func doJSON(t *testing.T, h http.Handler, method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, r)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func decodeMap(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("decode response JSON %q: %v", rec.Body.String(), err)
	}
	return m
}

func parseMetrics(t *testing.T, body string) map[string]float64 {
	t.Helper()
	out := make(map[string]float64)
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 2 {
			t.Fatalf("unexpected metric line: %q", line)
		}
		val, err := strconv.ParseFloat(fields[1], 64)
		if err != nil {
			t.Fatalf("parse metric %q value %q: %v", fields[0], fields[1], err)
		}
		out[fields[0]] = val
	}
	return out
}

func TestNewRequiresSecret(t *testing.T) {
	if _, err := New(Config{}); err == nil {
		t.Fatal("expected error when Secret is empty")
	}
}

func TestProbesAndCORSPreflight(t *testing.T) {
	srv := newTestServer(t, func(cfg *Config) {
		cfg.AllowedOrigin = "https://play.faultline.example"
	})

	for _, tc := range []struct {
		path string
		want string
	}{
		{"/healthz", `{"ok":true}`},
		{"/readyz", `{"ok":true,"ready":true}`},
	} {
		rec := doJSON(t, srv, http.MethodGet, tc.path, nil, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", tc.path, rec.Code)
		}
		if rec.Body.String() != tc.want {
			t.Fatalf("GET %s body = %q, want %q", tc.path, rec.Body.String(), tc.want)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://play.faultline.example" {
			t.Fatalf("CORS origin = %q", got)
		}
	}

	optReq := httptest.NewRequest(http.MethodOptions, "/v1/matches", nil)
	optRec := httptest.NewRecorder()
	srv.ServeHTTP(optRec, optReq)
	if optRec.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS status = %d, want 204", optRec.Code)
	}
	if got := optRec.Header().Get("Access-Control-Allow-Headers"); got != "Content-Type, Authorization" {
		t.Fatalf("CORS Allow-Headers = %q", got)
	}
	if got := optRec.Header().Get("Access-Control-Allow-Methods"); !strings.Contains(got, "DELETE") {
		t.Fatalf("CORS Allow-Methods = %q", got)
	}
}

func TestCreateGuestSanitizationAndDefault(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	srv := newTestServer(t, func(cfg *Config) {
		cfg.Now = func() time.Time { return now }
	})
	signer := auth.NewSigner([]byte("test-api-secret"), auth.WithClock(func() time.Time { return now }))

	// Empty body -> default Guest-XXXX.
	rec := doJSON(t, srv, http.MethodPost, "/v1/guests", nil, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	m := decodeMap(t, rec)
	name, _ := m["displayName"].(string)
	if !strings.HasPrefix(name, "Guest-") || len(name) != 10 {
		t.Fatalf("default displayName = %q, want Guest-XXXX", name)
	}
	tok, _ := m["token"].(string)
	claims, err := signer.VerifyGuest(tok)
	if err != nil {
		t.Fatalf("VerifyGuest: %v", err)
	}
	if claims.AccountID != m["accountId"] {
		t.Fatalf("accountId mismatch: claim=%q resp=%v", claims.AccountID, m["accountId"])
	}

	// Control chars trimmed and stripped, UTF-8 capped to 24 runes.
	longName := "  \x00\n\x1bTectonic⚡CommandersWithVeryLongName  "
	rec = doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": longName}, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	m = decodeMap(t, rec)
	name, _ = m["displayName"].(string)
	if strings.ContainsAny(name, "\x00\n\x1b") {
		t.Fatalf("control chars remained in displayName: %q", name)
	}
	if rc := utf8.RuneCountInString(name); rc != 24 {
		t.Fatalf("rune count = %d (%q), want 24", rc, name)
	}

	// Invalid JSON rejected.
	req := httptest.NewRequest(http.MethodPost, "/v1/guests", strings.NewReader("{bad"))
	badRec := httptest.NewRecorder()
	srv.ServeHTTP(badRec, req)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("bad json status = %d, want 400", badRec.Code)
	}
}

func TestPrivateLobbyLifecycle(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	srv := newTestServer(t, func(cfg *Config) {
		cfg.RelayURL = "wss://relay.example/ws"
		cfg.Now = func() time.Time { return now }
	})
	signer := auth.NewSigner([]byte("test-api-secret"), auth.WithClock(func() time.Time { return now }))

	guestRec := doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": "Host"}, nil)
	host := decodeMap(t, guestRec)
	hostToken := host["token"].(string)

	// Invalid bearer token is rejected.
	badAuth := doJSON(t, srv, http.MethodPost, "/v1/matches", map[string]any{}, map[string]string{
		"Authorization": "Bearer invalid.token",
	})
	if badAuth.Code != http.StatusUnauthorized {
		t.Fatalf("invalid bearer status = %d, want 401", badAuth.Code)
	}

	versions := map[string]any{"sim": 3, "protocol": 2, "content": 999}
	createRec := doJSON(t, srv, http.MethodPost, "/v1/matches", map[string]any{
		"versions": versions,
	}, map[string]string{
		"Authorization": "Bearer " + hostToken,
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create match status = %d, body = %s", createRec.Code, createRec.Body.String())
	}
	created := decodeMap(t, createRec)
	joinCode := created["joinCode"].(string)
	matchID := created["matchId"].(string)
	if len(joinCode) != 6 {
		t.Fatalf("joinCode length = %d (%q), want 6", len(joinCode), joinCode)
	}
	for _, c := range joinCode {
		if !strings.ContainsRune(joinCodeAlphabet, c) {
			t.Fatalf("unexpected joinCode char %q in %q", c, joinCode)
		}
	}
	if created["mapId"] != "sunlit-canyon" || created["mode"] != "1v1" || created["relayUrl"] != "wss://relay.example/ws" {
		t.Fatalf("unexpected match defaults: %+v", created)
	}
	ticketClaims, err := signer.VerifyMatchTicket(created["ticket"].(string), matchID)
	if err != nil {
		t.Fatalf("host ticket verify: %v", err)
	}
	if ticketClaims.AccountID != host["accountId"] || ticketClaims.Slot != auth.OpenSlot {
		t.Fatalf("unexpected ticket claims: %+v", ticketClaims)
	}

	// GET lobby metadata (case-insensitive, NO tokens).
	getRec := doJSON(t, srv, http.MethodGet, "/v1/matches/"+strings.ToLower(joinCode), nil, nil)
	if getRec.Code != http.StatusOK {
		t.Fatalf("get match status = %d, body = %s", getRec.Code, getRec.Body.String())
	}
	meta := decodeMap(t, getRec)
	if _, hasTicket := meta["ticket"]; hasTicket {
		t.Fatalf("GET /v1/matches/{code} leaked ticket: %+v", meta)
	}
	if _, hasToken := meta["token"]; hasToken {
		t.Fatalf("GET /v1/matches/{code} leaked token: %+v", meta)
	}
	if meta["playerCount"].(float64) != 1 || meta["maxPlayers"].(float64) != 2 {
		t.Fatalf("unexpected player counts: %+v", meta)
	}

	// Unknown code -> 404.
	if rec := doJSON(t, srv, http.MethodGet, "/v1/matches/ZZZZZZ", nil, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown code GET status = %d, want 404", rec.Code)
	}
	if rec := doJSON(t, srv, http.MethodPost, "/v1/matches/ZZZZZZ/join", map[string]any{"versions": versions}, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown code JOIN status = %d, want 404", rec.Code)
	}

	// Version mismatch -> 409.
	mismatchRec := doJSON(t, srv, http.MethodPost, "/v1/matches/"+joinCode+"/join", map[string]any{
		"versions": map[string]any{"sim": 3, "protocol": 2, "content": 1000},
	}, nil)
	if mismatchRec.Code != http.StatusConflict {
		t.Fatalf("version mismatch status = %d, want 409", mismatchRec.Code)
	}

	// Matching versions -> 200 (ephemeral guest).
	joinRec := doJSON(t, srv, http.MethodPost, "/v1/matches/"+strings.ToLower(joinCode)+"/join", map[string]any{
		"versions": versions,
	}, nil)
	if joinRec.Code != http.StatusOK {
		t.Fatalf("join status = %d, body = %s", joinRec.Code, joinRec.Body.String())
	}
	joined := decodeMap(t, joinRec)
	if joined["matchId"] != matchID {
		t.Fatalf("joined matchId = %v, want %q", joined["matchId"], matchID)
	}
	if _, err := signer.VerifyMatchTicket(joined["ticket"].(string), matchID); err != nil {
		t.Fatalf("joiner ticket verify: %v", err)
	}

	// Third player -> 409 lobby full.
	fullRec := doJSON(t, srv, http.MethodPost, "/v1/matches/"+joinCode+"/join", map[string]any{
		"versions": versions,
	}, nil)
	if fullRec.Code != http.StatusConflict {
		t.Fatalf("full lobby status = %d, want 409", fullRec.Code)
	}
}

func TestQueuePartitioningPairingAndCancel(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	srv := newTestServer(t, func(cfg *Config) {
		cfg.Now = func() time.Time { return now }
	})
	signer := auth.NewSigner([]byte("test-api-secret"), auth.WithClock(func() time.Time { return now }))

	g1 := decodeMap(t, doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": "Alice"}, nil))
	g2 := decodeMap(t, doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": "Bob"}, nil))
	g3 := decodeMap(t, doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": "Carol"}, nil))

	vA := map[string]any{"sim": 1, "protocol": 2, "content": 10}
	vB := map[string]any{"sim": 1, "protocol": 2, "content": 11}

	// Alice queues on vA -> 202 queued.
	q1Rec := doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{
		"mode":     "1v1",
		"versions": vA,
	}, map[string]string{"Authorization": "Bearer " + g1["token"].(string)})
	if q1Rec.Code != http.StatusAccepted {
		t.Fatalf("q1 status = %d, body = %s", q1Rec.Code, q1Rec.Body.String())
	}
	q1 := decodeMap(t, q1Rec)
	q1ID := q1["queueId"].(string)
	if q1["status"] != "queued" {
		t.Fatalf("q1 status field = %v", q1["status"])
	}

	// Bob queues on vB -> must NOT pair with Alice!
	q2Rec := doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{
		"mode":     "1v1",
		"versions": vB,
	}, map[string]string{"Authorization": "Bearer " + g2["token"].(string)})
	if q2Rec.Code != http.StatusAccepted {
		t.Fatalf("q2 (different content version) status = %d, want 202", q2Rec.Code)
	}
	q2ID := decodeMap(t, q2Rec)["queueId"].(string)

	// Different mode with same vA must also NOT pair.
	qModeRec := doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{
		"mode":     "2v2",
		"versions": vA,
	}, nil)
	if qModeRec.Code != http.StatusAccepted {
		t.Fatalf("different mode status = %d, want 202", qModeRec.Code)
	}
	qModeID := decodeMap(t, qModeRec)["queueId"].(string)

	// Polling Alice still shows queued.
	pollQueued := doJSON(t, srv, http.MethodGet, "/v1/queue/"+q1ID, nil, nil)
	if pollQueued.Code != http.StatusOK || decodeMap(t, pollQueued)["status"] != "queued" {
		t.Fatalf("expected Alice still queued, got %d %s", pollQueued.Code, pollQueued.Body.String())
	}

	// Cancel the 2v2 queue entry.
	delRec := doJSON(t, srv, http.MethodDelete, "/v1/queue/"+qModeID, nil, nil)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE queue status = %d, want 204", delRec.Code)
	}
	if rec := doJSON(t, srv, http.MethodDelete, "/v1/queue/"+qModeID, nil, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("second DELETE status = %d, want 404", rec.Code)
	}
	if rec := doJSON(t, srv, http.MethodGet, "/v1/queue/"+qModeID, nil, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("GET deleted queue status = %d, want 404", rec.Code)
	}

	// Queue depth metric should be 2 (Alice + Bob).
	metrics := parseMetrics(t, doJSON(t, srv, http.MethodGet, "/metrics", nil, nil).Body.String())
	if metrics["faultline_api_queue_depth"] != 2 {
		t.Fatalf("queue depth = %v, want 2", metrics["faultline_api_queue_depth"])
	}

	// Carol queues on vA -> immediately matched with Alice!
	q3Rec := doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{
		"mode":     "1v1",
		"versions": vA,
	}, map[string]string{"Authorization": "Bearer " + g3["token"].(string)})
	if q3Rec.Code != http.StatusOK {
		t.Fatalf("q3 match status = %d, body = %s", q3Rec.Code, q3Rec.Body.String())
	}
	carolMatch := decodeMap(t, q3Rec)
	if carolMatch["status"] != "matched" || carolMatch["opponentName"] != "Alice" {
		t.Fatalf("unexpected Carol match: %+v", carolMatch)
	}
	matchID := carolMatch["matchId"].(string)
	if _, err := signer.VerifyMatchTicket(carolMatch["ticket"].(string), matchID); err != nil {
		t.Fatalf("Carol ticket verify: %v", err)
	}

	// Alice polls and sees the matching pair.
	alicePoll := doJSON(t, srv, http.MethodGet, "/v1/queue/"+q1ID, nil, nil)
	if alicePoll.Code != http.StatusOK {
		t.Fatalf("Alice poll status = %d", alicePoll.Code)
	}
	aliceMatch := decodeMap(t, alicePoll)
	if aliceMatch["status"] != "matched" || aliceMatch["matchId"] != matchID || aliceMatch["opponentName"] != "Carol" {
		t.Fatalf("unexpected Alice match: %+v", aliceMatch)
	}
	if _, err := signer.VerifyMatchTicket(aliceMatch["ticket"].(string), matchID); err != nil {
		t.Fatalf("Alice ticket verify: %v", err)
	}

	// Bob is still queued (depth = 1).
	bobPoll := doJSON(t, srv, http.MethodGet, "/v1/queue/"+q2ID, nil, nil)
	if decodeMap(t, bobPoll)["status"] != "queued" {
		t.Fatalf("Bob should remain queued, got %s", bobPoll.Body.String())
	}
	metrics = parseMetrics(t, doJSON(t, srv, http.MethodGet, "/metrics", nil, nil).Body.String())
	if metrics["faultline_api_queue_depth"] != 1 {
		t.Fatalf("queue depth after match = %v, want 1", metrics["faultline_api_queue_depth"])
	}
}

func TestMultiModeLobbyDefaultsAndQueuePairing(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	srv := newTestServer(t, func(cfg *Config) {
		cfg.Now = func() time.Time { return now }
	})
	signer := auth.NewSigner([]byte("test-api-secret"), auth.WithClock(func() time.Time { return now }))
	versions := map[string]any{"sim": 1, "protocol": 2, "content": 42}

	// Lobby maxPlayers defaults from mode when omitted.
	for _, tc := range []struct {
		mode string
		want int
	}{
		{"1v1", 2},
		{"2v2", 4},
		{"3v3", 6},
		{"custom", 2},
	} {
		rec := doJSON(t, srv, http.MethodPost, "/v1/matches", map[string]any{
			"mode":     tc.mode,
			"versions": versions,
		}, nil)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create %s status = %d, body = %s", tc.mode, rec.Code, rec.Body.String())
		}
		created := decodeMap(t, rec)
		joinCode := created["joinCode"].(string)
		meta := decodeMap(t, doJSON(t, srv, http.MethodGet, "/v1/matches/"+joinCode, nil, nil))
		if int(meta["maxPlayers"].(float64)) != tc.want {
			t.Fatalf("mode %s maxPlayers = %v, want %d", tc.mode, meta["maxPlayers"], tc.want)
		}
		claims, err := signer.VerifyMatchTicket(created["ticket"].(string), created["matchId"].(string))
		if err != nil {
			t.Fatalf("verify ticket for %s: %v", tc.mode, err)
		}
		if claims.MaxPlayers != tc.want {
			t.Fatalf("ticket MaxPlayers for %s = %d, want %d", tc.mode, claims.MaxPlayers, tc.want)
		}
	}

	// 2v2 queue holds 3 waiters and pairs all 4 atomically on the 4th join.
	var queueIDs []string
	var guestTokens []string
	for i := range 3 {
		g := decodeMap(t, doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{
			"displayName": fmt.Sprintf("P%d", i),
		}, nil))
		tok := g["token"].(string)
		guestTokens = append(guestTokens, tok)
		rec := doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{
			"mode":     "2v2",
			"versions": versions,
		}, map[string]string{"Authorization": "Bearer " + tok})
		if rec.Code != http.StatusAccepted {
			t.Fatalf("2v2 waiter %d status = %d, want 202 (%s)", i, rec.Code, rec.Body.String())
		}
		queueIDs = append(queueIDs, decodeMap(t, rec)["queueId"].(string))
	}
	metrics := parseMetrics(t, doJSON(t, srv, http.MethodGet, "/metrics", nil, nil).Body.String())
	if metrics["faultline_api_queue_depth"] != 3 {
		t.Fatalf("2v2 queue depth = %v, want 3", metrics["faultline_api_queue_depth"])
	}

	// 4th player triggers match creation for all 4.
	g4 := decodeMap(t, doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": "P3"}, nil))
	rec4 := doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{
		"mode":     "2v2",
		"versions": versions,
	}, map[string]string{"Authorization": "Bearer " + g4["token"].(string)})
	if rec4.Code != http.StatusOK {
		t.Fatalf("2v2 4th join status = %d, want 200 (%s)", rec4.Code, rec4.Body.String())
	}
	m4 := decodeMap(t, rec4)
	matchID := m4["matchId"].(string)
	if m4["status"] != "matched" || int(m4["maxPlayers"].(float64)) != 4 || m4["mode"] != "2v2" {
		t.Fatalf("unexpected 4th player match response: %+v", m4)
	}
	c4, err := signer.VerifyMatchTicket(m4["ticket"].(string), matchID)
	if err != nil || c4.MaxPlayers != 4 {
		t.Fatalf("4th player ticket: claims=%+v err=%v", c4, err)
	}

	for i, qid := range queueIDs {
		poll := doJSON(t, srv, http.MethodGet, "/v1/queue/"+qid, nil, nil)
		if poll.Code != http.StatusOK {
			t.Fatalf("poll waiter %d status = %d", i, poll.Code)
		}
		pm := decodeMap(t, poll)
		if pm["status"] != "matched" || pm["matchId"] != matchID || int(pm["maxPlayers"].(float64)) != 4 {
			t.Fatalf("waiter %d match = %+v, want matchId=%s maxPlayers=4", i, pm, matchID)
		}
		claims, err := signer.VerifyMatchTicket(pm["ticket"].(string), matchID)
		if err != nil || claims.MaxPlayers != 4 {
			t.Fatalf("waiter %d ticket: claims=%+v err=%v", i, claims, err)
		}
		_ = guestTokens[i]
	}

	metrics = parseMetrics(t, doJSON(t, srv, http.MethodGet, "/metrics", nil, nil).Body.String())
	if metrics["faultline_api_queue_depth"] != 0 {
		t.Fatalf("2v2 queue depth after match = %v, want 0", metrics["faultline_api_queue_depth"])
	}
}

func TestReplaysMemoryDiskLimitsAndValidation(t *testing.T) {
	// Memory-backed server with small limit.
	memSrv := newTestServer(t, func(cfg *Config) {
		cfg.MaxReplayBytes = 16
	})

	payload := []byte("0123456789abcdef")
	postReq := httptest.NewRequest(http.MethodPost, "/v1/replays", bytes.NewReader(payload))
	postReq.Header.Set("Content-Type", "application/vnd.faultline.replay")
	postRec := httptest.NewRecorder()
	memSrv.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusCreated {
		t.Fatalf("POST replay status = %d, body = %s", postRec.Code, postRec.Body.String())
	}
	created := decodeMap(t, postRec)
	id := created["id"].(string)
	if len(id) != 8 || created["url"] != "/v1/replays/"+id || created["bytes"].(float64) != 16 {
		t.Fatalf("unexpected POST replay response: %+v", created)
	}

	getRec := doJSON(t, memSrv, http.MethodGet, "/v1/replays/"+id, nil, nil)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET replay status = %d", getRec.Code)
	}
	if !bytes.Equal(getRec.Body.Bytes(), payload) {
		t.Fatalf("GET replay body mismatch")
	}
	if got := getRec.Header().Get("Content-Type"); got != "application/vnd.faultline.replay" {
		t.Fatalf("Content-Type = %q", got)
	}
	if got := getRec.Header().Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
		t.Fatalf("Cache-Control = %q", got)
	}

	// Oversized replay rejected (17 > 16).
	bigReq := httptest.NewRequest(http.MethodPost, "/v1/replays", bytes.NewReader(make([]byte, 17)))
	bigRec := httptest.NewRecorder()
	memSrv.ServeHTTP(bigRec, bigReq)
	if bigRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized POST replay status = %d, want 413", bigRec.Code)
	}

	// Path traversal / invalid IDs rejected.
	for _, badID := range []string{"%2e%2e", "a.b", strings.Repeat("x", 65), "bad!id"} {
		req := httptest.NewRequest(http.MethodPut, "/v1/replays/"+badID, strings.NewReader("ok"))
		rec := httptest.NewRecorder()
		memSrv.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("PUT invalid id %q status = %d, want 400", badID, rec.Code)
		}
	}

	// Missing replay -> 404.
	if rec := doJSON(t, memSrv, http.MethodGet, "/v1/replays/missing_id", nil, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("missing GET replay status = %d, want 404", rec.Code)
	}

	// Disk-backed server persists across restart.
	dir := t.TempDir()
	diskSrv1 := newTestServer(t, func(cfg *Config) {
		cfg.DataDir = dir
	})
	putReq := httptest.NewRequest(http.MethodPut, "/v1/replays/match_01-AZ", strings.NewReader(`{"seed":42}`))
	putReq.Header.Set("Content-Type", "application/json")
	putRec := httptest.NewRecorder()
	diskSrv1.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT replay status = %d, body = %s", putRec.Code, putRec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(dir, "match_01-AZ.bin")); err != nil {
		t.Fatalf("expected persisted .bin file: %v", err)
	}

	// Release the data dir before the next instance takes it.
	if err := diskSrv1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	// New server instance reading from the same DataDir serves the replay and counts it.
	diskSrv2 := newTestServer(t, func(cfg *Config) {
		cfg.DataDir = dir
	})
	getDisk := doJSON(t, diskSrv2, http.MethodGet, "/v1/replays/match_01-AZ", nil, nil)
	if getDisk.Code != http.StatusOK {
		t.Fatalf("GET persisted replay status = %d", getDisk.Code)
	}
	if getDisk.Body.String() != `{"seed":42}` || getDisk.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("unexpected persisted replay: %q ct=%q", getDisk.Body.String(), getDisk.Header().Get("Content-Type"))
	}
	metrics := parseMetrics(t, doJSON(t, diskSrv2, http.MethodGet, "/metrics", nil, nil).Body.String())
	if metrics["faultline_api_replays_stored"] != 1 {
		t.Fatalf("replays_stored after restart = %v, want 1", metrics["faultline_api_replays_stored"])
	}
}

func TestDesyncValidationRingBufferAndMetrics(t *testing.T) {
	srv := newTestServer(t, func(cfg *Config) {
		cfg.MaxDesyncBytes = 256
	})

	// Reject invalid submissions.
	badBodies := []string{
		`not-json`,
		`{"matchId":"","tick":0,"versions":{}}`,
		`{"matchId":"m1","tick":-1,"versions":{}}`,
		`{"matchId":"m1","tick":1.5,"versions":{}}`,
		`{"matchId":"m1","versions":{}}`,
		`{"matchId":"m1","tick":0}`,
		`{"matchId":"m1","tick":0,"versions":null}`,
		`{"matchId":"m1","tick":0,"versions":[]}`,
	}
	for _, body := range badBodies {
		req := httptest.NewRequest(http.MethodPost, "/v1/desync", strings.NewReader(body))
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("desync body %s status = %d, want 400", body, rec.Code)
		}
	}

	// Oversized desync report -> 413.
	oversized := fmt.Sprintf(`{"matchId":"m1","tick":0,"versions":{"pad":"%s"}}`, strings.Repeat("a", 300))
	overReq := httptest.NewRequest(http.MethodPost, "/v1/desync", strings.NewReader(oversized))
	overRec := httptest.NewRecorder()
	srv.ServeHTTP(overRec, overReq)
	if overRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized desync status = %d, want 413", overRec.Code)
	}

	// Submit 105 valid reports -> ring buffer keeps last 100 (ticks 5..104).
	for i := range 105 {
		rec := doJSON(t, srv, http.MethodPost, "/v1/desync", map[string]any{
			"matchId":  fmt.Sprintf("m_%d", i),
			"tick":     i,
			"versions": map[string]any{"sim": 1, "protocol": 2, "content": 3},
		}, nil)
		if rec.Code != http.StatusAccepted {
			t.Fatalf("desync %d status = %d, body = %s", i, rec.Code, rec.Body.String())
		}
		resp := decodeMap(t, rec)
		if resp["received"] != true || resp["id"] == "" {
			t.Fatalf("unexpected desync response: %+v", resp)
		}
	}

	reports := srv.DesyncReports()
	if len(reports) != 100 {
		t.Fatalf("ring buffer len = %d, want 100", len(reports))
	}
	if reports[0].Tick != 5 || reports[99].Tick != 104 {
		t.Fatalf("ring buffer ticks = [%d .. %d], want [5 .. 104]", reports[0].Tick, reports[99].Tick)
	}

	// Trigger other metrics and check all Prometheus series exist.
	doJSON(t, srv, http.MethodPost, "/v1/guests", nil, nil)
	doJSON(t, srv, http.MethodPost, "/v1/matches", map[string]any{}, nil)
	doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{"versions": map[string]any{"sim": 1}}, nil)
	doJSON(t, srv, http.MethodPost, "/v1/replays", map[string]any{"r": 1}, nil)

	metricsRec := doJSON(t, srv, http.MethodGet, "/metrics", nil, nil)
	if metricsRec.Code != http.StatusOK {
		t.Fatalf("metrics status = %d", metricsRec.Code)
	}
	metrics := parseMetrics(t, metricsRec.Body.String())
	wants := map[string]float64{
		"faultline_api_guests_total":          1,
		"faultline_api_matches_created_total": 1,
		"faultline_api_queue_depth":           1,
		"faultline_api_replays_stored":        1,
		"faultline_api_desync_reports_total":  105,
	}
	for k, want := range wants {
		if got, ok := metrics[k]; !ok || got != want {
			t.Fatalf("metric %s = %v (present=%v), want %v", k, got, ok, want)
		}
	}
}
