package relay

import (
	"bytes"
	"errors"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

var t0 = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

func hello() protocol.Hello {
	return protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 0x12345678, MatchID: "m"}
}

func newStartedRoom(t *testing.T, n int, cfg Config) (*Room, *FakeClock) {
	t.Helper()
	clk := NewFakeClock(t0)
	cfg.Players = n
	r := NewRoom("m", cfg, clk)
	for i := 0; i < n; i++ {
		w, evs, err := r.Join(hello())
		if err != nil {
			t.Fatal(err)
		}
		if int(w.PlayerID) != i {
			t.Fatalf("slot %d got %d", i, w.PlayerID)
		}
		if i == n-1 {
			if len(evs) != 1 {
				t.Fatalf("expected StartEvent, got %v", evs)
			}
			if _, ok := evs[0].(StartEvent); !ok {
				t.Fatalf("expected StartEvent, got %T", evs[0])
			}
		}
	}
	return r, clk
}

func cmd(kind uint8, body ...byte) protocol.Command {
	return protocol.Command{Kind: kind, Player: 0xEE, Body: body}
}

func turns(evs []Event) []protocol.Turn {
	var out []protocol.Turn
	for _, e := range evs {
		if te, ok := e.(TurnEvent); ok {
			out = append(out, te.Turn)
		}
	}
	return out
}

// step advances the clock by one tick and runs Tick, keeping all players alive.
func step(r *Room, clk *FakeClock) []Event {
	clk.Advance(r.Config().TickInterval)
	return r.Tick()
}

func TestTurnsEmittedEveryTickIncludingEmpty(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{})
	for i := uint32(0); i < 5; i++ {
		ts := turns(step(r, clk))
		if len(ts) != 1 || ts[0].Tick != i || len(ts[0].Commands) != 0 {
			t.Fatalf("tick %d: %+v", i, ts)
		}
	}
}

func TestTurnOrderingAndPlayerOverwrite(t *testing.T) {
	r, clk := newStartedRoom(t, 3, Config{})
	// Arrival order: p2, p0, p1(late, target 0 but scheduled into 3), p0.
	mustSubmit(t, r, 2, 3, cmd(1, 0xA))
	mustSubmit(t, r, 0, 3, cmd(2, 0xB))
	step(r, clk) // turn 0
	step(r, clk) // turn 1
	step(r, clk) // turn 2
	if got, _ := r.Submit(1, protocol.Submit{TargetTick: 0, Commands: []protocol.Command{cmd(3, 0xC)}}); got != 3 {
		t.Fatalf("late command scheduled into %d, want 3", got)
	}
	mustSubmit(t, r, 0, 3, cmd(4, 0xD))
	ts := turns(step(r, clk))
	if len(ts) != 1 || ts[0].Tick != 3 {
		t.Fatalf("got %+v", ts)
	}
	want := []struct{ kind, player, body uint8 }{{1, 2, 0xA}, {2, 0, 0xB}, {3, 1, 0xC}, {4, 0, 0xD}}
	if len(ts[0].Commands) != len(want) {
		t.Fatalf("commands %+v", ts[0].Commands)
	}
	for i, w := range want {
		c := ts[0].Commands[i]
		if c.Kind != w.kind || c.Player != w.player || c.Body[0] != w.body {
			t.Fatalf("cmd %d = %+v, want %+v", i, c, w)
		}
	}
	if r.Stats().LateCommands != 1 {
		t.Fatalf("late = %d", r.Stats().LateCommands)
	}
}

func mustSubmit(t *testing.T, r *Room, p PlayerID, tick uint32, cs ...protocol.Command) {
	t.Helper()
	if _, err := r.Submit(p, protocol.Submit{TargetTick: tick, Commands: cs}); err != nil {
		t.Fatal(err)
	}
}

// TestDeterministicTurnBytes replays the same input script into two rooms and
// requires byte-identical TURN streams.
func TestDeterministicTurnBytes(t *testing.T) {
	run := func() []byte {
		r, clk := newStartedRoom(t, 2, Config{})
		var out []byte
		for tick := uint32(0); tick < 200; tick++ {
			if tick%3 == 0 {
				mustSubmit(t, r, PlayerID(tick%2), tick+3, cmd(5, byte(tick), byte(tick>>8)))
			}
			if tick%7 == 0 {
				mustSubmit(t, r, 1, tick, cmd(7, 1, 2, 0)) // late on purpose
			}
			for _, tr := range turns(step(r, clk)) {
				b, err := tr.Encode()
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, b...)
			}
			r.Touch(0)
			r.Touch(1)
		}
		return out
	}
	a, b := run(), run()
	if !bytes.Equal(a, b) || len(a) == 0 {
		t.Fatal("turn streams differ between identical runs")
	}
}

func TestBodiesAreCopied(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{})
	body := []byte{1, 2, 3}
	mustSubmit(t, r, 0, 0, protocol.Command{Kind: 3, Body: body})
	body[0] = 99
	ts := turns(step(r, clk))
	if ts[0].Commands[0].Body[0] != 1 {
		t.Fatal("relay aliased the caller's frame buffer")
	}
}

func TestVersionMismatchRejected(t *testing.T) {
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{Players: 3}, clk)
	bad := hello()
	bad.ProtocolVersion++
	if _, _, err := r.Join(bad); !errors.Is(err, protocol.RejectProtocolMismatch) {
		t.Fatalf("got %v", err)
	}
	if _, _, err := r.Join(hello()); err != nil {
		t.Fatal(err)
	}
	sim := hello()
	sim.SimVersion = 2
	if _, _, err := r.Join(sim); !errors.Is(err, protocol.RejectSimMismatch) {
		t.Fatalf("got %v", err)
	}
	content := hello()
	content.ContentVersion = 1
	if _, _, err := r.Join(content); !errors.Is(err, protocol.RejectContentMismatch) {
		t.Fatalf("got %v", err)
	}
	if _, _, err := r.Join(hello()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.Join(hello()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.Join(hello()); !errors.Is(err, protocol.RejectMatchFull) {
		t.Fatalf("got %v", err)
	}
}

func TestDesyncDetection(t *testing.T) {
	r, clk := newStartedRoom(t, 3, Config{HashInterval: 50})
	for i := 0; i < 101; i++ {
		step(r, clk)
		for p := PlayerID(0); p < 3; p++ {
			r.Touch(p)
		}
	}
	// Checkpoint 50: all agree -> no event.
	for p := PlayerID(0); p < 3; p++ {
		evs, err := r.ReportHash(p, protocol.Hash{Tick: 50, StateHash: 0xAAAA})
		if err != nil || len(evs) != 0 {
			t.Fatalf("agree: %v %v", evs, err)
		}
	}
	// Checkpoint 100: player 1 diverges; event fires on the last report.
	_, _ = r.ReportHash(2, protocol.Hash{Tick: 100, StateHash: 0xBBBB})
	_, _ = r.ReportHash(1, protocol.Hash{Tick: 100, StateHash: 0xDEAD})
	evs, err := r.ReportHash(0, protocol.Hash{Tick: 100, StateHash: 0xBBBB})
	if err != nil || len(evs) != 1 {
		t.Fatalf("expected desync, got %v %v", evs, err)
	}
	d := evs[0].(DesyncEvent)
	want := []protocol.PlayerHash{{PlayerID: 0, Hash: 0xBBBB}, {PlayerID: 1, Hash: 0xDEAD}, {PlayerID: 2, Hash: 0xBBBB}}
	if d.Tick != 100 || len(d.Hashes) != 3 {
		t.Fatalf("desync %+v", d)
	}
	for i := range want {
		if d.Hashes[i] != want[i] {
			t.Fatalf("hash %d = %+v want %+v", i, d.Hashes[i], want[i])
		}
	}
	if !r.Desynced() {
		t.Fatal("room should be desynced")
	}
	if _, err := r.ReportHash(0, protocol.Hash{Tick: 51}); !errors.Is(err, ErrBadHashTick) {
		t.Fatalf("non-checkpoint tick: %v", err)
	}
	if _, err := r.ReportHash(0, protocol.Hash{Tick: 150}); !errors.Is(err, ErrBadHashTick) {
		t.Fatalf("future tick: %v", err)
	}
}

func TestDesyncDetectedOnWindowExpiry(t *testing.T) {
	r, clk := newStartedRoom(t, 3, Config{HashInterval: 10, HashWindow: 20})
	for i := 0; i < 11; i++ {
		step(r, clk)
	}
	_, _ = r.ReportHash(0, protocol.Hash{Tick: 10, StateHash: 1})
	_, _ = r.ReportHash(1, protocol.Hash{Tick: 10, StateHash: 2})
	// Player 2 never reports; window expires at nextTurn >= 30.
	var found bool
	for i := 0; i < 25 && !found; i++ {
		for _, e := range step(r, clk) {
			if d, ok := e.(DesyncEvent); ok && d.Tick == 10 {
				found = true
			}
		}
	}
	if !found {
		t.Fatal("expected desync after window expiry")
	}
}

func TestSilenceAITakeover(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{SilenceTimeout: 10 * time.Second})
	var takeover *TakeoverEvent
	var takeoverIdx, turnIdx int
	for i := 0; i < 400 && takeover == nil; i++ {
		r.Touch(0) // player 0 keeps talking; player 1 is silent
		evs := step(r, clk)
		for j, e := range evs {
			switch v := e.(type) {
			case TakeoverEvent:
				takeover, takeoverIdx = &v, j
			case TurnEvent:
				turnIdx = j
			}
		}
	}
	if takeover == nil || takeover.Player != 1 {
		t.Fatalf("expected takeover of player 1, got %+v", takeover)
	}
	elapsed := clk.Now().Sub(t0)
	if elapsed <= 10*time.Second || elapsed > 10*time.Second+100*time.Millisecond {
		t.Fatalf("takeover after %v", elapsed)
	}
	if takeoverIdx > turnIdx {
		t.Fatal("takeover must be delivered before the TURN it applies to")
	}
	if takeover.Tick != r.NextTurn()-1 {
		t.Fatalf("takeover tick %d, turn %d", takeover.Tick, r.NextTurn()-1)
	}
	if _, err := r.Submit(1, protocol.Submit{TargetTick: r.NextTurn(), Commands: []protocol.Command{cmd(7, 1, 1, 0)}}); !errors.Is(err, ErrAIControlled) {
		t.Fatalf("AI-controlled player submit: %v", err)
	}
	// Exactly once.
	for i := 0; i < 50; i++ {
		r.Touch(0)
		for _, e := range step(r, clk) {
			if _, ok := e.(TakeoverEvent); ok {
				t.Fatal("takeover emitted twice")
			}
		}
	}
}

func TestRateLimit(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{CommandsPerSecond: 10, CommandBurst: 5, MaxCommandsPerTurn: 100})
	for i := 0; i < 5; i++ {
		mustSubmit(t, r, 0, 3, cmd(7, 1, 1, 0))
	}
	if _, err := r.Submit(0, protocol.Submit{TargetTick: 3, Commands: []protocol.Command{cmd(7, 1, 1, 0)}}); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("expected rate limit, got %v", err)
	}
	// Other players are unaffected.
	mustSubmit(t, r, 1, 3, cmd(7, 1, 1, 0))
	// 100 ms refills one token at 10/s.
	clk.Advance(100 * time.Millisecond)
	mustSubmit(t, r, 0, 3, cmd(7, 1, 1, 0))
	if r.Stats().RateLimited != 1 {
		t.Fatalf("rate limited = %d", r.Stats().RateLimited)
	}
}

func TestPerTurnCapAndFutureLimit(t *testing.T) {
	r, _ := newStartedRoom(t, 2, Config{MaxCommandsPerTurn: 2, MaxFutureTicks: 10})
	two := []protocol.Command{cmd(7, 1, 1, 0), cmd(7, 1, 2, 0)}
	if _, err := r.Submit(0, protocol.Submit{TargetTick: 4, Commands: two}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Submit(0, protocol.Submit{TargetTick: 4, Commands: two[:1]}); !errors.Is(err, ErrTurnFull) {
		t.Fatalf("got %v", err)
	}
	if _, err := r.Submit(0, protocol.Submit{TargetTick: 11, Commands: two[:1]}); !errors.Is(err, ErrTooFarAhead) {
		t.Fatalf("got %v", err)
	}
}

func TestAdaptiveInputDelay(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{})
	if r.InputDelay() != 3 {
		t.Fatalf("default delay %d", r.InputDelay())
	}
	// Low RTT keeps the floor of 3.
	r.ObserveRTT(0, 30*time.Millisecond)
	r.ObserveRTT(1, 30*time.Millisecond)
	step(r, clk)
	if r.InputDelay() != 3 {
		t.Fatalf("low rtt delay %d", r.InputDelay())
	}
	// 300 ms RTT on one player: ceil((300+2*150)/50)+1 = 13 -> clamped to 12.
	r.ObserveRTT(1, 1000*time.Millisecond)
	for i := 0; i < 50; i++ {
		r.ObserveRTT(1, 300*time.Millisecond)
	}
	var hint int
	for _, e := range step(r, clk) {
		if d, ok := e.(InputDelayEvent); ok {
			hint = d.Ticks
		}
	}
	if hint <= 3 || hint != r.InputDelay() {
		t.Fatalf("expected increased hint, got %d (delay %d)", hint, r.InputDelay())
	}
	high := r.InputDelay()
	// RTT recovers: delay shrinks gradually (at most one tick per 5 s).
	for i := 0; i < 100; i++ {
		r.ObserveRTT(1, 30*time.Millisecond)
	}
	step(r, clk)
	if r.InputDelay() < high-1 {
		t.Fatalf("delay dropped too fast: %d -> %d", high, r.InputDelay())
	}
	for i := 0; i < 20*60; i++ {
		r.Touch(0)
		r.Touch(1)
		step(r, clk)
	}
	if r.InputDelay() != 3 {
		t.Fatalf("delay should settle at floor, got %d", r.InputDelay())
	}
}

func TestSubmitBeforeStart(t *testing.T) {
	r := NewRoom("m", Config{Players: 2}, NewFakeClock(t0))
	if _, _, err := r.Join(hello()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Submit(0, protocol.Submit{Commands: []protocol.Command{cmd(7)}}); !errors.Is(err, ErrNotStarted) {
		t.Fatalf("got %v", err)
	}
	if evs := r.Tick(); evs != nil {
		t.Fatal("no turns before start")
	}
	if _, err := r.Submit(5, protocol.Submit{}); !errors.Is(err, ErrUnknownPlayer) {
		t.Fatalf("got %v", err)
	}
}
