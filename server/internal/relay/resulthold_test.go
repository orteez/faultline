package relay

// ADR-0034 §7–§8: how the relay knows a client is rebuilding, and the result
// deadline it holds open meanwhile.

import (
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

// holdMatch is an n-player match 600 ticks in, all of them level.
type holdMatch struct {
	t      *testing.T
	r      *Room
	clk    *FakeClock
	tokens []string
	claim  protocol.MatchResult
}

func newHoldMatch(t *testing.T, n int) *holdMatch {
	t.Helper()
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{Players: n}, clk)
	m := &holdMatch{t: t, r: r, clk: clk}
	for range n {
		m.tokens = append(m.tokens, mustJoin(t, r).ResumeToken)
	}
	openGate(t, r)
	for range 12 {
		run(r, clk, 50)
		for id := range PlayerID(n) {
			m.hash(id, r.NextTurn())
		}
	}
	// The outcome tick: just past a checkpoint.
	run(r, clk, 1)
	m.claim = claim(r.NextTurn(), 0, 7)
	return m
}

func (m *holdMatch) hash(id PlayerID, tick uint32) []Event {
	m.t.Helper()
	evs, err := m.r.ReportHash(id, protocol.Hash{Tick: tick, StateHash: tick})
	if err != nil {
		m.t.Fatal(err)
	}
	return evs
}

// reload is an F5: the socket drops and resumes before the AI steps in.
func (m *holdMatch) reload(id PlayerID) {
	m.t.Helper()
	m.r.Disconnect(id)
	c, err := m.r.Rejoin(resume(m.tokens[id]), 0)
	if err != nil {
		m.t.Fatal(err)
	}
	m.tokens[id] = c.Welcome.ResumeToken
}

func (m *holdMatch) result(id PlayerID) *EndEvent {
	m.t.Helper()
	evs, err := m.r.ReportResult(id, m.claim)
	if err != nil {
		m.t.Fatalf("player %d: %v", id, err)
	}
	return endOf(evs)
}

// play runs until the match ends or d passed, with the listed clients reporting
// checkpoints as live clients do (the sim goes on after its outcome).
func (m *holdMatch) play(d time.Duration, live ...PlayerID) *EndEvent {
	m.t.Helper()
	for range int(d / m.r.cfg.TickInterval) {
		if end := endOf(run(m.r, m.clk, 1)); end != nil {
			return end
		}
		if next := m.r.NextTurn(); next%50 == 0 {
			for _, id := range live {
				if end := endOf(m.hash(id, next)); end != nil {
					return end
				}
			}
		}
	}
	return nil
}

// endsAt requires the match to go unresolved at exactly after from the claim.
func (m *holdMatch) endsAt(after time.Duration, live ...PlayerID) {
	m.t.Helper()
	since := m.clk.Now().Sub(t0)
	tick := m.r.cfg.TickInterval
	if end := m.play(after-tick, live...); end != nil {
		m.t.Fatalf("ended after %s: %+v", m.clk.Now().Sub(t0)-since, end)
	}
	if end := m.play(tick, live...); end == nil || end.Reason != protocol.EndUnresolved {
		m.t.Fatalf("after %s: %+v", after, end)
	}
}

// The other player reloads as the match is decided. Their report, 25 s later and
// after checkpoints beyond the outcome were judged, still agrees it.
func TestResultAgreedAfterRebuild(t *testing.T) {
	m := newHoldMatch(t, 2)
	m.reload(1)
	if m.result(0) != nil {
		t.Fatal("decided alone")
	}
	if end := m.play(25*time.Second, 0); end != nil {
		t.Fatalf("ended while player 1 rebuilt: %+v", end)
	}
	if m.r.judged <= m.claim.Tick {
		t.Fatalf("judged %d: the case needs a later checkpoint than %d", m.r.judged, m.claim.Tick)
	}
	// Another claim for that past tick is still refused.
	if _, err := m.r.ReportResult(1, claim(m.claim.Tick, 1, 7)); err == nil {
		t.Fatal("stale claim accepted")
	}
	end := m.result(1)
	if end == nil || end.Reason != protocol.EndResult || end.WinnerTeam != 0 || end.Tick != m.claim.Tick {
		t.Fatalf("end = %+v", end)
	}
}

// The hold ends 30 s after the first claim, however many claims follow.
func TestResultHoldIsCapped(t *testing.T) {
	m := newHoldMatch(t, 4)
	m.reload(2)
	m.reload(3)
	m.result(0)
	if end := m.play(5*time.Second, 0, 1); end != nil {
		t.Fatal(end)
	}
	m.result(1)
	m.endsAt(25*time.Second, 0, 1)
}

// A client shows it is level with a recent checkpoint or caughtUp; after that
// the ordinary 10 s apply. Nothing older counts.
func TestResultHoldEndsWithTheRebuild(t *testing.T) {
	for name, tc := range map[string]struct {
		show  func(m *holdMatch)
		after time.Duration
	}{
		"nothing":        {func(*holdMatch) {}, 30 * time.Second},
		"tick 0 hash":    {func(m *holdMatch) { m.hash(1, 0) }, 30 * time.Second},
		"old checkpoint": {func(m *holdMatch) { m.hash(1, 450) }, 30 * time.Second},
		"old caughtUp":   {func(m *holdMatch) { _, _ = m.r.CaughtUp(1, 450, 450) }, 30 * time.Second},
		"checkpoint":     {func(m *holdMatch) { m.hash(1, 600) }, 10 * time.Second},
		"caughtUp":       {func(m *holdMatch) { _, _ = m.r.CaughtUp(1, 600, 600) }, 10 * time.Second},
	} {
		t.Run(name, func(t *testing.T) {
			m := newHoldMatch(t, 2)
			m.reload(1)
			m.result(0)
			tc.show(m)
			m.t = t
			m.endsAt(tc.after, 0)
		})
	}
}

// Without a rebuild the deadline is unchanged: the other test cases of
// TestMatchResultQuorum, and two connected clients of which one never reports.
func TestNoHoldWithoutRebuild(t *testing.T) {
	m := newHoldMatch(t, 2)
	m.result(0)
	m.endsAt(10*time.Second, 0, 1)
}

// A rebuilding client that drops follows the rules of any dropped client: the
// deadline waits for the takeover, and the claim then stands.
func TestRebuildingClientDisconnects(t *testing.T) {
	m := newHoldMatch(t, 2)
	m.reload(1)
	m.result(0)
	if end := m.play(5*time.Second, 0); end != nil {
		t.Fatal(end)
	}
	m.r.Disconnect(1)
	end := m.play(time.Minute, 0)
	if end == nil || end.Reason != protocol.EndResult || end.Tick != m.claim.Tick {
		t.Fatalf("end = %+v", end)
	}
	if got := m.clk.Now().Sub(t0); got > 30*time.Second+16*time.Second {
		t.Fatalf("decided at %s", got)
	}

	// Dropping after the disconnect hold has passed ends the rebuild hold at once.
	m = newHoldMatch(t, 2)
	m.reload(1)
	m.result(0)
	if end := m.play(25*time.Second, 0); end != nil {
		t.Fatal(end)
	}
	m.r.Disconnect(1)
	m.endsAt(m.r.cfg.TickInterval, 0)
}

// A rebuilding client that falls silent is taken over, which ends its hold. It
// is still connected, so it stays in the quorum.
func TestRebuildingClientTakenOver(t *testing.T) {
	m := newHoldMatch(t, 2)
	m.reload(1)
	m.result(0)
	var end *EndEvent
	var ticks int
	for end == nil && ticks < 1000 {
		m.r.Touch(0) // player 1 says nothing
		end = endOf(step(m.r, m.clk))
		ticks++
	}
	// Silence takes 10 s from the resume, the same instant the deadline passes.
	if end == nil || end.Reason != protocol.EndUnresolved || !m.r.slots[1].ai || ticks > 201 {
		t.Fatalf("after %d ticks: %+v", ticks, end)
	}
}

// A client that returns after the AI took over rebuilds too.
func TestResultHoldAfterTakeoverAndReturn(t *testing.T) {
	m := newHoldMatch(t, 2)
	m.r.Disconnect(1)
	if end := m.play(12*time.Second, 0); end != nil || !m.r.slots[1].ai {
		t.Fatalf("end %+v", end)
	}
	m.reload(1)
	m.claim = claim(m.r.NextTurn(), 0, 7)
	m.result(0)
	if end := m.play(20*time.Second, 0); end != nil {
		t.Fatalf("ended while player 1 rebuilt: %+v", end)
	}
	if end := m.result(1); end == nil || end.Reason != protocol.EndResult {
		t.Fatalf("end = %+v", end)
	}
}

// A resynced outlier rebuilds as well.
func TestResultHoldAfterResync(t *testing.T) {
	m := newHoldMatch(t, 4)
	run(m.r, m.clk, 50)
	var resynced bool
	for id := range PlayerID(4) {
		h := uint32(650)
		if id == 3 {
			h = 1
		}
		evs, err := m.r.ReportHash(id, protocol.Hash{Tick: 650, StateHash: h})
		if err != nil {
			t.Fatal(err)
		}
		resynced = resynced || resyncOf(evs) != nil
	}
	if !resynced {
		t.Fatal("no resync")
	}
	m.claim = claim(m.r.NextTurn(), 0, 7)
	m.result(0)
	m.result(1) // two of four: no majority until the outlier is back
	m.endsAt(30*time.Second, 0, 1, 2)
}

// Probes answered from behind a catch-up do not raise the input delay.
func TestRebuildingClientDoesNotRaiseInputDelay(t *testing.T) {
	m := newHoldMatch(t, 2)
	m.reload(1)
	observe := func() {
		for range rttWindow {
			m.r.ObserveRTT(1, 2*time.Second)
		}
		run(m.r, m.clk, 1)
	}
	observe()
	if d := m.r.InputDelay(); d != m.r.cfg.MinInputDelay {
		t.Fatalf("delay %d while rebuilding", d)
	}
	m.hash(1, 600)
	observe()
	if d := m.r.InputDelay(); d != m.r.cfg.MaxInputDelay {
		t.Fatalf("delay %d once level", d)
	}
}

// The log budget is 4 MiB a slot, less where the replay cap demands it.
func TestDefaultLogBudget(t *testing.T) {
	for players, want := range map[int]int{2: 4 << 20, 4: (15 << 20) / 4, 6: (15 << 20) / 6} {
		if got := NewRoom("m", Config{Players: players}, NewFakeClock(t0)).cfg.MaxLogBytes; got != want {
			t.Fatalf("%d players: %d, want %d", players, got, want)
		}
	}
}
