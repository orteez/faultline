package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/store"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func newClockServer(t *testing.T, mutate func(*Config)) (*Server, *fakeClock) {
	t.Helper()
	clock := newFakeClock()
	srv := newTestServer(t, func(cfg *Config) {
		cfg.Now = clock.Now
		if mutate != nil {
			mutate(cfg)
		}
	})
	return srv, clock
}

func enqueue(t *testing.T, srv *Server, content int) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, srv, http.MethodPost, "/v1/queue", map[string]any{
		"versions": map[string]any{"sim": 1, "protocol": 3, "content": content},
	}, nil)
}

func wantStatus(t *testing.T, rec *httptest.ResponseRecorder, status int) map[string]any {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("status = %d (%s), want %d", rec.Code, rec.Body.String(), status)
	}
	if rec.Body.Len() == 0 {
		return nil
	}
	return decodeMap(t, rec)
}

func TestAbandonedQueueEntryIsNeverMatched(t *testing.T) {
	for _, sweep := range []bool{false, true} {
		srv, clock := newClockServer(t, nil)
		first := wantStatus(t, enqueue(t, srv, 3), http.StatusAccepted)["queueId"].(string)
		clock.Advance(10 * time.Second)
		if sweep {
			srv.Sweep()
		}
		second := wantStatus(t, enqueue(t, srv, 3), http.StatusAccepted)["queueId"].(string)
		if first == second {
			t.Fatal("expected a new entry")
		}
		wantStatus(t, doJSON(t, srv, http.MethodGet, "/v1/queue/"+first, nil, nil), http.StatusNotFound)
		wantStatus(t, doJSON(t, srv, http.MethodDelete, "/v1/queue/"+first, nil, nil), http.StatusNotFound)
	}
}

func TestPollingKeepsQueueEntryAndMatchedEntryExpires(t *testing.T) {
	matches := store.NewMemoryMatchStore(store.Options{})
	srv, clock := newClockServer(t, func(cfg *Config) { cfg.Matches = matches })
	id := wantStatus(t, enqueue(t, srv, 3), http.StatusAccepted)["queueId"].(string)
	for range 5 {
		clock.Advance(9 * time.Second)
		srv.Sweep()
		wantStatus(t, doJSON(t, srv, http.MethodGet, "/v1/queue/"+id, nil, nil), http.StatusOK)
	}
	matched := wantStatus(t, enqueue(t, srv, 3), http.StatusOK)

	m, err := matches.Get(context.Background(), matched["matchId"].(string))
	if err != nil || m.Versions.Content != 3 || m.MaxPlayers != 2 || m.CreatedAt != clock.Now().Unix() {
		t.Fatalf("recorded match = %+v, %v", m, err)
	}

	clock.Advance(59 * time.Second)
	srv.Sweep()
	wantStatus(t, doJSON(t, srv, http.MethodGet, "/v1/queue/"+id, nil, nil), http.StatusOK)
	clock.Advance(time.Second)
	wantStatus(t, doJSON(t, srv, http.MethodGet, "/v1/queue/"+id, nil, nil), http.StatusNotFound)
}

func TestLobbyExpiry(t *testing.T) {
	matches := store.NewMemoryMatchStore(store.Options{})
	srv, clock := newClockServer(t, func(cfg *Config) { cfg.Matches = matches })
	host, joiner := guestAuth(t, "g_host", "Host", clock.Now()), guestAuth(t, "g_join", "Join", clock.Now())
	body := map[string]any{"versions": testVersions}
	create := func() (string, string) {
		resp := wantStatus(t, doJSON(t, srv, http.MethodPost, "/v1/matches", body, host), http.StatusCreated)
		return "/v1/matches/" + resp["joinCode"].(string), resp["matchId"].(string)
	}

	idle, _ := create()
	clock.Advance(9 * time.Minute)
	wantStatus(t, doJSON(t, srv, http.MethodGet, idle, nil, nil), http.StatusOK) // activity
	clock.Advance(10*time.Minute - time.Second)
	wantStatus(t, doJSON(t, srv, http.MethodGet, idle, nil, nil), http.StatusOK)
	clock.Advance(10 * time.Minute)
	wantStatus(t, doJSON(t, srv, http.MethodGet, idle, nil, nil), http.StatusNotFound)
	wantStatus(t, doJSON(t, srv, http.MethodPost, idle+"/join", body, joiner), http.StatusNotFound)

	// A launched lobby lasts only as long as a ticket.
	full, matchID := create()
	wantStatus(t, doJSON(t, srv, http.MethodPost, full+"/join", body, joiner), http.StatusOK)
	for _, who := range []map[string]string{host, joiner} {
		wantStatus(t, doJSON(t, srv, http.MethodPost, full+"/ready", nil, who), http.StatusOK)
	}
	if _, err := matches.Get(context.Background(), matchID); err == nil {
		t.Fatal("unlaunched lobby was recorded")
	}
	wantStatus(t, doJSON(t, srv, http.MethodPost, full+"/launch", nil, host), http.StatusOK)
	if _, err := matches.Get(context.Background(), matchID); err != nil {
		t.Fatalf("launched match not recorded: %v", err)
	}
	clock.Advance(59 * time.Second)
	wantStatus(t, doJSON(t, srv, http.MethodGet, full, nil, nil), http.StatusOK)
	clock.Advance(time.Second)
	wantStatus(t, doJSON(t, srv, http.MethodGet, full, nil, nil), http.StatusNotFound)
}

func TestCapsReturn503WithRetryAfter(t *testing.T) {
	srv, clock := newClockServer(t, func(cfg *Config) {
		cfg.MaxLobbies = 2
		cfg.MaxQueueEntries = 2
	})
	host := guestAuth(t, "g_host", "Host", clock.Now())
	body := map[string]any{"versions": testVersions}
	for range 2 {
		wantStatus(t, doJSON(t, srv, http.MethodPost, "/v1/matches", body, host), http.StatusCreated)
	}
	rec := doJSON(t, srv, http.MethodPost, "/v1/matches", body, host)
	wantStatus(t, rec, http.StatusServiceUnavailable)
	if rec.Header().Get("Retry-After") != "60" || rec.Header().Get("Access-Control-Expose-Headers") != "Retry-After" {
		t.Fatalf("headers = %v", rec.Header())
	}

	first := wantStatus(t, enqueue(t, srv, 1), http.StatusAccepted)["queueId"].(string)
	wantStatus(t, enqueue(t, srv, 2), http.StatusAccepted)
	rec = enqueue(t, srv, 3)
	wantStatus(t, rec, http.StatusServiceUnavailable)
	if rec.Header().Get("Retry-After") != "10" {
		t.Fatalf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	// Nobody was evicted, and a request that pairs adds no entry.
	wantStatus(t, doJSON(t, srv, http.MethodGet, "/v1/queue/"+first, nil, nil), http.StatusOK)
	wantStatus(t, enqueue(t, srv, 1), http.StatusOK)

	clock.Advance(10 * time.Minute)
	srv.Sweep()
	wantStatus(t, doJSON(t, srv, http.MethodPost, "/v1/matches", body, host), http.StatusCreated)
	wantStatus(t, enqueue(t, srv, 3), http.StatusAccepted)
}

func TestLongNamesRejected(t *testing.T) {
	srv, _ := newClockServer(t, nil)
	long := strings.Repeat("a", 65)
	auth := guestAuth(t, "g_1", "A", newFakeClock().Now())
	for _, path := range []string{"/v1/matches", "/v1/queue"} {
		wantStatus(t, doJSON(t, srv, http.MethodPost, path, map[string]any{"mapId": long}, auth), http.StatusBadRequest)
		wantStatus(t, doJSON(t, srv, http.MethodPost, path, map[string]any{"mode": long}, auth), http.StatusBadRequest)
	}
}

func post(srv *Server, path, remote, forwarded string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, nil)
	req.RemoteAddr = remote
	if forwarded != "" {
		req.Header.Set("X-Forwarded-For", forwarded)
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

func TestRateLimits(t *testing.T) {
	srv, clock := newClockServer(t, func(cfg *Config) {
		cfg.PostLimit = RateLimit{PerSecond: 1, Burst: 3}
		cfg.GuestLimit = RateLimit{PerSecond: 0.1, Burst: 1}
	})
	const a, b = "198.51.100.1:1000", "198.51.100.2:1000"

	wantStatus(t, post(srv, "/v1/guests", a, ""), http.StatusCreated)
	rec := post(srv, "/v1/guests", a, "")
	wantStatus(t, rec, http.StatusTooManyRequests)
	if rec.Header().Get("Retry-After") != "10" {
		t.Fatalf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	// Another address, and the general bucket, are unaffected.
	wantStatus(t, post(srv, "/v1/guests", b, ""), http.StatusCreated)
	for range 3 {
		wantStatus(t, post(srv, "/v1/matches", a, ""), http.StatusUnauthorized)
	}
	for _, path := range []string{"/v1/matches", "/v1/queue", "/v1/desync", "/v1/replays", "/v1/matches/ABCDEF/join"} {
		wantStatus(t, post(srv, path, a, ""), http.StatusTooManyRequests)
	}
	// Without a trusted proxy, X-Forwarded-For cannot dodge the limit.
	wantStatus(t, post(srv, "/v1/matches", a, "203.0.113.9"), http.StatusTooManyRequests)
	// Reads are not limited.
	wantStatus(t, doJSON(t, srv, http.MethodGet, "/healthz", nil, nil), http.StatusOK)

	clock.Advance(time.Second)
	wantStatus(t, post(srv, "/v1/matches", a, ""), http.StatusUnauthorized)
	wantStatus(t, post(srv, "/v1/matches", a, ""), http.StatusTooManyRequests)
}

func TestClientAddr(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	cases := []struct {
		remote, forwarded, want string
		trusted                 []netip.Prefix
	}{
		{"10.0.0.1:1", "203.0.113.9", "10.0.0.1", nil},
		{"10.0.0.1:1", "203.0.113.9", "203.0.113.9", trusted},
		{"198.51.100.1:1", "203.0.113.9", "198.51.100.1", trusted},
		{"10.0.0.1:1", "1.2.3.4, 203.0.113.9, 10.0.0.2", "203.0.113.9", trusted},
		{"10.0.0.1:1", "garbage", "10.0.0.1", trusted},
		{"10.0.0.1:1", "", "10.0.0.1", trusted},
		{"[2001:db8:1:2:3:4:5:6]:1", "", "2001:db8:1:2::", nil},
		{"[::ffff:198.51.100.1]:1", "", "198.51.100.1", nil},
	}
	for _, c := range cases {
		req := httptest.NewRequest(http.MethodPost, "/", nil)
		req.RemoteAddr = c.remote
		if c.forwarded != "" {
			req.Header.Set("X-Forwarded-For", c.forwarded)
		}
		if got := clientAddr(req, c.trusted).String(); got != c.want {
			t.Fatalf("clientAddr(%s, %q) = %s, want %s", c.remote, c.forwarded, got, c.want)
		}
	}
}

func TestDesyncReportsSurviveRestart(t *testing.T) {
	dir := t.TempDir()
	srv, clock := newClockServer(t, func(cfg *Config) { cfg.DataDir = dir })
	for i := range 3 {
		clock.Advance(time.Second)
		wantStatus(t, doJSON(t, srv, http.MethodPost, "/v1/desync", map[string]any{
			"matchId": fmt.Sprintf("m_%d", i), "tick": i, "versions": map[string]any{"sim": 1}, "extra": "kept",
		}, nil), http.StatusAccepted)
	}
	if err := srv.Close(); err != nil {
		t.Fatal(err)
	}

	srv2, _ := newClockServer(t, func(cfg *Config) { cfg.DataDir = dir })
	reports := srv2.DesyncReports()
	if len(reports) != 3 || reports[0].MatchID != "m_0" || reports[2].Tick != 2 {
		t.Fatalf("reports after restart = %+v", reports)
	}
	var raw map[string]any
	if err := json.Unmarshal(reports[1].Raw, &raw); err != nil || raw["extra"] != "kept" {
		t.Fatalf("raw = %s, %v", reports[1].Raw, err)
	}
}

func TestReplayQuota(t *testing.T) {
	srv, clock := newClockServer(t, func(cfg *Config) {
		cfg.DataDir = t.TempDir()
		cfg.DiskQuotaBytes = 40 * (store.BlobOverhead + 100) // two player uploads
		cfg.MaxReplayBytes = 4 * store.BlobOverhead
	})
	player := guestAuth(t, "g_1", "A", clock.Now())
	put := func(n int) *httptest.ResponseRecorder {
		clock.Advance(time.Second)
		return upload(srv, http.MethodPost, "/v1/replays", []byte(strings.Repeat("x", n)), player)
	}
	var ids []string
	for range 3 {
		ids = append(ids, wantStatus(t, put(10), http.StatusCreated)["id"].(string))
	}
	wantStatus(t, doJSON(t, srv, http.MethodGet, "/v1/replays/"+ids[0], nil, nil), http.StatusNotFound)
	if rec := doJSON(t, srv, http.MethodGet, "/v1/replays/"+ids[2], nil, nil); rec.Code != http.StatusOK {
		t.Fatalf("GET newest = %d", rec.Code)
	}
	wantStatus(t, put(int(3*store.BlobOverhead)), http.StatusInsufficientStorage)
}

func heapAlloc() uint64 {
	runtime.GC()
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.HeapAlloc
}

// TestLoadStaysBounded is the ADR-0031 load test: 100,000 lobby and queue
// requests leave the maps at or below their caps, and after expiry the heap is
// within 20% of its baseline.
func TestLoadStaysBounded(t *testing.T) {
	// Rate limiting is off here so every request reaches the capped maps.
	srv, clock := newClockServer(t, nil)
	const requests = 100_000
	host := guestAuth(t, "g_host", "Host", clock.Now())
	call := func(i int) int {
		path, body := "/v1/matches", `{"versions":{"sim":1,"protocol":3,"content":1}}`
		if i%2 == 1 {
			// A version triple per request: nobody pairs, so the queue fills.
			path, body = "/v1/queue", fmt.Sprintf(`{"versions":{"protocol":3,"content":%d}}`, i)
		}
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		// A new address each time grows the limiter too.
		req.RemoteAddr = fmt.Sprintf("10.%d.%d.%d:1", i>>16&255, i>>8&255, i&255)
		if i%2 == 0 {
			req.Header.Set("Authorization", host["Authorization"])
		}
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec.Code
	}
	expire := func() {
		clock.Advance(11 * time.Minute)
		srv.Sweep()
	}

	call(0)
	call(1)
	expire()
	baseline := heapAlloc()

	refused := 0
	for i := range requests {
		if call(i) == http.StatusServiceUnavailable {
			refused++
		}
	}
	srv.mu.Lock()
	lobbies, queued, partitions := len(srv.lobbies), len(srv.queueEntries), len(srv.waiters)
	srv.mu.Unlock()
	if lobbies != DefaultMaxLobbies || queued != DefaultMaxQueueEntries || partitions > DefaultMaxQueueEntries {
		t.Fatalf("lobbies = %d, queue = %d, partitions = %d", lobbies, queued, partitions)
	}
	if want := requests - DefaultMaxLobbies - DefaultMaxQueueEntries; refused != want {
		t.Fatalf("refused = %d, want %d", refused, want)
	}
	if n := len(srv.posts.buckets); n > maxBuckets {
		t.Fatalf("limiter buckets = %d", n)
	}
	loaded := heapAlloc()

	expire()
	after := heapAlloc()
	t.Logf("heap: baseline %d, loaded %d, after expiry %d", baseline, loaded, after)
	if after > baseline+baseline/5 {
		t.Fatalf("heap after expiry = %d, want within 20%% of %d", after, baseline)
	}
	runtime.KeepAlive(srv)
}
