package main

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/relay"
	"github.com/orteez/faultline/server/internal/wsserver"
)

func TestLoadgenCapacitySmoke(t *testing.T) {
	rep, err := Run(context.Background(), Config{
		InProcess: true,
		Matches:   25,
		Players:   2,
		Duration:  1500 * time.Millisecond,
		CmdRateHz: 2.0,
		MaxP99Ms:  20,
		MaxGapMs:  300,
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if rep.Errors != 0 {
		t.Fatalf("expected 0 errors, got %d (%+v)", rep.Errors, rep)
	}
	if rep.Desyncs != 0 {
		t.Fatalf("expected 0 desyncs, got %d (%+v)", rep.Desyncs, rep)
	}
	if rep.TurnsReceived == 0 {
		t.Fatalf("expected turns received > 0 (%+v)", rep)
	}
	if rep.CommandsSent == 0 {
		t.Fatalf("expected commands sent > 0 (%+v)", rep)
	}
	if rep.TurnLatencyP99Ms >= 20 {
		t.Fatalf("expected p99 < 20ms, got %.2fms (%+v)", rep.TurnLatencyP99Ms, rep)
	}
	if !rep.Passed {
		t.Fatalf("expected Passed=true, got violations=%v (%+v)", rep.Violations, rep)
	}
}

func TestLoadgenImpairmentSmoke(t *testing.T) {
	rep, err := Run(context.Background(), Config{
		InProcess: true,
		Matches:   1,
		Players:   6,
		Duration:  1500 * time.Millisecond,
		CmdRateHz: 2.0,
		Delay:     30 * time.Millisecond,
		Jitter:    15 * time.Millisecond,
		MaxP99Ms:  100, // 30ms +/- 15ms one-way downlink delay is expected here
		MaxGapMs:  300,
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if rep.Errors != 0 {
		t.Fatalf("expected 0 errors, got %d (%+v)", rep.Errors, rep)
	}
	if rep.Desyncs != 0 {
		t.Fatalf("expected 0 desyncs, got %d (%+v)", rep.Desyncs, rep)
	}
	if rep.TurnsReceived == 0 {
		t.Fatalf("expected turns received > 0 (%+v)", rep)
	}
	if rep.CommandsSent == 0 {
		t.Fatalf("expected commands sent > 0 (%+v)", rep)
	}
	if rep.MaxTurnGapMs >= 300 {
		t.Fatalf("expected MaxTurnGapMs < 300ms, got %.2fms (%+v)", rep.MaxTurnGapMs, rep)
	}
	if !rep.Passed {
		t.Fatalf("expected Passed=true, got violations=%v (%+v)", rep.Violations, rep)
	}
}

func TestLoadgenDetectsStall(t *testing.T) {
	rep, err := Run(context.Background(), Config{
		InProcess:   true,
		Matches:     2,
		Players:     2,
		Duration:    1500 * time.Millisecond,
		CmdRateHz:   2.0,
		MaxP99Ms:    20,
		MaxGapMs:    300,
		InjectStall: 150 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if rep.Passed {
		t.Fatalf("expected Passed=false when broadcast stall is injected (%+v)", rep)
	}
	if len(rep.Violations) == 0 {
		t.Fatalf("expected non-empty violations when broadcast stall is injected (%+v)", rep)
	}
}

func TestLongGapBudget(t *testing.T) {
	cfg := Config{MaxP99Ms: 1000, MaxGapMs: 1000, LongGapMs: 300, MaxLongGaps: 25}
	run := func(maxGapMs float64, longGaps ...uint64) Report {
		results := make([]clientStats, len(longGaps))
		for i, n := range longGaps {
			results[i] = clientStats{turnsReceived: 1, maxGapMs: maxGapMs, longGaps: n}
		}
		return buildReport(cfg, 1, results, 0, 0)
	}
	if rep := run(380, 13, 12); !rep.Passed || rep.LongGaps != 25 {
		t.Fatalf("a run at the budget must pass (%+v)", rep)
	}
	if rep := run(380, 13, 13); rep.Passed {
		t.Fatalf("a run over the budget must fail (%+v)", rep)
	}
	if rep := run(1001, 1); rep.Passed {
		t.Fatalf("one gap over the hard limit must fail (%+v)", rep)
	}
}

func TestInputDelayLimit(t *testing.T) {
	results := []clientStats{{turnsReceived: 1, maxDelay: 3}, {turnsReceived: 1, maxDelay: 5}}
	cfg := Config{MaxP99Ms: 1000, MaxGapMs: 1000}
	if rep := buildReport(cfg, 1, results, 0, 0); !rep.Passed || rep.MaxInputDelay != 5 {
		t.Fatalf("no limit is set, so 5 ticks must be reported and pass (%+v)", rep)
	}
	cfg.MaxDelay = 4
	if rep := buildReport(cfg, 1, results, 0, 0); rep.Passed {
		t.Fatalf("5 ticks must fail a limit of 4 (%+v)", rep)
	}
}

func TestLongGapsCountedPerClient(t *testing.T) {
	rep, err := Run(context.Background(), Config{
		InProcess:   true,
		Matches:     1,
		Players:     2,
		Duration:    1500 * time.Millisecond,
		MaxP99Ms:    1000,
		MaxGapMs:    1000,
		LongGapMs:   300,
		MaxLongGaps: 1,
		InjectStall: 400 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if rep.LongGaps != 2 || rep.Passed {
		t.Fatalf("one 400 ms stall must count once per client and exceed a budget of 1 (%+v)", rep)
	}
}

// A connection that takes a few seconds to set up, as on a lossy path, does not
// lose the client and with it the whole match.
func TestSlowConnectStillStartsMatch(t *testing.T) {
	t.Parallel()
	srv := wsserver.New(wsserver.Options{
		Room:           relay.Config{Players: 2},
		OriginPatterns: []string{"*"},
		Logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	hs := httptest.NewServer(srv)
	defer hs.Close()
	defer srv.Close()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	var accepted atomic.Int32
	go func() {
		for {
			client, err := ln.Accept()
			if err != nil {
				return
			}
			var wait time.Duration
			if accepted.Add(1) == 1 {
				wait = 6 * time.Second
			}
			go func() {
				defer client.Close()
				time.Sleep(wait)
				upstream, err := net.Dial("tcp", hs.Listener.Addr().String())
				if err != nil {
					return
				}
				defer upstream.Close()
				go func() { _, _ = io.Copy(upstream, client) }()
				_, _ = io.Copy(client, upstream)
			}()
		}
	}()

	report, err := Run(context.Background(), Config{
		Addr:     "ws://" + ln.Addr().String() + "/ws",
		Matches:  1,
		Players:  2,
		Duration: 8 * time.Second,
		MaxP99Ms: 100_000,
		MaxGapMs: 100_000,
	})
	if err != nil {
		t.Fatal(err)
	}
	if report.Errors != 0 || report.TurnsReceived == 0 {
		t.Fatalf("errors = %d, turns = %d", report.Errors, report.TurnsReceived)
	}
}
