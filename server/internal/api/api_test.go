package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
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
		Secret:       []byte("test-api-secret"),
		TicketKey:    testTicketKey,
		ServiceToken: testServiceToken,
		Now:          func() time.Time { return now },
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

func TestQueuePartitioningPairingAndCancel(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	srv := newTestServer(t, func(cfg *Config) {
		cfg.Now = func() time.Time { return now }
	})
	verifier := testVerifier(t, now)

	g1 := decodeMap(t, doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": "Alice"}, nil))
	g2 := decodeMap(t, doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": "Bob"}, nil))
	g3 := decodeMap(t, doJSON(t, srv, http.MethodPost, "/v1/guests", map[string]string{"displayName": "Carol"}, nil))

	vA := map[string]any{"sim": 1, "protocol": 4, "content": 10}
	vB := map[string]any{"sim": 1, "protocol": 4, "content": 11}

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
	if got := fmt.Sprint(carolMatch["slotNames"]); got != "[Alice Carol]" {
		t.Fatalf("slotNames = %s, want [Alice Carol]", got)
	}
	if carolMatch["status"] != "matched" || carolMatch["opponentName"] != "Alice" {
		t.Fatalf("unexpected Carol match: %+v", carolMatch)
	}
	matchID := carolMatch["matchId"].(string)
	carol := verifyTicket(t, verifier, carolMatch, auth.KindPlay)

	// Alice polls and sees the matching pair.
	alicePoll := doJSON(t, srv, http.MethodGet, "/v1/queue/"+q1ID, nil, nil)
	if alicePoll.Code != http.StatusOK {
		t.Fatalf("Alice poll status = %d", alicePoll.Code)
	}
	aliceMatch := decodeMap(t, alicePoll)
	if got := fmt.Sprint(aliceMatch["slotNames"]); got != "[Alice Carol]" {
		t.Fatalf("polled slotNames = %s, want [Alice Carol]", got)
	}
	if aliceMatch["status"] != "matched" || aliceMatch["matchId"] != matchID || aliceMatch["opponentName"] != "Carol" {
		t.Fatalf("unexpected Alice match: %+v", aliceMatch)
	}
	alice := verifyTicket(t, verifier, aliceMatch, auth.KindPlay)
	if alice.MatchID != matchID || alice.Slot != 0 || carol.Slot != 1 || !reflect.DeepEqual(alice.Descriptor, carol.Descriptor) {
		t.Fatalf("tickets = %+v / %+v", alice, carol)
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
	player := guestAuth(t, "g_metrics", "M", time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC))
	doJSON(t, srv, http.MethodPost, "/v1/matches", map[string]any{"versions": testVersions}, player)
	doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{"versions": testVersions}, nil)
	doJSON(t, srv, http.MethodPost, "/v1/replays", map[string]any{"r": 1}, player)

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
