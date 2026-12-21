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
	var takeoverTurn protocol.Turn
	var takeoverIdx, turnIdx int
	for i := 0; i < 400 && takeover == nil; i++ {
		r.Touch(0) // player 0 keeps talking; player 1 is silent
		mustSubmit(t, r, 0, r.NextTurn(), cmd(protocol.KindStop, 1, 0, 0))
		evs := step(r, clk)
		for j, e := range evs {
			switch v := e.(type) {
			case TakeoverEvent:
				takeover, takeoverIdx = &v, j
			case TurnEvent:
				turnIdx = j
				takeoverTurn = v.Turn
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
	if len(takeoverTurn.Commands) < 2 {
		t.Fatalf("expected system PlayerControl prepended before player cmd, got %+v", takeoverTurn.Commands)
	}
	sysCmd := takeoverTurn.Commands[0]
	if sysCmd.Kind != protocol.KindPlayerControl || sysCmd.Player != protocol.SystemPlayer {
		t.Fatalf("first cmd = %+v, want KindPlayerControl from SystemPlayer", sysCmd)
	}
	if !bytes.Equal(sysCmd.Body, []byte{1, protocol.ControlAI}) {
		t.Fatalf("body = %v, want [1 %d]", sysCmd.Body, protocol.ControlAI)
	}
	if takeoverTurn.Commands[1].Kind != protocol.KindStop || takeoverTurn.Commands[1].Player != 0 {
		t.Fatalf("second cmd = %+v, want player 0 Stop", takeoverTurn.Commands[1])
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

func TestForbiddenPlayerControlSubmit(t *testing.T) {
	r, _ := newStartedRoom(t, 2, Config{CommandBurst: 1})
	pc := protocol.Command{Kind: protocol.KindPlayerControl, Player: 0, Body: []byte{0, protocol.ControlAI}}
	if _, err := r.Submit(0, protocol.Submit{TargetTick: 0, Commands: []protocol.Command{pc}}); !errors.Is(err, ErrForbiddenCommand) {
		t.Fatalf("got %v, want ErrForbiddenCommand", err)
	}
	// Rejection must not consume rate-limit tokens.
	mustSubmit(t, r, 0, 0, cmd(protocol.KindStop, 1, 0, 0))
}

func TestSnapshotRequestRoundRobin(t *testing.T) {
	rDefault := NewRoom("d", Config{}, NewFakeClock(t0))
	if rDefault.Config().SnapshotInterval != 1200 {
		t.Fatalf("default SnapshotInterval = %d, want 1200", rDefault.Config().SnapshotInterval)
	}
	if rDefault.Config().MaxHistoryTurns != 24000 {
		t.Fatalf("default MaxHistoryTurns = %d, want 24000", rDefault.Config().MaxHistoryTurns)
	}

	r, clk := newStartedRoom(t, 3, Config{SnapshotInterval: 5})
	var reqs []SnapshotRequestEvent
	for i := 0; i < 16; i++ {
		for p := PlayerID(0); p < 3; p++ {
			r.Touch(p)
		}
		for _, e := range step(r, clk) {
			if sr, ok := e.(SnapshotRequestEvent); ok {
				reqs = append(reqs, sr)
			}
		}
	}
	want := []SnapshotRequestEvent{
		{Player: 0, Tick: 5},
		{Player: 1, Tick: 10},
		{Player: 2, Tick: 15},
	}
	if len(reqs) != len(want) {
		t.Fatalf("reqs = %+v, want %+v", reqs, want)
	}
	for i := range want {
		if reqs[i] != want[i] {
			t.Fatalf("req %d = %+v, want %+v", i, reqs[i], want[i])
		}
	}

	// Disconnected players are skipped.
	r.Disconnect(0)
	var skipped SnapshotRequestEvent
	for i := 0; i < 5; i++ {
		for p := PlayerID(0); p < 3; p++ {
			r.Touch(p)
		}
		for _, e := range step(r, clk) {
			if sr, ok := e.(SnapshotRequestEvent); ok {
				skipped = sr
			}
		}
	}
	if skipped.Player != 1 || skipped.Tick != 20 {
		t.Fatalf("skipped = %+v, want {Player:1 Tick:20}", skipped)
	}
}

func TestStoreSnapshotAndRejoin(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{HashInterval: 5, MaxHistoryTurns: 10})
	if v := r.Versions(); v != hello().Versions() {
		t.Fatalf("versions = %+v, want %+v", v, hello().Versions())
	}

	for i := 0; i < 8; i++ {
		if i == 2 || i == 6 {
			mustSubmit(t, r, 0, uint32(i), cmd(protocol.KindStop, 1, byte(i), 0))
		}
		r.Touch(0)
		r.Touch(1)
		step(r, clk)
	}

	// Validation errors.
	if err := r.StoreSnapshot(9, 5, 1, []byte("x")); !errors.Is(err, ErrUnknownPlayer) {
		t.Fatalf("unknown player: %v", err)
	}
	if err := r.StoreSnapshot(0, r.NextTurn()+1, 1, []byte("x")); !errors.Is(err, ErrSnapshotInvalid) {
		t.Fatalf("future tick: %v", err)
	}
	if err := r.StoreSnapshot(0, 5, 1, make([]byte, maxSnapshotBytes+1)); !errors.Is(err, ErrSnapshotInvalid) {
		t.Fatalf("oversized snapshot: %v", err)
	}

	// Conflict with pending checkpoint hash.
	if _, err := r.ReportHash(0, protocol.Hash{Tick: 5, StateHash: 0xCAFE}); err != nil {
		t.Fatal(err)
	}
	if err := r.StoreSnapshot(0, 5, 0xBAD0, []byte("snap")); !errors.Is(err, ErrSnapshotConflict) {
		t.Fatalf("pending hash conflict: %v", err)
	}
	// Agree at tick 5 so it moves to judged checkpoints.
	if _, err := r.ReportHash(1, protocol.Hash{Tick: 5, StateHash: 0xCAFE}); err != nil {
		t.Fatal(err)
	}
	if err := r.StoreSnapshot(0, 5, 0xBAD0, []byte("snap")); !errors.Is(err, ErrSnapshotConflict) {
		t.Fatalf("judged hash conflict: %v", err)
	}

	// Rejoin before any snapshot starts from tick 0.
	rejoinHello := hello()
	rejoinHello.Resume = true
	rejoinHello.PlayerID = 1
	w, snap, buffered, err := r.Rejoin(rejoinHello)
	if err != nil {
		t.Fatal(err)
	}
	if w.StartTick != 0 || snap != nil || len(buffered) != 8 {
		t.Fatalf("no-snap rejoin: w=%+v snap=%v len=%d", w, snap, len(buffered))
	}

	// Store valid snapshot and confirm caller/rejoin copies are isolated.
	payload := []byte("state-at-5")
	if err := r.StoreSnapshot(0, 5, 0xCAFE, payload); err != nil {
		t.Fatal(err)
	}
	payload[0] = 'X'

	r.Disconnect(1)
	w, snap, buffered, err = r.Rejoin(rejoinHello)
	if err != nil {
		t.Fatal(err)
	}
	if w.StartTick != 5 || snap == nil || snap.Tick != 5 || snap.Hash != 0xCAFE || string(snap.Data) != "state-at-5" {
		t.Fatalf("snap rejoin: w=%+v snap=%+v", w, snap)
	}
	if len(buffered) != 3 || buffered[0].Tick != 5 || buffered[2].Tick != 7 {
		t.Fatalf("buffered = %+v, want ticks 5..7", buffered)
	}
	snap.Data[0] = 'Z'
	_, snap2, _, err := r.Rejoin(rejoinHello)
	if err != nil || string(snap2.Data) != "state-at-5" {
		t.Fatalf("snapshot aliased: %+v %v", snap2, err)
	}

	// TurnLog returns only non-empty turns.
	log := r.TurnLog()
	if len(log) != 2 || log[0].Tick != 2 || log[1].Tick != 6 {
		t.Fatalf("turnLog = %+v, want ticks [2 6]", log)
	}

	// Advance past MaxHistoryTurns (10) so tick 2 is evicted.
	for i := 0; i < 6; i++ {
		r.Touch(0)
		r.Touch(1)
		step(r, clk)
	}
	log = r.TurnLog()
	if len(log) != 1 || log[0].Tick != 6 {
		t.Fatalf("turnLog after wrap = %+v, want [6]", log)
	}
	rejoinBad := rejoinHello
	rejoinBad.PlayerID = 9
	if _, _, _, err := r.Rejoin(rejoinBad); !errors.Is(err, ErrUnknownPlayer) {
		t.Fatalf("unknown rejoin player: %v", err)
	}
	rejoinBad = rejoinHello
	rejoinBad.SimVersion = 99
	if _, _, _, err := r.Rejoin(rejoinBad); !errors.Is(err, protocol.RejectSimMismatch) {
		t.Fatalf("version mismatch rejoin: %v", err)
	}
}

func TestMarkCaughtUpEmitsControlHuman(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{SilenceTimeout: 100 * time.Millisecond})
	for i := 0; i < 4; i++ {
		r.Touch(0)
		step(r, clk)
	}
	// Player 1 is now AI-controlled.
	if err := r.StoreSnapshot(1, 0, 0, []byte("nope")); !errors.Is(err, ErrAIControlled) {
		t.Fatalf("AI StoreSnapshot: %v", err)
	}
	if err := r.MarkCaughtUp(1, r.NextTurn(), 0x1234); err != nil {
		t.Fatal(err)
	}
	// Player 0 also submits on the same tick; ControlHuman must precede it.
	mustSubmit(t, r, 0, r.NextTurn(), cmd(protocol.KindStop, 1, 0, 0))
	ts := turns(step(r, clk))
	if len(ts) != 1 || len(ts[0].Commands) != 2 {
		t.Fatalf("turn = %+v", ts)
	}
	sysCmd := ts[0].Commands[0]
	if sysCmd.Kind != protocol.KindPlayerControl || sysCmd.Player != protocol.SystemPlayer {
		t.Fatalf("first cmd = %+v, want KindPlayerControl from SystemPlayer", sysCmd)
	}
	if !bytes.Equal(sysCmd.Body, []byte{1, protocol.ControlHuman}) {
		t.Fatalf("body = %v, want [1 %d]", sysCmd.Body, protocol.ControlHuman)
	}
	// Player 1 can submit again.
	mustSubmit(t, r, 1, r.NextTurn(), cmd(protocol.KindStop, 1, 0, 0))
}

func TestTurnAtAndSpectatorCatchUp(t *testing.T) {
	// Reject before match starts.
	unstarted := NewRoom("u", Config{Players: 2}, NewFakeClock(t0))
	if _, _, _, _, err := unstarted.SpectatorCatchUp(10); !errors.Is(err, ErrNotStarted) {
		t.Fatalf("unstarted SpectatorCatchUp = %v, want ErrNotStarted", err)
	}
	if _, ok := unstarted.TurnAt(0); ok {
		t.Fatal("unstarted TurnAt(0) should return false")
	}

	r, clk := newStartedRoom(t, 2, Config{HashInterval: 5, MaxHistoryTurns: 12})
	for i := 0; i < 10; i++ {
		if i == 2 || i == 6 || i == 8 {
			mustSubmit(t, r, 0, uint32(i), cmd(protocol.KindStop, 1, byte(i), 0))
		}
		r.Touch(0)
		r.Touch(1)
		step(r, clk)
	}

	// TurnAt returns cloned turns and false for out-of-range ticks.
	tr2, ok := r.TurnAt(2)
	if !ok || tr2.Tick != 2 || len(tr2.Commands) != 1 || tr2.Commands[0].Body[1] != 2 {
		t.Fatalf("TurnAt(2) = %+v ok=%v", tr2, ok)
	}
	tr2.Commands[0].Body[1] = 99
	tr2Again, ok := r.TurnAt(2)
	if !ok || tr2Again.Commands[0].Body[1] != 2 {
		t.Fatalf("TurnAt aliased history: %+v", tr2Again)
	}
	if _, ok := r.TurnAt(10); ok {
		t.Fatal("TurnAt(10) should return false before tick 10 is emitted")
	}

	// Without snapshot, delay=4 -> cutoff=6, returns ticks 0..5.
	w, snap, turnsBuf, cutoff, err := r.SpectatorCatchUp(4)
	if err != nil {
		t.Fatal(err)
	}
	if w.Type != "welcome" || w.PlayerID != SpectatorPlayerID || len(w.Descriptor.Slots) != 2 || w.StartTick != 0 {
		t.Fatalf("unexpected spectator welcome: %+v", w)
	}
	if snap != nil || cutoff != 6 || len(turnsBuf) != 6 || turnsBuf[0].Tick != 0 || turnsBuf[5].Tick != 5 {
		t.Fatalf("no-snap catchup: snap=%v cutoff=%d len=%d", snap, cutoff, len(turnsBuf))
	}

	// Store snapshot at tick 8 (> cutoff 6) -> must NOT be exposed to delayed spectators!
	if err := r.StoreSnapshot(0, 8, 0xAAAA, []byte("snap-8")); err != nil {
		t.Fatal(err)
	}
	w, snap, turnsBuf, cutoff, err = r.SpectatorCatchUp(4)
	if err != nil {
		t.Fatal(err)
	}
	if snap != nil || w.StartTick != 0 || cutoff != 6 || len(turnsBuf) != 6 {
		t.Fatalf("future snap leaked: w=%+v snap=%v cutoff=%d len=%d", w, snap, cutoff, len(turnsBuf))
	}

	// Store snapshot at tick 5 (by using a room where snapshot is at <= cutoff):
	r2, clk2 := newStartedRoom(t, 2, Config{HashInterval: 5, MaxHistoryTurns: 12})
	for i := 0; i < 10; i++ {
		r2.Touch(0)
		r2.Touch(1)
		step(r2, clk2)
	}
	if err := r2.StoreSnapshot(0, 5, 0xBBBB, []byte("snap-5")); err != nil {
		t.Fatal(err)
	}
	w2, snap2, turnsBuf2, cutoff2, err := r2.SpectatorCatchUp(3) // cutoff = 7
	if err != nil {
		t.Fatal(err)
	}
	if w2.StartTick != 5 || snap2 == nil || snap2.Tick != 5 || string(snap2.Data) != "snap-5" || cutoff2 != 7 {
		t.Fatalf("snap catchup: w=%+v snap=%+v cutoff=%d", w2, snap2, cutoff2)
	}
	if len(turnsBuf2) != 2 || turnsBuf2[0].Tick != 5 || turnsBuf2[1].Tick != 6 {
		t.Fatalf("snap buffered turns = %+v, want [5 6]", turnsBuf2)
	}

	// Large delay clamps cutoff to 0.
	w3, snap3, turnsBuf3, cutoff3, err := r2.SpectatorCatchUp(999)
	if err != nil {
		t.Fatal(err)
	}
	if w3.StartTick != 0 || snap3 != nil || cutoff3 != 0 || len(turnsBuf3) != 0 {
		t.Fatalf("clamped catchup: w=%+v snap=%v cutoff=%d len=%d", w3, snap3, cutoff3, len(turnsBuf3))
	}

	// Advancing past MaxHistoryTurns evicts tick 0 from TurnAt.
	for i := 0; i < 6; i++ {
		r.Touch(0)
		r.Touch(1)
		step(r, clk)
	}
	if _, ok := r.TurnAt(0); ok {
		t.Fatal("TurnAt(0) should return false after ring wrap")
	}
	if _, ok := r.TurnAt(4); !ok {
		t.Fatal("TurnAt(4) should still be retained after 16 ticks with cap 12")
	}
}

// A client with zero latency reports checkpoint T right after TURN(T-1), while
// the relay's next turn is exactly T (ADR-0029).
func TestHashAndSnapshotAtCheckpointBoundary(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{})
	for range 50 {
		step(r, clk)
	}
	if _, err := r.ReportHash(0, protocol.Hash{Tick: 100, StateHash: 1}); !errors.Is(err, ErrBadHashTick) {
		t.Fatalf("future checkpoint: %v", err)
	}
	if err := r.StoreSnapshot(0, 50, 1, []byte{1}); err != nil {
		t.Fatalf("snapshot at boundary: %v", err)
	}
	var evs []Event
	for i, p := range []PlayerID{0, 1} {
		got, err := r.ReportHash(p, protocol.Hash{Tick: 50, StateHash: uint32(i + 1)})
		if err != nil {
			t.Fatalf("player %d: %v", p, err)
		}
		evs = append(evs, got...)
	}
	if len(evs) == 0 || !r.Desynced() {
		t.Fatal("expected desync at first checkpoint")
	}
}
