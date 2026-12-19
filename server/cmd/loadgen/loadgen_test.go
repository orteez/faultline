package main

import (
	"context"
	"testing"
	"time"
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
