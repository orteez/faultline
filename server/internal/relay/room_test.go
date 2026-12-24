package relay

import (
	"bytes"
	"errors"
	"fmt"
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
		if w := mustJoin(t, r); int(w.PlayerID) != i {
			t.Fatalf("slot %d got %d", i, w.PlayerID)
		}
	}
	openGate(t, r)
	return r, clk
}

func mustJoin(t *testing.T, r *Room) protocol.Welcome {
	t.Helper()
	w, err := r.Join(hello(), AnySlot)
	if err != nil {
		t.Fatal(err)
	}
	return w
}

// openGate reports the same tick-0 hash for every human slot.
func openGate(t *testing.T, r *Room) {
	t.Helper()
	var last []Event
	for i, s := range r.slots {
		if s.bot {
			continue
		}
		evs, err := r.ReportHash(PlayerID(i), protocol.Hash{StateHash: 0x1000})
		if err != nil {
			t.Fatal(err)
		}
		last = evs
	}
	if len(last) != 1 {
		t.Fatalf("expected StartEvent, got %v", last)
	}
	if _, ok := last[0].(StartEvent); !ok {
		t.Fatalf("expected StartEvent, got %T", last[0])
	}
}

func cmd(kind uint8, body ...byte) protocol.Command {
	return protocol.Command{Kind: kind, Player: 0xEE, Body: body}
}

// stop is a valid stop command whose single unit id marks it in assertions.
func stop(unit byte) protocol.Command { return cmd(protocol.KindStop, 1, unit, 0) }

// A command the replay codec cannot write is refused before it reaches a TURN.
func TestMalformedCommandRejected(t *testing.T) {
	r, _ := newStartedRoom(t, 2, Config{})
	_, err := r.Submit(0, protocol.Submit{Commands: []protocol.Command{cmd(protocol.KindBuild, 1)}})
	if !errors.Is(err, ErrMalformedCommand) {
		t.Fatalf("got %v", err)
	}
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
	mustSubmit(t, r, 2, 3, stop(0xA))
	mustSubmit(t, r, 0, 3, stop(0xB))
	step(r, clk) // turn 0
	step(r, clk) // turn 1
	step(r, clk) // turn 2
	if got, _ := r.Submit(1, protocol.Submit{TargetTick: 0, Commands: []protocol.Command{stop(0xC)}}); got != 3 {
		t.Fatalf("late command scheduled into %d, want 3", got)
	}
	mustSubmit(t, r, 0, 3, stop(0xD))
	ts := turns(step(r, clk))
	if len(ts) != 1 || ts[0].Tick != 3 {
		t.Fatalf("got %+v", ts)
	}
	want := []struct{ player, unit uint8 }{{2, 0xA}, {0, 0xB}, {1, 0xC}, {0, 0xD}}
	if len(ts[0].Commands) != len(want) {
		t.Fatalf("commands %+v", ts[0].Commands)
	}
	for i, w := range want {
		c := ts[0].Commands[i]
		if c.Player != w.player || c.Body[1] != w.unit {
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
				mustSubmit(t, r, PlayerID(tick%2), tick+3, stop(byte(tick)))
			}
			if tick%7 == 0 {
				mustSubmit(t, r, 1, tick, stop(1)) // late on purpose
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
	body := []byte{1, 2, 0} // stop: one unit
	mustSubmit(t, r, 0, 0, protocol.Command{Kind: protocol.KindStop, Body: body})
	body[1] = 99
	ts := turns(step(r, clk))
	if ts[0].Commands[0].Body[1] != 2 {
		t.Fatal("relay aliased the caller's frame buffer")
	}
}

func TestVersionMismatchRejected(t *testing.T) {
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{Players: 3}, clk)
	bad := hello()
	bad.ProtocolVersion++
	if _, err := r.Join(bad, AnySlot); !errors.Is(err, protocol.RejectProtocolMismatch) {
		t.Fatalf("got %v", err)
	}
	if _, err := r.Join(hello(), AnySlot); err != nil {
		t.Fatal(err)
	}
	sim := hello()
	sim.SimVersion = 2
	if _, err := r.Join(sim, AnySlot); !errors.Is(err, protocol.RejectSimMismatch) {
		t.Fatalf("got %v", err)
	}
	content := hello()
	content.ContentVersion = 1
	if _, err := r.Join(content, AnySlot); !errors.Is(err, protocol.RejectContentMismatch) {
		t.Fatalf("got %v", err)
	}
	if _, err := r.Join(hello(), AnySlot); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Join(hello(), AnySlot); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Join(hello(), AnySlot); !errors.Is(err, protocol.RejectMatchFull) {
		t.Fatalf("got %v", err)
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
	two := []protocol.Command{cmd(7, 1, 1, 0), stop(1)}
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
	// 300 ms RTT on one player: ceil(300/50)+1 = 7.
	for i := 0; i < 50; i++ {
		r.ObserveRTT(1, 300*time.Millisecond)
	}
	var hint int
	for _, e := range step(r, clk) {
		if d, ok := e.(InputDelayEvent); ok {
			hint = d.Ticks
		}
	}
	if hint != 7 || hint != r.InputDelay() {
		t.Fatalf("expected a hint of 7, got %d (delay %d)", hint, r.InputDelay())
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

// sampleRTT feeds player 1 one probe, runs one tick and checks the input delay.
// The numbers in the tests below are literals on purpose: they pin ADR-0010 §3.
func sampleRTT(t *testing.T, r *Room, clk *FakeClock, rtt time.Duration, want int) {
	t.Helper()
	r.Touch(0)
	r.ObserveRTT(1, rtt)
	step(r, clk)
	if got := r.InputDelay(); got != want {
		t.Fatalf("turn %d: delay %d after a %s sample, want %d", r.NextTurn(), got, rtt, want)
	}
}

func TestInputDelayIgnoresSevenLossSpikes(t *testing.T) {
	const base, spike = 80 * time.Millisecond, 500 * time.Millisecond
	r, clk := newStartedRoom(t, 2, Config{})
	// Seven of every 20 probes stall, so every window of 20 holds at most seven.
	for i := range 60 {
		rtt := base
		if i%20%3 == 0 { // 0, 3, 6, 9, 12, 15, 18
			rtt = spike
		}
		sampleRTT(t, r, clk, rtt, 3)
	}
	// This one replaces a stalled sample, the next a normal one: an eighth spike.
	sampleRTT(t, r, clk, spike, 3)
	sampleRTT(t, r, clk, spike, 11)
}

func TestInputDelayFallsAfterThirteenGoodSamples(t *testing.T) {
	const good, slow = 80 * time.Millisecond, 300 * time.Millisecond
	r, clk := newStartedRoom(t, 2, Config{})
	idle := func(ticks, want int) {
		t.Helper()
		for range ticks {
			r.Touch(0)
			r.Touch(1)
			step(r, clk)
			if got := r.InputDelay(); got != want {
				t.Fatalf("turn %d: delay %d, want %d", r.NextTurn(), got, want)
			}
		}
	}
	for range 2 {
		sampleRTT(t, r, clk, slow, 3)
	}
	for range 18 {
		sampleRTT(t, r, clk, slow, 7)
	}
	idle(100, 7) // past the 5 s hold, so only the target keeps D up
	for range 12 {
		sampleRTT(t, r, clk, good, 7)
	}
	sampleRTT(t, r, clk, good, 6)
	// One tick of delay per 5 s (100 turns) down to the floor.
	idle(99, 6)
	idle(100, 5)
	idle(100, 4)
	idle(101, 3)
}

func TestInputDelayWarmUp(t *testing.T) {
	const good, slow = 80 * time.Millisecond, 300 * time.Millisecond

	t.Run("the third sample is the first to count", func(t *testing.T) {
		r, clk := newStartedRoom(t, 2, Config{})
		sampleRTT(t, r, clk, slow, 3)
		sampleRTT(t, r, clk, slow, 3)
		sampleRTT(t, r, clk, slow, 7)
	})

	// The lowest sample counts up to the eighth. A normal one only helps if it
	// is among the first three: later, three slow ones have already raised D.
	for _, at := range []int{0, 1, 2} {
		t.Run(fmt.Sprintf("normal sample %d", at+1), func(t *testing.T) {
			r, clk := newStartedRoom(t, 2, Config{})
			for i := range 8 {
				rtt := slow
				if i == at {
					rtt = good
				}
				sampleRTT(t, r, clk, rtt, 3)
			}
			sampleRTT(t, r, clk, slow, 7)
		})
	}
}

func TestInputDelayForSteadyRTT(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{})
	for range 2 {
		sampleRTT(t, r, clk, 200*time.Millisecond, 3)
	}
	for range 38 {
		sampleRTT(t, r, clk, 200*time.Millisecond, 5)
	}
}

func TestSubmitBeforeStart(t *testing.T) {
	r := NewRoom("m", Config{Players: 2}, NewFakeClock(t0))
	if _, err := r.Join(hello(), AnySlot); err != nil {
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
	r.slots[0].askedSnap = 50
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
	if end := endOf(evs); end == nil || end.Reason != protocol.EndDesync || r.Stats().Desyncs != 1 {
		t.Fatalf("expected desync at first checkpoint, got %v", evs)
	}
	if r.Stats().RejectedHashes != 1 {
		t.Fatalf("rejected hashes = %d", r.Stats().RejectedHashes)
	}
}
