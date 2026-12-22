package delivery

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/replay"
)

func record(id string) replay.Record {
	d := protocol.MatchDescriptor{
		V: 1, MatchID: "m", Mode: protocol.ModeCoop, Map: protocol.MatchMap{ID: "x"},
		Rules: protocol.MatchRules{Disasters: "off"},
		Slots: []protocol.MatchSlot{{Leader: "terra", Controller: protocol.ControllerHuman}},
	}
	return replay.Record{
		MatchID: id, Descriptor: d, Started: true, Reason: protocol.EndResult, WinReason: "elimination",
		Hashes:  []replay.Checkpoint{{Tick: 0, Hash: 1}},
		Desyncs: []replay.Desync{{Tick: 50, Slots: []int{1}}}, LockedSlots: []uint8{1},
	}
}

// The api is down, the relay restarts, and each file still arrives exactly once.
func TestRetryAcrossRestart(t *testing.T) {
	var mu sync.Mutex
	up := false
	stored := map[string]int{}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer svc" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if !up {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.Method == http.MethodPost {
			body, _ := io.ReadAll(r.Body)
			for _, want := range []string{`"desyncs":[{"tick":50,"slots":[1]}]`, `"lockedSlots":[1]`} {
				if !strings.Contains(string(body), want) {
					t.Errorf("result body lacks %s: %s", want, body)
				}
			}
		}
		key := r.Method + " " + r.URL.Path
		stored[key]++
		if r.Method == http.MethodPut {
			w.WriteHeader(http.StatusConflict) // an earlier attempt stored it
		}
	}))
	defer api.Close()

	cfg := Config{
		Dir: t.TempDir(), APIURL: api.URL, ServiceToken: "svc", MinBackoff: 5 * time.Millisecond,
		MaxBackoff: 10 * time.Millisecond, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	s, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx); close(done) }()
	if err := s.Add(record("..")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return s.Failures() >= 2 })
	cancel()
	<-done
	if files, _ := filepath.Glob(filepath.Join(cfg.Dir, "*.json")); len(files) != 1 {
		t.Fatalf("spool = %v", files)
	}

	restarted, err := New(cfg)
	if err != nil || restarted.Depth() != 1 || restarted.OldestAge() <= 0 {
		t.Fatalf("reload: %v depth=%d", err, restarted.Depth())
	}
	mu.Lock()
	up = true
	mu.Unlock()
	ctx, cancel = context.WithCancel(context.Background())
	defer cancel()
	go restarted.Run(ctx)
	waitFor(t, func() bool { return restarted.Depth() == 0 })
	waitFor(t, func() bool {
		files, _ := os.ReadDir(cfg.Dir)
		return len(files) == 0
	})
	mu.Lock()
	defer mu.Unlock()
	if len(stored) != 2 || stored["POST /v1/matches/../result"] != 1 || stored["PUT /v1/replays/.."] != 1 {
		t.Fatalf("stored = %v", stored)
	}
}

func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !ok(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached")
		}
	}
}

// An upload the api will never accept is set aside, not retried forever.
func TestPermanentFailureIsDeadLettered(t *testing.T) {
	for _, status := range []int{http.StatusBadRequest, http.StatusNotFound, http.StatusRequestEntityTooLarge} {
		api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		}))
		cfg := Config{
			Dir: t.TempDir(), APIURL: api.URL, MinBackoff: 5 * time.Millisecond,
			Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		}
		s, err := New(cfg)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { s.Run(ctx); close(done) }()
		if err := s.Add(record("m_dead")); err != nil {
			t.Fatal(err)
		}
		waitFor(t, func() bool { return s.Depth() == 0 })
		cancel()
		<-done
		api.Close()
		if s.Failures() != 2 {
			t.Fatalf("status %d: failures = %d", status, s.Failures())
		}
		live, _ := filepath.Glob(filepath.Join(cfg.Dir, "*.json"))
		dead, _ := filepath.Glob(filepath.Join(cfg.Dir, deadDir, "*.json"))
		if len(live) != 0 || len(dead) != 1 {
			t.Fatalf("status %d: spool %v, dead %v", status, live, dead)
		}
		if restarted, err := New(cfg); err != nil || restarted.Depth() != 0 {
			t.Fatalf("reload: %v", err)
		}
	}
}
