package api

// Regression tests for the ADR-0030 security review.

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/store"
)

// Guest uploads and anonymous desync posts must not evict official replays or
// reports of real matches.
func TestPlayerWritesCannotEvictServiceData(t *testing.T) {
	ctx := context.Background()
	srv, clock := newClockServer(t, func(cfg *Config) {
		cfg.DiskQuotaBytes = 40 * (store.BlobOverhead + 600)
		cfg.PostLimit = RateLimit{PerSecond: 1, Burst: 1e9}
	})
	d := launch(t, srv)
	player := guestAuth(t, "g_1", "A", clock.Now())
	blob := store.Blob{Data: []byte("official"), ContentType: "a/b"}
	if err := srv.blobs.Create(ctx, store.KindReplay, "official", blob); err != nil {
		t.Fatal(err)
	}
	report := func(matchID string) map[string]any {
		return map[string]any{"matchId": matchID, "tick": 1, "versions": map[string]any{"sim": 1}}
	}
	clock.Advance(time.Second)
	real := wantStatus(t, doJSON(t, srv, http.MethodPost, "/v1/desync", report(d.MatchID), player), http.StatusAccepted)

	for range 100 {
		clock.Advance(time.Second)
		upload(srv, http.MethodPost, "/v1/replays", []byte("junk"), player)
		doJSON(t, srv, http.MethodPost, "/v1/desync", report("m_fake"), nil)
		doJSON(t, srv, http.MethodPost, "/v1/desync", report(d.MatchID), nil) // no identity
		doJSON(t, srv, http.MethodPost, "/v1/desync", report(d.MatchID), player)
	}
	if _, err := srv.blobs.Get(ctx, store.KindReplay, "official"); err != nil {
		t.Fatalf("official replay: %v", err)
	}
	for _, r := range srv.DesyncReports() {
		if r.ID == real["id"] {
			return
		}
	}
	t.Fatal("the first report of the real match was evicted")
}

// A second queue request from an account replaces the first.
func TestRequeueReplacesEntry(t *testing.T) {
	srv, clock := newClockServer(t, nil)
	player := guestAuth(t, "g_1", "A", clock.Now())
	req := map[string]any{"mode": "1v1", "versions": map[string]any{"sim": 1, "protocol": protocol.ProtocolVersion, "content": 1}}
	first := wantStatus(t, doJSON(t, srv, http.MethodPost, "/v1/queue", req, player), http.StatusAccepted)
	second := wantStatus(t, doJSON(t, srv, http.MethodPost, "/v1/queue", req, player), http.StatusAccepted)
	wantStatus(t, doJSON(t, srv, http.MethodGet, "/v1/queue/"+first["queueId"].(string), nil, nil), http.StatusNotFound)
	wantStatus(t, doJSON(t, srv, http.MethodGet, "/v1/queue/"+second["queueId"].(string), nil, nil), http.StatusOK)
}
