package relay

import (
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

func endOf(evs []Event) *EndEvent {
	for _, e := range evs {
		if v, ok := e.(EndEvent); ok {
			return &v
		}
	}
	return nil
}

func resyncOf(evs []Event) *ResyncEvent {
	for _, e := range evs {
		if v, ok := e.(ResyncEvent); ok {
			return &v
		}
	}
	return nil
}

// run steps n ticks with every socket alive.
func run(r *Room, clk *FakeClock, n int) (evs []Event) {
	for range n {
		for i, s := range r.slots {
			if s.connected {
				r.Touch(PlayerID(i))
			}
		}
		evs = append(evs, step(r, clk)...)
	}
	return evs
}

func report(t *testing.T, r *Room, tick uint32, hashes ...uint32) (evs []Event) {
	t.Helper()
	for i, h := range hashes {
		got, err := r.ReportHash(PlayerID(i), protocol.Hash{Tick: tick, StateHash: h})
		if err != nil {
			t.Fatal(err)
		}
		evs = append(evs, got...)
	}
	return evs
}

func store(t *testing.T, r *Room, id PlayerID, tick, hash uint32) {
	t.Helper()
	r.slots[id].askedSnap = tick // as if the relay had asked
	if err := r.StoreSnapshot(id, tick, hash, []byte{byte(tick), byte(tick >> 8)}); err != nil {
		t.Fatal(err)
	}
}

// control returns the playerControl bodies in the emitted turns.
func control(evs []Event) (out [][2]byte) {
	for _, tr := range turns(evs) {
		for _, c := range tr.Commands {
			if c.Kind == protocol.KindPlayerControl {
				out = append(out, [2]byte(c.Body))
			}
		}
	}
	return out
}

func resume(token string) protocol.Hello {
	h := hello()
	h.Resume, h.ResumeToken = true, token
	return h
}

func TestCheckpointBounds(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{HashInterval: 10})
	run(r, clk, 19)
	for _, c := range []struct {
		tick uint32
		ok   bool
	}{{10, true}, {11, false}, {20, false}} {
		_, err := r.ReportHash(0, protocol.Hash{Tick: c.tick})
		if (err == nil) != c.ok {
			t.Fatalf("nextTurn=19 tick %d: %v", c.tick, err)
		}
	}
	run(r, clk, 1) // nextTurn == T
	if _, err := r.ReportHash(0, protocol.Hash{Tick: 20}); err != nil {
		t.Fatal(err)
	}
	run(r, clk, 1) // nextTurn == T+1
	if _, err := r.ReportHash(1, protocol.Hash{Tick: 20}); err != nil {
		t.Fatal(err)
	}
}

func TestMajorityResyncsOutlierThenLocksIt(t *testing.T) {
	r, clk := newStartedRoom(t, 4, Config{HashInterval: 10})
	run(r, clk, 10)
	report(t, r, 10, 1, 1, 1, 1)
	store(t, r, 0, 10, 1)
	run(r, clk, 10)
	evs := report(t, r, 20, 2, 2, 2, 9)
	rs := resyncOf(evs)
	if rs == nil || rs.Player != 3 || rs.CatchUp.Snapshot == nil || rs.CatchUp.Snapshot.Tick != 10 ||
		rs.CatchUp.CurrentTurn != 20 || rs.CatchUp.CurrentTurn-rs.CatchUp.From != 10 || endOf(evs) != nil {
		t.Fatalf("resync = %+v (%v)", rs, evs)
	}
	if got := control(run(r, clk, 1)); len(got) != 1 || got[0] != [2]byte{3, protocol.ControlAI} {
		t.Fatalf("control = %v", got)
	}
	// A matching checkpoint from before the divergence does not hand back.
	if err := r.CaughtUp(3, 10, 1); !errors.Is(err, ErrNotCaughtUp) {
		t.Fatalf("stale caughtUp: %v", err)
	}
	if err := r.CaughtUp(3, 20, 9); !errors.Is(err, ErrNotCaughtUp) {
		t.Fatalf("wrong hash: %v", err)
	}
	if err := r.CaughtUp(3, 20, 2); err != nil {
		t.Fatal(err)
	}
	if got := control(run(r, clk, 9)); len(got) != 1 || got[0] != [2]byte{3, protocol.ControlHuman} {
		t.Fatalf("control = %v", got)
	}
	evs = report(t, r, 30, 3, 3, 3, 8)
	if resyncOf(evs) == nil {
		t.Fatal("second divergence should still resync")
	}
	run(r, clk, 1)
	if err := r.CaughtUp(3, 30, 3); !errors.Is(err, ErrNotCaughtUp) {
		t.Fatalf("locked slot handed back: %v", err)
	}
	r.End(protocol.EndRelayShutdown)
	if rec := r.Record(); !slices.Equal(rec.LockedSlots, []uint8{3}) || len(rec.Desyncs) != 2 {
		t.Fatalf("record = %+v", rec)
	}
}

func TestNoMajorityEndsMatch(t *testing.T) {
	r, clk := newStartedRoom(t, 4, Config{HashInterval: 10})
	run(r, clk, 10)
	end := endOf(report(t, r, 10, 1, 1, 2, 2))
	if end == nil || end.Reason != protocol.EndDesync || r.Phase() != PhaseEnded {
		t.Fatalf("end = %+v", end)
	}
}

func TestShortCheckpointAndLateReport(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{HashInterval: 10, HashWindow: 20})
	run(r, clk, 10)
	report(t, r, 10, 1) // player 1 is slow
	if evs := run(r, clk, 25); endOf(evs) != nil {
		t.Fatal("a single report cannot be a desync")
	}
	if r.Stats().ShortCheckpoints != 1 {
		t.Fatalf("short = %d", r.Stats().ShortCheckpoints)
	}
	evs, err := r.ReportHash(1, protocol.Hash{Tick: 10, StateHash: 2})
	if err != nil {
		t.Fatal(err)
	}
	if end := endOf(evs); end == nil || end.Reason != protocol.EndDesync {
		t.Fatalf("late mismatch: %v", evs)
	}
}

func TestSnapshotTrustAndRing(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{HashInterval: 10})
	run(r, clk, 10)
	for _, tick := range []uint32{0, 9, 20} {
		if err := r.StoreSnapshot(0, tick, 1, []byte{1}); !errors.Is(err, ErrSnapshotInvalid) {
			t.Fatalf("tick %d: %v", tick, err)
		}
	}
	r.slots[0].askedSnap = 10
	if err := r.StoreSnapshot(0, 10, 1, make([]byte, maxSnapshotBytes+1)); !errors.Is(err, ErrSnapshotInvalid) {
		t.Fatalf("oversized: %v", err)
	}
	store(t, r, 0, 10, 7) // pending, and wrong
	if len(r.snapshots) != 0 {
		t.Fatal("pending snapshot served")
	}
	report(t, r, 10, 1, 1)
	if len(r.snapshots) != 0 {
		t.Fatal("mismatching snapshot kept")
	}
	r.slots[0].askedSnap = 10
	if err := r.StoreSnapshot(0, 10, 7, []byte{1}); !errors.Is(err, ErrSnapshotConflict) {
		t.Fatalf("judged conflict: %v", err)
	}
	for tick := uint32(20); tick <= 60; tick += 10 {
		run(r, clk, 10)
		store(t, r, 0, tick, tick) // pending until judged
		report(t, r, tick, tick, tick)
	}
	if len(r.snapshots) != 4 || r.snapshots[0].Tick != 30 || r.snapshots[3].Tick != 60 {
		t.Fatalf("ring = %d", len(r.snapshots))
	}
}

func TestSnapshotRejectedFallsBack(t *testing.T) {
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{HashInterval: 10}, clk)
	mustJoin(t, r)
	w := mustJoin(t, r)
	openGate(t, r)
	for tick := uint32(10); tick <= 20; tick += 10 {
		run(r, clk, 10)
		report(t, r, tick, tick, tick)
		store(t, r, 0, tick, tick)
	}
	c, err := r.Rejoin(resume(w.ResumeToken))
	if err != nil || c.Snapshot == nil || c.Snapshot.Tick != 20 || c.Welcome.StartTick != 20 {
		t.Fatalf("rejoin: %+v %v", c, err)
	}
	if _, err := r.RejectSnapshot(0, 20, 20); !errors.Is(err, ErrSnapshotInvalid) {
		t.Fatal("only the receiver may reject")
	}
	evs, err := r.RejectSnapshot(1, 20, 20)
	if rs := resyncOf(evs); err != nil || rs == nil || rs.CatchUp.Snapshot.Tick != 10 {
		t.Fatalf("retry: %v %v", evs, err)
	}
	evs, err = r.RejectSnapshot(1, 10, 10)
	if rs := resyncOf(evs); err != nil || rs == nil || rs.CatchUp.Snapshot != nil || rs.CatchUp.CurrentTurn-rs.CatchUp.From != 20 {
		t.Fatalf("last retry: %v %v", evs, err)
	}
}

func TestResumeTokens(t *testing.T) {
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{}, clk)
	mustJoin(t, r)
	first := mustJoin(t, r).ResumeToken
	openGate(t, r)
	if len(first) != 32 {
		t.Fatalf("token %q", first)
	}
	for _, bad := range []string{"", "00112233445566778899aabbccddeeff"} {
		h := resume(bad)
		h.PlayerID = 0 // ignored
		if _, err := r.Rejoin(h); !errors.Is(err, protocol.RejectBadResumeToken) {
			t.Fatalf("token %q: %v", bad, err)
		}
	}
	second, err := r.Rejoin(resume(first))
	if err != nil || second.Welcome.PlayerID != 1 {
		t.Fatalf("%+v %v", second.Welcome, err)
	}
	// The welcome was lost: the previous token still works.
	third, err := r.Rejoin(resume(first))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.Rejoin(resume(second.Welcome.ResumeToken)); !errors.Is(err, protocol.RejectBadResumeToken) {
		t.Fatalf("superseded token: %v", err)
	}
	r.Confirm(1)
	if _, err := r.Rejoin(resume(first)); !errors.Is(err, protocol.RejectBadResumeToken) {
		t.Fatalf("old token after confirm: %v", err)
	}
	run(r, clk, 12000) // ten minutes later
	if _, err := r.Rejoin(resume(third.Welcome.ResumeToken)); err != nil {
		t.Fatal(err)
	}
	bad := resume(third.Welcome.ResumeToken)
	bad.SimVersion = 99
	if _, err := r.Rejoin(bad); !errors.Is(err, protocol.RejectSimMismatch) {
		t.Fatal(err)
	}
}

// ADR-0029: a client resumed with data:null can get its AI-held slot back with
// caughtUp, or with the HASH reports it sends anyway.
func TestHandBackWithoutSnapshot(t *testing.T) {
	for _, viaHash := range []bool{false, true} {
		clk := NewFakeClock(t0)
		r := NewRoom("m", Config{HashInterval: 10, SilenceTimeout: 500 * time.Millisecond}, clk)
		mustJoin(t, r)
		token := mustJoin(t, r).ResumeToken
		openGate(t, r)
		r.Disconnect(1)
		run(r, clk, 30)
		report(t, r, 30, 3)
		c, err := r.Rejoin(resume(token))
		if err != nil || c.Snapshot != nil || c.From != 0 || c.CurrentTurn != 30 {
			t.Fatalf("rejoin %+v %v", c, err)
		}
		if err := r.StoreSnapshot(1, 30, 3, []byte{1}); !errors.Is(err, ErrAIControlled) {
			t.Fatalf("AI snapshot: %v", err)
		}
		if viaHash {
			_, err = r.ReportHash(1, protocol.Hash{Tick: 30, StateHash: 3})
		} else {
			err = r.CaughtUp(1, 30, 3)
		}
		if err != nil {
			t.Fatal(err)
		}
		if got := control(run(r, clk, 1)); len(got) != 1 || got[0] != [2]byte{1, protocol.ControlHuman} {
			t.Fatalf("viaHash=%v control = %v", viaHash, got)
		}
		mustSubmit(t, r, 1, r.NextTurn(), cmd(protocol.KindStop, 1, 0, 0))
	}
}

func TestHandBackWaitsForJudgement(t *testing.T) {
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{HashInterval: 10, SilenceTimeout: 500 * time.Millisecond}, clk)
	mustJoin(t, r)
	token := mustJoin(t, r).ResumeToken
	openGate(t, r)
	r.Disconnect(1)
	run(r, clk, 20)
	if _, err := r.Rejoin(resume(token)); err != nil {
		t.Fatal(err)
	}
	if err := r.CaughtUp(1, 20, 5); err != nil {
		t.Fatal(err)
	}
	if got := control(run(r, clk, 1)); len(got) != 0 {
		t.Fatalf("handed back before judgement: %v", got)
	}
	report(t, r, 20, 5)
	if got := control(run(r, clk, 1)); len(got) != 1 {
		t.Fatalf("control = %v", got)
	}
}

func TestSetupGate(t *testing.T) {
	r := NewRoom("m", Config{}, NewFakeClock(t0))
	mustJoin(t, r)
	mustJoin(t, r)
	if r.Tick() != nil || r.Started() {
		t.Fatal("turns before the tick-0 gate")
	}
	report(t, r, 0, 1)
	evs, err := r.ReportHash(1, protocol.Hash{StateHash: 2})
	if err != nil {
		t.Fatal(err)
	}
	if end := endOf(evs); end == nil || !end.SetupMismatch || r.Started() {
		t.Fatalf("end = %+v", end)
	}
	if _, err := r.Join(hello(), AnySlot); !errors.Is(err, protocol.RejectMatchEnded) {
		t.Fatal(err)
	}
}

func TestBotSlotsAndClaimOnce(t *testing.T) {
	d := standInDescriptor("m", DefaultConfig())
	d.Slots[1].Controller, d.Slots[1].Bot = protocol.ControllerBot, "hard"
	d.Versions = protocol.MatchVersions{Sim: 1, Protocol: protocol.ProtocolVersion, Content: 0x12345678}
	r := NewRoom("m", Config{Descriptor: &d, Verified: true}, NewFakeClock(t0))
	if _, err := r.Join(hello(), 1); !errors.Is(err, protocol.RejectBadToken) {
		t.Fatalf("bot slot: %v", err)
	}
	bad := hello()
	bad.SimVersion = 2
	if _, err := r.Join(bad, 0); !errors.Is(err, protocol.RejectSimMismatch) {
		t.Fatalf("descriptor versions: %v", err)
	}
	if _, err := r.Join(hello(), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Join(hello(), 0); !errors.Is(err, protocol.RejectSlotClaimed) {
		t.Fatalf("second claim: %v", err)
	}
	openGate(t, r)
}

func TestMatchResultQuorum(t *testing.T) {
	res := func(team int8) protocol.MatchResult {
		return protocol.MatchResult{Type: "matchResult", Tick: 8, WinnerTeam: team, Reason: "elimination", Hash: 42}
	}
	result := func(t *testing.T, r *Room, id PlayerID, team int8) []Event {
		t.Helper()
		evs, err := r.ReportResult(id, res(team))
		if err != nil {
			t.Fatal(err)
		}
		return evs
	}

	r, clk := newStartedRoom(t, 4, Config{})
	run(r, clk, 10)
	if endOf(result(t, r, 0, 0)) != nil || endOf(result(t, r, 1, 0)) != nil {
		t.Fatal("two of four is no strict majority")
	}
	if _, err := r.ReportResult(1, res(1)); !errors.Is(err, ErrBadResult) {
		t.Fatalf("second report: %v", err)
	}
	end := endOf(result(t, r, 2, 0))
	if end == nil || end.Reason != protocol.EndResult || end.WinnerTeam != 0 || end.Tick != 8 {
		t.Fatalf("end = %+v", end)
	}
	if rec := r.Record(); rec.FinalHash != 42 || rec.WinReason != "elimination" || rec.EndTick != 8 {
		t.Fatalf("record = %+v", rec)
	}

	r, clk = newStartedRoom(t, 2, Config{})
	run(r, clk, 10)
	result(t, r, 0, 0)
	result(t, r, 1, 1)
	if end := endOf(run(r, clk, 199)); end != nil {
		t.Fatalf("ended early: %+v", end)
	}
	if end := endOf(run(r, clk, 1)); end == nil || end.Reason != protocol.EndUnresolved || end.WinnerTeam != -1 {
		t.Fatalf("end = %+v", end)
	}

	// The other human leaving makes the reporter the majority once the AI takes over.
	r, clk = newStartedRoom(t, 2, Config{})
	run(r, clk, 10)
	result(t, r, 0, 1)
	if end := endOf(r.Disconnect(1)); end != nil {
		t.Fatalf("ended on a brief disconnect: %+v", end)
	}
	if end := endOf(run(r, clk, 201)); end == nil || end.Reason != protocol.EndResult {
		t.Fatalf("end = %+v", end)
	}
}

func TestLifecycleDeadlines(t *testing.T) {
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{}, clk)
	mustJoin(t, r)
	clk.Advance(59 * time.Second)
	if r.Tick() != nil {
		t.Fatal("forming room ended early")
	}
	clk.Advance(time.Second)
	if end := endOf(r.Tick()); end == nil || end.Reason != protocol.EndAbandoned {
		t.Fatalf("forming timeout: %+v", end)
	}

	r, clk = newStartedRoom(t, 2, Config{})
	r.Disconnect(0)
	r.Disconnect(1)
	clk.Advance(29 * time.Second)
	if endOf(r.Tick()) != nil {
		t.Fatal("abandoned early")
	}
	clk.Advance(time.Second)
	if end := endOf(r.Tick()); end == nil || end.Reason != protocol.EndAbandoned {
		t.Fatalf("abandon: %+v", end)
	}

	r, clk = newStartedRoom(t, 2, Config{MaxTicks: 100, HashInterval: 10})
	mustSubmit(t, r, 0, 0, cmd(protocol.KindStop, 1, 0, 0))
	run(r, clk, 50)
	report(t, r, 50, 5, 5)
	evs := run(r, clk, 60)
	if end := endOf(evs); end == nil || end.Reason != protocol.EndTimeLimit || end.Tick != 100 || len(turns(evs)) != 50 {
		t.Fatalf("time cap: %+v", end)
	}
	rec := r.Record()
	if len(rec.Turns) != 1 || rec.Turns[0].Tick != 0 || len(rec.Hashes) != 2 || rec.FinalHash != 5 {
		t.Fatalf("record = %+v", rec)
	}
}

func TestSpectatorCatchUp(t *testing.T) {
	if _, err := NewRoom("u", Config{}, NewFakeClock(t0)).SpectatorCatchUp(10, 0); !errors.Is(err, ErrNotStarted) {
		t.Fatal(err)
	}
	r, clk := newStartedRoom(t, 2, Config{HashInterval: 5})
	mustSubmit(t, r, 0, 2, cmd(protocol.KindStop, 1, 2, 0))
	for tick := uint32(5); tick <= 10; tick += 5 {
		run(r, clk, 5)
		report(t, r, tick, tick, tick)
		store(t, r, 0, tick, tick)
	}
	c, err := r.SpectatorCatchUp(4, 0) // cutoff 6: the snapshot at 10 is too new
	if err != nil || c.Snapshot.Tick != 5 || c.CurrentTurn != 6 || c.From != 5 || c.Welcome.PlayerID != SpectatorPlayerID || c.Welcome.ResumeToken != "" {
		t.Fatalf("%+v %v", c, err)
	}
	c, _ = r.SpectatorCatchUp(4, 5) // that one failed verification
	if c.Snapshot != nil || c.CurrentTurn != 6 || len(r.TurnsFrom(make([]protocol.Turn, 0, 8), 0, 6)[2].Commands) != 1 {
		t.Fatalf("%+v", c)
	}
	c, _ = r.SpectatorCatchUp(999, 0)
	if c.Snapshot != nil || c.CurrentTurn != 0 || c.From != 0 {
		t.Fatalf("%+v", c)
	}
}

func TestSnapshotRequestNamesFutureCheckpoint(t *testing.T) {
	r, clk := newStartedRoom(t, 3, Config{HashInterval: 5, SnapshotInterval: 10})
	var reqs []SnapshotRequestEvent
	collect := func(n int) {
		for range n {
			for _, e := range run(r, clk, 1) {
				if sr, ok := e.(SnapshotRequestEvent); ok {
					if sr.Tick <= r.NextTurn()-1 {
						t.Fatalf("request for a past tick: %+v", sr)
					}
					reqs = append(reqs, sr)
				}
			}
		}
	}
	collect(30)
	r.Disconnect(0)
	collect(10)
	want := []SnapshotRequestEvent{{0, 10}, {1, 20}, {2, 30}, {1, 40}}
	if !slices.Equal(reqs, want) {
		t.Fatalf("reqs = %+v", reqs)
	}
}

func TestPlayerLogBudget(t *testing.T) {
	r, _ := newStartedRoom(t, 2, Config{MaxLogBytes: 10})
	mustSubmit(t, r, 0, 1, cmd(protocol.KindStop, 1, 1, 0))
	if _, err := r.Submit(0, protocol.Submit{TargetTick: 1, Commands: []protocol.Command{cmd(7, 1, 1, 0)}}); !errors.Is(err, ErrLogFull) {
		t.Fatal(err)
	}
}
