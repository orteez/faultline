package relay

import (
	"errors"
	"fmt"
	"math"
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
	run(r, clk, 10)
	evs := report(t, r, 20, 2, 2, 2, 9)
	rs := resyncOf(evs)
	if rs == nil || rs.Player != 3 || rs.CatchUp.CurrentTurn != 20 || endOf(evs) != nil {
		t.Fatalf("resync = %+v (%v)", rs, evs)
	}
	if got := control(run(r, clk, 1)); len(got) != 1 || got[0] != [2]byte{3, protocol.ControlAI} {
		t.Fatalf("control = %v", got)
	}
	if s := r.slots[3]; !s.mustRebuild {
		t.Fatal("a lost vote must set mustRebuild")
	}
	// A matching checkpoint from before the divergence does not hand back.
	if _, err := r.CaughtUp(3, 10, 1); !errors.Is(err, ErrNotCaughtUp) {
		t.Fatalf("stale caughtUp: %v", err)
	}
	if _, err := r.CaughtUp(3, 20, 9); !errors.Is(err, ErrNotCaughtUp) {
		t.Fatalf("wrong hash: %v", err)
	}
	if _, err := r.CaughtUp(3, 20, 2); err != nil {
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
	if _, err := r.CaughtUp(3, 30, 3); !errors.Is(err, ErrNotCaughtUp) {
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
		if _, err := r.Rejoin(h, 0); !errors.Is(err, protocol.RejectBadResumeToken) {
			t.Fatalf("token %q: %v", bad, err)
		}
	}
	second, err := r.Rejoin(resume(first), 0)
	if err != nil || second.Welcome.PlayerID != 1 {
		t.Fatalf("%+v %v", second.Welcome, err)
	}
	// The welcome was lost: the previous token still works.
	third, err := r.Rejoin(resume(first), 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.Rejoin(resume(second.Welcome.ResumeToken), 0); !errors.Is(err, protocol.RejectBadResumeToken) {
		t.Fatalf("superseded token: %v", err)
	}
	r.Confirm(1)
	if _, err := r.Rejoin(resume(first), 0); !errors.Is(err, protocol.RejectBadResumeToken) {
		t.Fatalf("old token after confirm: %v", err)
	}
	run(r, clk, 12000) // ten minutes later
	if _, err := r.Rejoin(resume(third.Welcome.ResumeToken), 0); err != nil {
		t.Fatal(err)
	}
	bad := resume(third.Welcome.ResumeToken)
	bad.SimVersion = 99
	if _, err := r.Rejoin(bad, 0); !errors.Is(err, protocol.RejectSimMismatch) {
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
		c, err := r.Rejoin(resume(token), 0)
		if err != nil || c.Welcome.StartTick != 0 || c.CurrentTurn != 30 {
			t.Fatalf("rejoin %+v %v", c, err)
		}
		if viaHash {
			_, err = r.ReportHash(1, protocol.Hash{Tick: 30, StateHash: 3})
		} else {
			_, err = r.CaughtUp(1, 30, 3)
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
	if _, err := r.Rejoin(resume(token), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.CaughtUp(1, 20, 5); err != nil {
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

// silence steps until the AI takes slot id, while the others play and report
// every checkpoint of the default interval.
func silence(t *testing.T, r *Room, clk *FakeClock, id PlayerID, others ...PlayerID) {
	t.Helper()
	for !r.slots[id].ai {
		for _, o := range others {
			r.Touch(o)
			if r.nextTurn%r.cfg.HashInterval == 0 {
				if _, err := r.ReportHash(o, protocol.Hash{Tick: r.nextTurn, StateHash: r.nextTurn}); err != nil {
					t.Fatal(err)
				}
			}
		}
		if evs := step(r, clk); endOf(evs) != nil {
			t.Fatalf("match ended: %v", evs)
		}
	}
}

// A takeover removes a voter, so the checkpoints that waited only for that slot
// are judged at once. A player back just after it does not wait for the next one.
func TestTakeoverJudgesTheCheckpointsItUnblocks(t *testing.T) {
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{Players: 3}, clk)
	mustJoin(t, r)
	mustJoin(t, r)
	token := mustJoin(t, r).ResumeToken
	openGate(t, r)
	run(r, clk, 13) // the takeover falls well inside an interval
	r.Disconnect(2)
	silence(t, r, clk, 2, 0, 1)
	last := (r.nextTurn - 1) / r.cfg.HashInterval * r.cfg.HashInterval
	if cp := r.checkpoints[last]; cp == nil || !cp.judged || cp.hash != last {
		t.Fatalf("checkpoint %d after the takeover = %+v", last, cp)
	}
	if _, err := r.Rejoin(resume(token), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.CaughtUp(2, last, last); err != nil {
		t.Fatal(err)
	}
	if r.slots[2].ai {
		t.Fatal("control must come back without another checkpoint")
	}
}

// A takeover does not judge what another human still has to report.
func TestTakeoverWaitsForTheOtherVoters(t *testing.T) {
	r, clk := newStartedRoom(t, 3, Config{})
	run(r, clk, 13)
	r.Disconnect(2)
	for !r.slots[2].ai {
		r.Touch(0)
		r.Touch(1) // alive, but behind: it reports no checkpoint
		if r.nextTurn == 200 {
			if _, err := r.ReportHash(0, protocol.Hash{Tick: 200, StateHash: 9}); err != nil {
				t.Fatal(err)
			}
		}
		step(r, clk)
	}
	if cp := r.checkpoints[200]; cp == nil || cp.judged {
		t.Fatalf("checkpoint = %+v", cp)
	}
	if evs := report(t, r, 200, 9, 9); endOf(evs) != nil || !r.checkpoints[200].judged {
		t.Fatalf("checkpoint = %+v (%v)", r.checkpoints[200], evs)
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
	if _, err := r.Join(hello(), 0); err != nil {
		t.Fatalf("second claim before the client has spoken: %v", err)
	}
	r.Confirm(0)
	if _, err := r.Join(hello(), 0); !errors.Is(err, protocol.RejectSlotClaimed) {
		t.Fatalf("claim once confirmed: %v", err)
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
	}
	c, err := r.SpectatorCatchUp(4, 0)
	if err != nil || c.CurrentTurn != 6 || c.Welcome.StartTick != 0 || c.Welcome.PlayerID != SpectatorPlayerID || c.Welcome.ResumeToken != "" {
		t.Fatalf("%+v %v", c, err)
	}
	if len(r.TurnsFrom(make([]protocol.Turn, 0, 8), 0, 6)[2].Commands) != 1 {
		t.Fatal("turn 2 is empty")
	}
	c, _ = r.SpectatorCatchUp(999, 0)
	if c.CurrentTurn != 0 {
		t.Fatalf("%+v", c)
	}
}

func TestPlayerLogBudget(t *testing.T) {
	r, _ := newStartedRoom(t, 2, Config{MaxLogBytes: 10})
	mustSubmit(t, r, 0, 1, cmd(protocol.KindStop, 1, 1, 0))
	if _, err := r.Submit(0, protocol.Submit{TargetTick: 1, Commands: []protocol.Command{cmd(7, 1, 1, 0)}}); !errors.Is(err, ErrLogFull) {
		t.Fatal(err)
	}
}

// resyncs counts the resync events in evs.
func resyncs(evs []Event) (n int) {
	for _, e := range evs {
		if _, ok := e.(ResyncEvent); ok {
			n++
		}
	}
	return n
}

// claimant is a 1v1 in which the AI holds player 1, who has resumed.
type claimant struct {
	r     *Room
	clk   *FakeClock
	token string
}

func newClaimant(t *testing.T) *claimant {
	t.Helper()
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{HashInterval: 10, SilenceTimeout: 500 * time.Millisecond}, clk)
	mustJoin(t, r)
	c := &claimant{r: r, clk: clk, token: mustJoin(t, r).ResumeToken}
	openGate(t, r)
	c.rejoin(t)
	return c
}

// rejoin drops player 1 until the AI has taken over, then resumes.
func (c *claimant) rejoin(t *testing.T) {
	t.Helper()
	c.r.Disconnect(1)
	run(c.r, c.clk, 20)
	cu, err := c.r.Rejoin(resume(c.token), 0)
	if err != nil {
		t.Fatal(err)
	}
	c.token = cu.Welcome.ResumeToken
	if !c.r.slots[1].ai {
		t.Fatal("no takeover")
	}
}

// next runs to the following checkpoint and returns its tick.
func (c *claimant) next() uint32 {
	run(c.r, c.clk, int(10-c.r.NextTurn()%10))
	return c.r.NextTurn()
}

// claim sends player 1's hash for tick, as a HASH or as caughtUp, with player 0's
// report before or after it, and returns everything that happened.
func (c *claimant) claim(t *testing.T, tick, hash, truth uint32, viaHash, judgedFirst bool) (evs []Event) {
	t.Helper()
	if judgedFirst {
		evs = append(evs, report(t, c.r, tick, truth)...)
	}
	var got []Event
	var err error
	if viaHash {
		got, err = c.r.ReportHash(1, protocol.Hash{Tick: tick, StateHash: hash})
	} else {
		got, err = c.r.CaughtUp(1, tick, hash)
		if refused := judgedFirst && hash != truth; refused != errors.Is(err, ErrNotCaughtUp) {
			t.Fatalf("caughtUp: %v", err)
		}
		err = nil
	}
	if err != nil {
		t.Fatal(err)
	}
	evs = append(evs, got...)
	if !judgedFirst {
		if resyncs(got) != 0 {
			t.Fatal("resynced before the checkpoint was judged")
		}
		evs = append(evs, report(t, c.r, tick, truth)...)
	}
	return evs
}

// ADR-0036 §2, every row but the resume.
func TestMustRebuild(t *testing.T) {
	for _, viaHash := range []bool{false, true} {
		for _, judgedFirst := range []bool{false, true} {
			t.Run(fmt.Sprintf("viaHash=%v,judgedFirst=%v", viaHash, judgedFirst), func(t *testing.T) {
				c := newClaimant(t)
				s := c.r.slots[1]
				tick := c.next()
				evs := c.claim(t, tick, 9, 3, viaHash, judgedFirst)
				rs := resyncOf(evs)
				if resyncs(evs) != 1 || rs.Player != 1 || rs.CatchUp.CurrentTurn != tick {
					t.Fatalf("events = %+v", evs)
				}
				if !s.mustRebuild || !s.rebuilding || s.diverged || s.locked || s.claim != nil || s.minCatchUp != tick {
					t.Fatalf("slot = %+v", s)
				}
				if c.r.Stats().Desyncs != 0 || len(c.r.desyncs) != 0 || len(evs) != 1 {
					t.Fatalf("a claim is not a vote: %+v", evs)
				}
				// Mark set: refused silently.
				if evs = c.claim(t, c.next(), 9, 3, viaHash, judgedFirst); len(evs) != 0 {
					t.Fatalf("second wrong claim: %+v", evs)
				}
				if !s.ai || !s.mustRebuild {
					t.Fatalf("slot = %+v", s)
				}
				// Only the hand-back clears the mark, and allows one more resync.
				c.claim(t, c.next(), 3, 3, viaHash, judgedFirst)
				if s.ai || s.mustRebuild {
					t.Fatalf("not handed back: %+v", s)
				}
				run(c.r, c.clk, 1)
				c.rejoin(t)
				if evs = c.claim(t, c.next(), 9, 3, viaHash, judgedFirst); resyncs(evs) != 1 {
					t.Fatalf("after a hand-back: %+v", evs)
				}
			})
		}
	}
}

// A claimant that dropped before the judgement is not resynced, but keeps the
// mark for its next resume.
func TestWrongClaimOfADroppedClientKeepsTheMark(t *testing.T) {
	c := newClaimant(t)
	tick := c.next()
	if _, err := c.r.CaughtUp(1, tick, 9); err != nil {
		t.Fatal(err)
	}
	c.r.Disconnect(1)
	if evs := report(t, c.r, tick, 3); len(evs) != 0 {
		t.Fatalf("events = %+v", evs)
	}
	if s := c.r.slots[1]; !s.mustRebuild || s.rebuilding {
		t.Fatalf("slot = %+v", s)
	}
}

// ADR-0036 §2: the only voter may lie. However often the honest player returns,
// they lose control and get one rebuild, and nothing else.
func TestLyingRivalCannotLockOrWin(t *testing.T) {
	c := newClaimant(t)
	s := c.r.slots[1]
	var all []Event
	for i := range 4 {
		if i > 0 {
			c.rejoin(t)
		}
		for range 3 {
			tick := c.next()
			all = append(all, c.claim(t, tick, tick, tick+1, true, true)...)
		}
	}
	if n := resyncs(all); n != 1 || len(all) != 1 {
		t.Fatalf("%d resyncs in %+v", n, all)
	}
	if s.diverged || s.locked || !s.ai {
		t.Fatalf("slot = %+v", s)
	}
	// The rival claims the win. The honest player still counts.
	run(c.r, c.clk, 1)
	if _, err := c.r.ReportResult(0, claim(c.r.NextTurn(), 0, 7)); err != nil {
		t.Fatal(err)
	}
	end := endOf(run(c.r, c.clk, 1000))
	if end == nil || end.Reason != protocol.EndUnresolved || end.WinnerTeam != -1 {
		t.Fatalf("end = %+v", end)
	}
}

// ADR-0036 §1: the relay starts at from unless the slot is marked, and for a
// spectator only up to the delayed position.
func TestResumeFrom(t *testing.T) {
	c := newClaimant(t)
	at := func(from uint32) CatchUp {
		t.Helper()
		c.r.Disconnect(1)
		cu, err := c.r.Rejoin(resume(c.token), from)
		if err != nil {
			t.Fatal(err)
		}
		c.token = cu.Welcome.ResumeToken
		return cu
	}
	n := c.r.NextTurn()
	for from, want := range map[uint32]uint32{0: 0, 1: 1, n - 1: n - 1, n: n, n + 1: 0, math.MaxUint32: 0} {
		if cu := at(from); cu.From != want || cu.CurrentTurn != n {
			t.Fatalf("from %d of %d: %+v", from, n, cu)
		}
	}
	// A resync lost with the socket still forces a rebuild: only a hand-back
	// clears the mark.
	tick := c.next()
	if evs := c.claim(t, tick, 9, 3, false, true); resyncs(evs) != 1 {
		t.Fatalf("events = %+v", evs)
	}
	for range 2 {
		if cu := at(tick); cu.From != 0 {
			t.Fatalf("marked slot: %+v", cu)
		}
	}
	tick = c.next()
	c.claim(t, tick, 3, 3, false, true)
	if cu := at(tick); cu.From != tick {
		t.Fatalf("after the hand-back: %+v", cu)
	}
	for from, want := range map[uint32]uint32{3: 3, tick - 8: tick - 8, tick - 7: 0} {
		if cu, err := c.r.SpectatorCatchUp(8, from); err != nil || cu.From != want {
			t.Fatalf("spectator from %d at %d: %+v %v", from, tick-8, cu, err)
		}
	}
}

// ADR-0036 §2: with every human AI-held the first to return is believed. The
// relay counts it when that client kept its sim.
func TestKeptUnvotedCounter(t *testing.T) {
	for _, from := range []uint32{0, 5} {
		clk := NewFakeClock(t0)
		r := NewRoom("m", Config{HashInterval: 10, SilenceTimeout: 500 * time.Millisecond}, clk)
		mustJoin(t, r)
		token := mustJoin(t, r).ResumeToken
		openGate(t, r)
		run(r, clk, 10)
		r.Disconnect(0)
		r.Disconnect(1)
		run(r, clk, 20)
		if _, err := r.Rejoin(resume(token), from); err != nil {
			t.Fatal(err)
		}
		evs, err := r.CaughtUp(1, 30, 3)
		if err != nil || r.slots[1].ai {
			t.Fatalf("not believed: %v %v", err, evs)
		}
		want := uint64(0)
		if from > 0 {
			want = 1
		}
		if got := r.Stats().KeptUnvoted; got != want || len(evs) != int(want) {
			t.Fatalf("from %d: counted %d, events %+v", from, got, evs)
		}
	}
}
