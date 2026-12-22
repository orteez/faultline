package relay

// Regression tests for the ADR-0030 security review.

import (
	"bytes"
	"errors"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/replay"
)

func claim(tick uint32, team int8, hash uint32) protocol.MatchResult {
	return protocol.MatchResult{Type: "matchResult", Tick: tick, WinnerTeam: team, Reason: "elimination", Hash: hash}
}

// One bogus matchResult must not end a match the other humans keep playing.
func TestBogusResultIsDiscarded(t *testing.T) {
	r, clk := newStartedRoom(t, 6, Config{HashInterval: 10})
	run(r, clk, 8)
	if _, err := r.ReportResult(5, claim(8, 1, 0xBAD)); err != nil {
		t.Fatal(err)
	}
	run(r, clk, 2)
	report(t, r, 10, 1, 1, 1, 1, 1)
	if end := endOf(run(r, clk, 400)); end != nil {
		t.Fatalf("bogus claim ended the match: %+v", end)
	}
	// The real result still ends it.
	tick := r.NextTurn()
	var end *EndEvent
	for id := range PlayerID(4) {
		evs, err := r.ReportResult(id, claim(tick, 0, 7))
		if err != nil {
			t.Fatal(err)
		}
		if e := endOf(evs); e != nil {
			end = e
		}
	}
	if end == nil || end.Reason != protocol.EndResult || end.WinnerTeam != 0 {
		t.Fatalf("end = %+v", end)
	}
}

// A briefly disconnected opponent still counts until the AI takes over.
func TestLoneClientCannotWinDuringBriefDisconnect(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{HashInterval: 10})
	run(r, clk, 10)
	report(t, r, 10, 1, 1)
	run(r, clk, 5)
	r.Disconnect(1)
	for name, m := range map[string]protocol.MatchResult{
		"tick 0":                claim(0, 0, 0xBAD),
		"older than checkpoint": claim(9, 0, 1),
		"wrong checkpoint hash": claim(10, 0, 0xBAD),
	} {
		if evs, err := r.ReportResult(0, m); !errors.Is(err, ErrBadResult) || endOf(evs) != nil {
			t.Fatalf("%s: %v %v", name, err, evs)
		}
	}
	evs, err := r.ReportResult(0, claim(15, 0, 3))
	if err != nil || endOf(evs) != nil {
		t.Fatalf("lone claim ended the match at once: %v %v", err, evs)
	}
}

// An opponent who stays away is taken over, then the report stands.
func TestResultStandsAfterTakeover(t *testing.T) {
	for _, late := range []time.Duration{0, 5 * time.Second} {
		r, clk := newStartedRoom(t, 2, Config{})
		run(r, clk, 10)
		if _, err := r.ReportResult(0, claim(10, 0, 3)); err != nil {
			t.Fatal(err)
		}
		run(r, clk, int(late/r.cfg.TickInterval))
		r.Disconnect(1)
		end := endOf(run(r, clk, 300))
		if end == nil || end.Reason != protocol.EndResult || end.Tick != 10 {
			t.Fatalf("late=%v end = %+v", late, end)
		}
		if _, _, err := (replay.FLR2{}).Encode(r.Record()); err != nil {
			t.Fatal(err)
		}
	}
}

func TestUnrequestedSnapshotRejected(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{HashInterval: 10, SnapshotInterval: 20})
	var asked SnapshotRequestEvent
	for _, e := range run(r, clk, 20) {
		if v, ok := e.(SnapshotRequestEvent); ok {
			asked = v
		}
	}
	if asked.Tick != 20 {
		t.Fatalf("request = %+v", asked)
	}
	other := 1 - asked.Player
	for name, c := range map[string]struct {
		id   PlayerID
		tick uint32
	}{"other slot": {other, 20}, "other tick": {asked.Player, 10}} {
		if err := r.StoreSnapshot(c.id, c.tick, 1, []byte{1}); !errors.Is(err, ErrSnapshotInvalid) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if err := r.StoreSnapshot(asked.Player, 20, 1, []byte{1}); err != nil {
		t.Fatal(err)
	}
	if err := r.StoreSnapshot(asked.Player, 20, 1, []byte{2}); !errors.Is(err, ErrSnapshotInvalid) {
		t.Fatalf("second upload: %v", err)
	}
}

// An AI-held slot alone must not decide a checkpoint while the only other
// player is briefly disconnected.
func TestAICaughtUpCannotJudgeAlone(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{HashInterval: 10, SilenceTimeout: 500 * time.Millisecond})
	run(r, clk, 5)
	for range 15 { // player 1 falls silent and is taken over
		r.Touch(0)
		step(r, clk)
	}
	if !r.slots[1].ai {
		t.Fatal("no takeover")
	}
	r.Disconnect(0)
	if err := r.CaughtUp(1, 20, 0xBAD); err != nil {
		t.Fatal(err)
	}
	if cp := r.checkpoints[20]; cp != nil && cp.judged {
		t.Fatalf("judged from the AI slot: %+v", cp)
	}
	evs, err := r.ReportHash(0, protocol.Hash{Tick: 20, StateHash: 5})
	if err != nil || endOf(evs) != nil {
		t.Fatalf("%v %v", err, evs)
	}
	if cp := r.checkpoints[20]; !cp.judged || cp.hash != 5 || !r.slots[1].ai {
		t.Fatalf("checkpoint = %+v", cp)
	}
}

func TestReportsAreNeverOverwritten(t *testing.T) {
	r, clk := newStartedRoom(t, 3, Config{HashInterval: 10})
	run(r, clk, 10)
	report(t, r, 10, 1)
	if _, err := r.ReportHash(0, protocol.Hash{Tick: 10, StateHash: 9}); err != nil {
		t.Fatal(err)
	}
	if got := r.checkpoints[10].reports[0]; got != 1 {
		t.Fatalf("report = %d", got)
	}
}

// Every slot filling its whole log budget must still give a writable replay.
func TestFullLogBudgetsFitTheReplayCap(t *testing.T) {
	r, clk := newStartedRoom(t, 6, Config{CommandsPerSecond: 1e9, CommandBurst: 1 << 30})
	// The largest stop command: a count byte and 255 unit ids.
	big := protocol.Command{Kind: protocol.KindStop, Body: append([]byte{255}, bytes.Repeat([]byte{1}, 510)...)}
	batch := make([]protocol.Command, r.cfg.MaxCommandsPerTurn)
	for i := range batch {
		batch[i] = big
	}
	full := 0
	for full < 6 {
		full = 0
		for id := range PlayerID(6) {
			_, err := r.Submit(id, protocol.Submit{TargetTick: r.NextTurn(), Commands: batch})
			if errors.Is(err, ErrLogFull) {
				full++
			} else if err != nil {
				t.Fatal(err)
			}
		}
		run(r, clk, 1)
	}
	r.End(protocol.EndRelayShutdown)
	if _, _, err := (replay.FLR2{}).Encode(r.Record()); err != nil {
		t.Fatal(err)
	}
}
