package relay

// Checkpoints, hand-back and the desync response (ADR-0029, ADR-0034).

import (
	"slices"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/replay"
)

type replayDesync = replay.Desync

// ReportHash records HASH{tick: T}, the state after exactly T ticks. Before
// the start only T = 0 is accepted and opens the tick-0 gate. A checkpoint is
// judged once every human-controlled slot has reported, or after HashWindow.
func (r *Room) ReportHash(id PlayerID, h protocol.Hash) ([]Event, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, err := r.get(id)
	if err != nil {
		return nil, err
	}
	s.lastSeen = r.clock.Now()
	if r.phase == PhaseEnded {
		return nil, nil
	}
	if h.Tick%r.cfg.HashInterval != 0 || h.Tick > r.nextTurn || r.phase == PhaseForming && h.Tick != 0 {
		r.stats.RejectedHashes++
		return nil, ErrBadHashTick
	}
	r.levelLocked(s, h.Tick)
	if r.phase == PhaseForming {
		return r.reportSetupLocked(s, h.StateHash), nil
	}
	s.lastHash = max(s.lastHash, h.Tick)
	// This report may show that a pending result claim is false.
	if over := r.evaluateResultLocked(); over != nil {
		return over, nil
	}
	if s.ai {
		// Not a vote; a matching recent checkpoint hands the slot back.
		evs, _ := r.claimLocked(id, s, h.Tick, h.StateHash)
		return evs, nil
	}
	cp := r.checkpointLocked(h.Tick)
	if _, ok := cp.reports[id]; ok {
		return nil, nil // the first report stands
	}
	cp.reports[id] = h.StateHash
	if cp.judged {
		return r.lateReportLocked(id, h.Tick, cp), nil
	}
	if !r.fullyReportedLocked(cp) {
		return nil, nil
	}
	return r.judgeLocked(h.Tick), nil
}

// fullyReportedLocked: somebody has reported cp, and no human-controlled slot
// still has to.
func (r *Room) fullyReportedLocked(cp *checkpoint) bool {
	for i, q := range r.slots {
		if !q.claimed || q.ai {
			continue
		}
		if _, ok := cp.reports[PlayerID(i)]; !ok {
			return false
		}
	}
	return len(cp.reports) > 0
}

func (r *Room) reportSetupLocked(s *slot, hash uint32) []Event {
	s.hash0 = &hash
	ready := true
	var ids []PlayerID
	for i, q := range r.slots {
		if q.bot {
			continue
		}
		if q.hash0 == nil {
			ready = false
			continue
		}
		if *q.hash0 != hash {
			return r.endLocked(ReasonSetupMismatch, -1, 0)
		}
		ids = append(ids, PlayerID(i))
	}
	if !ready {
		return nil
	}
	now := r.clock.Now()
	r.phase, r.startedAt = PhaseRunning, now
	cp := r.checkpointLocked(0)
	cp.judged, cp.hash = true, hash
	for _, id := range ids {
		cp.reports[id] = hash
		r.slots[id].lastSeen = now // silence timer starts with the match
	}
	return []Event{StartEvent{StartTick: r.nextTurn, Players: ids}}
}

func (r *Room) checkpointLocked(tick uint32) *checkpoint {
	cp := r.checkpoints[tick]
	if cp == nil {
		cp = &checkpoint{reports: map[PlayerID]uint32{}}
		r.checkpoints[tick] = cp
	}
	return cp
}

func playerHashes(reports map[PlayerID]uint32) []protocol.PlayerHash {
	hs := make([]protocol.PlayerHash, 0, len(reports))
	for id, h := range reports {
		hs = append(hs, protocol.PlayerHash{PlayerID: uint8(id), Hash: h})
	}
	slices.SortFunc(hs, func(a, b protocol.PlayerHash) int { return int(a.PlayerID) - int(b.PlayerID) })
	return hs
}

// majority returns the hash more than half of the reports agree on.
func majority(hs []protocol.PlayerHash) (uint32, bool) {
	for _, a := range hs {
		n := 0
		for _, b := range hs {
			if a.Hash == b.Hash {
				n++
			}
		}
		if 2*n > len(hs) {
			return a.Hash, true
		}
	}
	return 0, false
}

func (r *Room) judgeLocked(tick uint32) []Event {
	cp := r.checkpoints[tick]
	if cp == nil || cp.judged || len(cp.reports) == 0 {
		delete(r.checkpoints, tick)
		return nil
	}
	connected := 0
	for _, s := range r.slots {
		if s.connected && !s.ai {
			connected++
		}
	}
	if len(cp.reports) < connected {
		r.stats.ShortCheckpoints++
	}
	hs := playerHashes(cp.reports)
	want, ok := majority(hs)
	if !ok {
		return r.noContestLocked(tick, hs)
	}
	cp.judged, cp.hash = true, want
	r.judged = max(r.judged, tick)
	var evs []Event
	var outliers []int
	for _, h := range hs {
		if h.Hash != want {
			outliers = append(outliers, int(h.PlayerID))
		}
	}
	if len(outliers) > 0 {
		r.stats.Desyncs++
		r.desyncs = append(r.desyncs, replayDesync{Tick: tick, Slots: outliers})
		evs = append(evs, DesyncEvent{Tick: tick, Hashes: hs})
		for _, id := range outliers {
			evs = append(evs, r.divergeLocked(PlayerID(id), tick)...)
		}
	}
	return append(evs, r.settleLocked(tick, want)...)
}

// lateReportLocked handles a report on an already judged checkpoint.
func (r *Room) lateReportLocked(id PlayerID, tick uint32, cp *checkpoint) []Event {
	if cp.reports[id] == cp.hash {
		return nil
	}
	hs := playerHashes(cp.reports)
	if want, ok := majority(hs); !ok || want != cp.hash {
		return r.noContestLocked(tick, hs)
	}
	r.stats.Desyncs++
	r.desyncs = append(r.desyncs, replayDesync{Tick: tick, Slots: []int{int(id)}})
	return append([]Event{DesyncEvent{Tick: tick, Hashes: hs}}, r.divergeLocked(id, tick)...)
}

func (r *Room) noContestLocked(tick uint32, hs []protocol.PlayerHash) []Event {
	r.stats.Desyncs++
	ids := make([]int, len(hs))
	for i, h := range hs {
		ids[i] = int(h.PlayerID)
	}
	r.desyncs = append(r.desyncs, replayDesync{Tick: tick, Slots: ids})
	return append([]Event{DesyncEvent{Tick: tick, Hashes: hs}}, r.endLocked(protocol.EndDesync, -1, r.nextTurn)...)
}

// divergeLocked gives an outlier's slot to the AI and has its client rebuild the
// match from tick 0. A second divergence is permanent.
func (r *Room) divergeLocked(id PlayerID, tick uint32) []Event {
	s := r.slots[id]
	s.locked = s.diverged
	s.diverged, s.mustRebuild = true, true
	var evs []Event
	if !s.ai {
		evs = append(evs, r.takeoverLocked(id, "desync"))
	}
	return append(evs, r.resyncLocked(id, s, tick)...)
}

// resyncLocked has the client rebuild from tick 0. Only a checkpoint from tick on
// can hand control back.
func (r *Room) resyncLocked(id PlayerID, s *slot, tick uint32) []Event {
	s.minCatchUp, s.claim = tick, nil
	if !s.connected {
		return nil
	}
	s.rebuilding, s.servedFrom = true, 0
	return []Event{ResyncEvent{Player: id, CatchUp: CatchUp{CurrentTurn: r.nextTurn}}}
}

// wrongClaimLocked answers an AI-held slot's claim that differs from the judged
// hash with one resync per hand-back (ADR-0036 §2). A claim is not a vote, so
// diverged and locked stay as they are: the only voter left may be lying.
func (r *Room) wrongClaimLocked(id PlayerID, s *slot, tick uint32) []Event {
	if s.mustRebuild {
		return nil
	}
	s.mustRebuild = true
	return r.resyncLocked(id, s, tick)
}

// settleLocked applies a judged hash to waiting claims.
func (r *Room) settleLocked(tick, hash uint32) (evs []Event) {
	for i, s := range r.slots {
		c := s.claim
		if c == nil || c.Tick != tick {
			continue
		}
		s.claim = nil
		switch {
		case !s.ai || s.locked:
		case c.StateHash == hash:
			r.handBackLocked(PlayerID(i), s)
		default:
			evs = append(evs, r.wrongClaimLocked(PlayerID(i), s, tick)...)
		}
	}
	return evs
}

func (r *Room) takeoverLocked(id PlayerID, reason string) Event {
	r.slots[id].ai, r.slots[id].rebuilding = true, false
	r.system = append(r.system, protocol.Command{
		Kind: protocol.KindPlayerControl, Player: protocol.SystemPlayer, Body: []byte{uint8(id), protocol.ControlAI},
	})
	return TakeoverEvent{Player: id, Tick: r.nextTurn, Reason: reason}
}

// levelLocked ends a slot's rebuild once it shows a checkpoint, or a result, no
// older than a caught-up client's. The client is only taken at its word, which
// can end its own hold early and nothing else; ResultHoldMax bounds a client
// that never says so.
func (r *Room) levelLocked(s *slot, tick uint32) {
	if tick <= r.nextTurn && r.nextTurn-tick <= r.cfg.CatchUpWindow {
		s.rebuilding = false
	}
}

func (r *Room) handBackLocked(id PlayerID, s *slot) {
	s.ai, s.mustRebuild = false, false
	s.lastSeen = r.clock.Now()
	r.system = append(r.system, protocol.Command{
		Kind: protocol.KindPlayerControl, Player: protocol.SystemPlayer, Body: []byte{uint8(id), protocol.ControlHuman},
	})
}

// claimLocked hands an AI-held slot back if (tick, hash) matches the judged
// value of a recent checkpoint, now or once it is judged. The events are for the
// claimant if it is wrong, and for other claimants that this claim settles.
func (r *Room) claimLocked(id PlayerID, s *slot, tick, hash uint32) ([]Event, error) {
	if s.locked || !s.connected || r.phase != PhaseRunning || tick%r.cfg.HashInterval != 0 ||
		tick > r.nextTurn || tick < s.minCatchUp || r.nextTurn-tick > r.cfg.CatchUpWindow {
		return nil, ErrNotCaughtUp
	}
	if cp := r.checkpoints[tick]; cp != nil && cp.judged {
		if cp.hash != hash {
			return r.wrongClaimLocked(id, s, tick), ErrNotCaughtUp
		}
		r.handBackLocked(id, s)
		return nil, nil
	}
	s.claim = &protocol.Hash{Tick: tick, StateHash: hash}
	// A briefly disconnected human is still a voter.
	voters := slices.ContainsFunc(r.slots, func(q *slot) bool { return q.claimed && !q.ai })
	if cp := r.checkpointLocked(tick); !voters && len(cp.reports) == 0 {
		// Nobody left to judge against: the returning client is the authority.
		cp.judged, cp.hash = true, hash
		cp.reports[id] = hash
		r.judged = max(r.judged, tick)
		var evs []Event
		if s.servedFrom > 0 {
			r.stats.KeptUnvoted++
			evs = append(evs, KeptUnvotedEvent{Player: id, Tick: tick})
		}
		return append(evs, r.settleLocked(tick, hash)...), nil
	}
	return nil, nil
}

// CaughtUp is a returning client's claim that it is level with the match.
// Control returns only if the hash matches the judged checkpoint. A slot the
// AI does not hold is left alone.
func (r *Room) CaughtUp(id PlayerID, tick, hash uint32) ([]Event, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, err := r.get(id)
	if err != nil {
		return nil, err
	}
	s.lastSeen = r.clock.Now()
	r.levelLocked(s, tick)
	if !s.ai {
		return nil, nil
	}
	return r.claimLocked(id, s, tick, hash)
}
