package relay

import (
	"errors"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

// coop: humans in slots 0 and 1, bots in 2 and 3.
func coopRoom(t *testing.T, cfg Config) (*Room, *FakeClock, []protocol.Welcome) {
	t.Helper()
	d := standInDescriptor("m", Config{Players: 4})
	for i := 2; i < 4; i++ {
		d.Slots[i].Controller, d.Slots[i].Bot = protocol.ControllerBot, "hard"
	}
	d.Versions = protocol.MatchVersions{Sim: 1, Protocol: protocol.ProtocolVersion, Content: 0x12345678}
	clk := NewFakeClock(t0)
	cfg.Descriptor = &d
	r := NewRoom("m", cfg, clk)
	ws := []protocol.Welcome{mustJoin(t, r), mustJoin(t, r)}
	openGate(t, r)
	return r, clk, ws
}

// hostEvents are the bot hosting changes: "+player" or "-player" per bot slot.
func hostEvents(evs []Event) (out [][3]int) {
	for _, e := range evs {
		switch v := e.(type) {
		case BotHostEvent:
			out = append(out, [3]int{1, int(v.Player), int(v.Slot)})
		case BotHostEndEvent:
			out = append(out, [3]int{-1, int(v.Player), int(v.Slot)})
		}
	}
	return out
}

func wantEvents(t *testing.T, got []Event, want ...[3]int) {
	t.Helper()
	h := hostEvents(got)
	if len(h) != len(want) {
		t.Fatalf("host events = %v, want %v", h, want)
	}
	for i := range want {
		if h[i] != want[i] {
			t.Fatalf("host events = %v, want %v", h, want)
		}
	}
}

func botStop(slot, unit byte) protocol.Command {
	c := stop(unit)
	c.Player = slot
	return c
}

func submit(r *Room, id PlayerID, cs ...protocol.Command) error {
	_, err := r.Submit(id, protocol.Submit{TargetTick: r.NextTurn(), Commands: cs})
	return err
}

func TestBotHostIsLowestHumanAndHandsOver(t *testing.T) {
	r, clk, ws := coopRoom(t, Config{})
	wantEvents(t, step(r, clk), [3]int{1, 0, 2}, [3]int{1, 0, 3})
	wantEvents(t, step(r, clk))

	if err := submit(r, 1, botStop(2, 1)); !errors.Is(err, ErrNotBotHost) {
		t.Fatalf("non-host: %v", err)
	}
	if err := submit(r, 0, botStop(2, 1), botStop(3, 2)); !errors.Is(err, ErrMixedActors) {
		t.Fatalf("mixed: %v", err)
	}
	if err := submit(r, 0, botStop(2, 7)); err != nil {
		t.Fatal(err)
	}
	ts := turns(step(r, clk))
	if len(ts) != 1 || len(ts[0].Commands) != 1 || ts[0].Commands[0].Player != 2 {
		t.Fatalf("turn = %+v", ts)
	}

	r.Disconnect(0)
	wantEvents(t, step(r, clk), [3]int{1, 1, 2}, [3]int{1, 1, 3})
	if err := submit(r, 1, botStop(3, 1)); err != nil {
		t.Fatal(err)
	}

	// The old host comes back and does not take the bots with it.
	if _, err := r.Rejoin(resume(ws[0].ResumeToken), 0); err != nil {
		t.Fatal(err)
	}
	wantEvents(t, step(r, clk))
	if err := submit(r, 0, botStop(2, 1)); !errors.Is(err, ErrNotBotHost) {
		t.Fatalf("returned host: %v", err)
	}
}

// A host resuming on a new connection, without a disconnect first, is told again.
func TestBotHostIsToldAgainOnResume(t *testing.T) {
	r, clk, ws := coopRoom(t, Config{})
	step(r, clk)
	if _, err := r.Rejoin(resume(ws[0].ResumeToken), 0); err != nil {
		t.Fatal(err)
	}
	wantEvents(t, step(r, clk), [3]int{1, 0, 2}, [3]int{1, 0, 3})
}

// A host the AI took over while still connected is told to stop.
func TestSilentBotHostIsReplaced(t *testing.T) {
	r, clk, _ := coopRoom(t, Config{SilenceTimeout: time.Second})
	step(r, clk)
	var evs []Event
	for range 30 {
		r.Touch(1)
		evs = append(evs, step(r, clk)...)
	}
	wantEvents(t, evs, [3]int{-1, 0, 2}, [3]int{1, 1, 2}, [3]int{-1, 0, 3}, [3]int{1, 1, 3})
}

func TestBotsWithoutHumansAbandonTheMatch(t *testing.T) {
	r, clk, _ := coopRoom(t, Config{AbandonTimeout: time.Second})
	step(r, clk)
	r.Disconnect(0)
	step(r, clk)
	r.Disconnect(1)
	evs := run(r, clk, 30)
	end := endOf(evs)
	if end == nil || end.Reason != protocol.EndAbandoned {
		t.Fatalf("end = %v", end)
	}
	wantEvents(t, evs)
}

// Bot slots have their own player-sized budget and are not voters.
func TestBotSlotLimitsAndQuorum(t *testing.T) {
	r, clk, _ := coopRoom(t, Config{CommandBurst: 4, CommandsPerSecond: 1})
	step(r, clk)
	four := []protocol.Command{botStop(2, 1), botStop(2, 2), botStop(2, 3), botStop(2, 4)}
	if err := submit(r, 0, four...); err != nil {
		t.Fatal(err)
	}
	if err := submit(r, 0, botStop(2, 5)); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("bot bucket: %v", err)
	}
	if err := submit(r, 0, botStop(3, 1)); err != nil {
		t.Fatalf("other bot: %v", err)
	}
	if err := submit(r, 0, stop(1)); err != nil {
		t.Fatalf("own: %v", err)
	}

	m := protocol.MatchResult{Type: "matchResult", Tick: 1, WinnerTeam: 0, Reason: "elimination", Hash: 42}
	if evs, err := r.ReportResult(0, m); err != nil || endOf(evs) != nil {
		t.Fatalf("one of two humans: %v %v", evs, err)
	}
	evs, err := r.ReportResult(1, m)
	if end := endOf(evs); err != nil || end == nil || end.Reason != protocol.EndResult {
		t.Fatalf("both humans: %v %v", evs, err)
	}
}
