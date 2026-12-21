package relay

// Match results and endings (ADR-0030).

import (
	"cmp"
	"slices"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/replay"
)

// ReportResult records one client's matchResult. The match ends when a strict
// majority of connected humans sent the same values, or "unresolved" after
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
	if m.Tick > r.nextTurn || s.locked || s.result != nil {
		return nil, ErrBadResult
	}
	s.result = &resultKey{tick: m.Tick, winner: m.WinnerTeam, reason: m.Reason, hash: m.Hash}
	if r.resultBy.IsZero() {
		r.resultBy = s.lastSeen.Add(r.cfg.ResultTimeout)
	}
	return r.evaluateResultLocked(), nil
}

func (r *Room) evaluateResultLocked() []Event {
	if r.phase != PhaseRunning || r.resultBy.IsZero() {
		return nil
	}
	connected := 0
	counts := map[resultKey]int{}
	for _, s := range r.slots {
		if !s.connected || s.locked {
			continue
		}
		connected++
		if s.result != nil {
			counts[*s.result]++
		}
	}
	for k, n := range counts {
		if 2*n > connected { // at most one key can pass this
			r.winReason, r.finalHash = k.reason, k.hash
			return r.endLocked(protocol.EndResult, k.winner, k.tick)
		}
	}
	return nil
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
