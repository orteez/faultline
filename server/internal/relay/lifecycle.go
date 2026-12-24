package relay

// Match results and endings (ADR-0030).

import (
	"cmp"
	"slices"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/replay"
)

// ReportResult records one client's matchResult. The match ends when a strict
// majority of the quorum sent the same values, or "unresolved" after
// ResultTimeout.
func (r *Room) ReportResult(id PlayerID, m protocol.MatchResult) ([]Event, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, err := r.get(id)
	if err != nil {
		return nil, err
	}
	s.lastSeen = r.clock.Now()
	if r.phase != PhaseRunning {
		return nil, ErrNotStarted
	}
	k := resultKey{tick: m.Tick, winner: m.WinnerTeam, reason: m.Reason, hash: m.Hash}
	// No match is decided at tick 0, or before a tick already judged, unless the
	// claim agrees with one that still stands: a rebuilding client may report
	// after the others' later checkpoints were judged.
	if k.tick == 0 || k.tick < r.judged && !r.standingLocked(k) || k.tick > r.nextTurn || s.locked || s.result != nil || r.contradictedLocked(k) {
		return nil, ErrBadResult
	}
	if own, ok := r.reportAtLocked(k.tick, id); ok && own != k.hash {
		return nil, ErrBadResult
	}
	s.result, s.resultAt = &k, s.lastSeen
	s.rebuilding = false // it has simulated to the outcome
	return r.evaluateResultLocked(), nil
}

func (r *Room) standingLocked(k resultKey) bool {
	return slices.ContainsFunc(r.slots, func(s *slot) bool { return s.result != nil && *s.result == k })
}

func (r *Room) reportAtLocked(tick uint32, id PlayerID) (uint32, bool) {
	cp := r.checkpoints[tick]
	if cp == nil {
		return 0, false
	}
	h, ok := cp.reports[id]
	return h, ok
}

// contradictedLocked: the claimed tick is a judged checkpoint with another hash.
func (r *Room) contradictedLocked(k resultKey) bool {
	cp := r.checkpoints[k.tick]
	return cp != nil && cp.judged && cp.hash != k.hash
}

// playedPastLocked: most connected humans simulated beyond the claimed tick
// without claiming the same. An honest client sends its result on the outcome
// tick, before any later hash, so the claim is false.
func (r *Room) playedPastLocked(k resultKey) bool {
	connected, past := 0, 0
	for _, s := range r.slots {
		if !s.connected || s.locked {
			continue
		}
		connected++
		if s.lastHash > k.tick && (s.result == nil || *s.result != k) {
			past++
		}
	}
	return 2*past > connected
}

// discardFalseClaimsLocked drops disproved claims and restarts the result
// deadline from the oldest claim left.
func (r *Room) discardFalseClaimsLocked() {
	var first time.Time
	for _, s := range r.slots {
		if s.result == nil {
			continue
		}
		if k := *s.result; r.contradictedLocked(k) || r.playedPastLocked(k) {
			for _, q := range r.slots {
				if q.result != nil && *q.result == k {
					q.result = nil
				}
			}
		}
	}
	for _, s := range r.slots {
		if s.result != nil && (first.IsZero() || s.resultAt.Before(first)) {
			first = s.resultAt
		}
	}
	r.resultBy = time.Time{}
	if !first.IsZero() {
		r.resultBy = first.Add(r.cfg.ResultTimeout)
	}
}

// evaluateResultLocked counts the claims. The quorum is every connected human
// and every disconnected one the AI has not yet taken over, so a brief drop
// cannot hand the decision to whoever is left.
func (r *Room) evaluateResultLocked() []Event {
	if r.phase != PhaseRunning {
		return nil
	}
	r.discardFalseClaimsLocked()
	quorum := 0
	counts := map[resultKey]int{}
	for _, s := range r.slots {
		if !s.claimed || s.locked || !s.connected && s.ai {
			continue
		}
		quorum++
		if s.result != nil {
			counts[*s.result]++
		}
	}
	for k, n := range counts {
		if 2*n > quorum { // at most one key can pass this
			r.winReason, r.finalHash = k.reason, k.hash
			return r.endLocked(protocol.EndResult, k.winner, k.tick)
		}
	}
	return nil
}

// resultExpiredLocked reports whether the result deadline passed. Two things
// hold it open, and the later one counts:
//   - a disconnected human who still awaits takeover, which is bounded by
//     SilenceTimeout;
//   - a connected human who is still rebuilding and so has not had the chance to
//     report, until ResultHoldMax after the first claim.
//
// A rebuilding client that disconnects or is taken over stops rebuilding.
func (r *Room) resultExpiredLocked(now time.Time) bool {
	if r.resultBy.IsZero() || now.Before(r.resultBy) {
		return false
	}
	dropped := slices.ContainsFunc(r.slots, func(s *slot) bool {
		return s.claimed && !s.connected && !s.ai && !s.locked
	})
	if dropped && now.Before(r.resultBy.Add(r.cfg.SilenceTimeout+time.Second)) {
		return false
	}
	rebuilding := slices.ContainsFunc(r.slots, func(s *slot) bool {
		return s.rebuilding && s.connected && !s.locked && s.result == nil
	})
	first := r.resultBy.Add(-r.cfg.ResultTimeout)
	return !rebuilding || !now.Before(first.Add(r.cfg.ResultHoldMax))
}

func (r *Room) endLocked(reason string, winner int8, tick uint32) []Event {
	if r.phase == PhaseEnded {
		return nil
	}
	r.phase = PhaseEnded
	r.endedAt = r.clock.Now()
	r.end = EndEvent{Reason: reason, WinnerTeam: winner, Tick: tick, SetupMismatch: reason == ReasonSetupMismatch}
	return []Event{r.end}
}

// End closes the room from outside, e.g. reason protocol.EndRelayShutdown.
func (r *Room) End(reason string) []Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.endLocked(reason, -1, r.nextTurn)
}

// Record describes an ended match for the replay writer and result upload.
func (r *Room) Record() replay.Record {
	r.mu.Lock()
	defer r.mu.Unlock()
	rec := replay.Record{
		MatchID:      r.id,
		Descriptor:   r.desc,
		Verified:     r.cfg.Verified,
		Started:      !r.startedAt.IsZero(),
		StartedAt:    r.startedAt,
		EndedAt:      r.endedAt,
		Reason:       r.end.Reason,
		WinnerTeam:   r.end.WinnerTeam,
		WinReason:    r.winReason,
		EndTick:      r.end.Tick,
		FinalHash:    r.finalHash,
		Desyncs:      slices.Clone(r.desyncs),
		HashInterval: r.cfg.HashInterval,
	}
	for _, t := range r.log {
		if t.Tick >= r.end.Tick {
			break
		}
		rec.Turns = append(rec.Turns, t)
	}
	for tick, cp := range r.checkpoints {
		if cp.judged && tick <= r.end.Tick {
			rec.Hashes = append(rec.Hashes, replay.Checkpoint{Tick: tick, Hash: cp.hash})
		}
	}
	slices.SortFunc(rec.Hashes, func(a, b replay.Checkpoint) int { return cmp.Compare(a.Tick, b.Tick) })
	if rec.Reason != protocol.EndResult && len(rec.Hashes) > 0 {
		rec.FinalHash = rec.Hashes[len(rec.Hashes)-1].Hash
	}
	for i, s := range r.slots {
		if s.locked {
			rec.LockedSlots = append(rec.LockedSlots, uint8(i))
		}
	}
	return rec
}
