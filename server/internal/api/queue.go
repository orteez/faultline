package api

// Quick play: a FIFO per (mode, versions). The entry that completes a group
// freezes the descriptor; the oldest waiter chooses the map.

import (
	"net/http"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

type queuePartition struct {
	mode     string
	sim      int
	protocol int
	content  uint32
}

type queueEntry struct {
	setup
	queueID     string
	accountID   string
	displayName string
	leader      string
	// matching is set while the match record is written.
	matching bool
	// Set once matched.
	matchID    string
	descriptor *protocol.MatchDescriptor
	slot       int
	opponent   string
	slotNames  []string // display names by slot
	expiresAt  time.Time
}

func (e *queueEntry) partition() queuePartition {
	return queuePartition{mode: e.mode, sim: e.versions.Sim, protocol: e.versions.Protocol, content: e.versions.Content}
}

type queueRequest struct {
	Mode        string   `json:"mode"`
	MapID       string   `json:"mapId"`
	Leader      string   `json:"leader"`
	DisplayName string   `json:"displayName"`
	Versions    Versions `json:"versions"`
}

type matchedView struct {
	Status       string   `json:"status"`            // "matched"
	QueueID      string   `json:"queueId,omitempty"` // polls only
	MatchID      string   `json:"matchId"`
	Slot         int      `json:"slot"`
	OpponentName string   `json:"opponentName"`
	SlotNames    []string `json:"slotNames"`
	MapID        string   `json:"mapId"`
	Mode         string   `json:"mode"`
	MaxPlayers   int      `json:"maxPlayers"`
	*grant
}

type queuedView struct {
	Status  string `json:"status"` // "queued"
	QueueID string `json:"queueId"`
}

func (e *queueEntry) matchedView() matchedView {
	return matchedView{
		Status: "matched", QueueID: e.queueID, MatchID: e.matchID, Slot: e.slot, OpponentName: e.opponent,
		SlotNames: e.slotNames,
		MapID:     e.descriptor.Map.ID, Mode: e.mode, MaxPlayers: e.players,
	}
}

func (s *Server) writeMatched(w http.ResponseWriter, v matchedView, accountID string, d *protocol.MatchDescriptor) {
	g, err := s.playGrant(accountID, v.Slot, d)
	if err != nil {
		s.log.Error("sign ticket", "matchId", v.MatchID, "err", err)
		writeError(w, http.StatusInternalServerError, "signing_error")
		return
	}
	v.grant = g
	writeJSON(w, http.StatusOK, v)
}

func (s *Server) handleEnqueue(w http.ResponseWriter, r *http.Request) {
	var req queueRequest
	if err := decodeOptionalJSON(r, &req, maxControlBodyBytes); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	accountID, displayName, err := s.resolveIdentity(r, req.DisplayName)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	st, code := newSetup(req.Mode, req.MapID, "", 0, req.Versions)
	if code != "" {
		writeError(w, http.StatusBadRequest, code)
		return
	}
	if req.Versions.Protocol != protocol.ProtocolVersion {
		writeError(w, http.StatusConflict, "version_mismatch")
		return
	}
	leader := req.Leader
	if leader == "" {
		leader = defaultLeader
	}
	if !leaderIDs[leader] {
		writeError(w, http.StatusBadRequest, "invalid_leader")
		return
	}
	queueID, err := randomPrefixedHex("q_", 8)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "entropy_error")
		return
	}
	caller := &queueEntry{setup: st, queueID: queueID, accountID: accountID, displayName: displayName, leader: leader}
	part := caller.partition()

	s.mu.Lock()
	now := s.now()
	caller.expiresAt = now.Add(queueTTL)
	s.dropAccountEntriesLocked(accountID, now)
	live := s.liveWaitersLocked(part, now)
	if len(s.queueEntries) >= s.cfg.MaxQueueEntries && len(live)+1 < st.players {
		s.setWaitersLocked(part, live)
		s.mu.Unlock()
		writeRetry(w, http.StatusServiceUnavailable, "queue_full", queueRetryAfter)
		return
	}
	if len(live)+1 < st.players {
		s.queueEntries[queueID] = caller
		s.setWaitersLocked(part, append(live, caller))
		s.mu.Unlock()
		writeJSON(w, http.StatusAccepted, queuedView{Status: "queued", QueueID: queueID})
		return
	}
	group := append(append([]*queueEntry(nil), live[:st.players-1]...), caller)
	s.setWaitersLocked(part, live[st.players-1:])
	seats := make([]seat, len(group))
	for i, e := range group {
		e.matching = true
		e.expiresAt = now.Add(matchedTTL)
		seats[i] = seat{leader: e.leader}
	}
	chosen := group[0].setup
	s.mu.Unlock()

	matchID, err := randomPrefixedHex("m_", 8)
	var d *protocol.MatchDescriptor
	if err == nil {
		d, err = s.freeze(r.Context(), matchID, chosen, seats)
	}

	s.mu.Lock()
	if err != nil {
		// Put the waiters back at the head of the queue.
		waiting := group[:len(group)-1]
		for _, e := range waiting {
			e.matching = false
			e.expiresAt = s.now().Add(queueTTL)
		}
		s.setWaitersLocked(part, append(waiting, s.liveWaitersLocked(part, s.now())...))
		s.mu.Unlock()
		s.writeStoreError(w, err)
		return
	}
	names := make([]string, len(group))
	for i, e := range group {
		names[i] = e.displayName
	}
	for i, e := range group {
		e.slotNames = names
		e.matching = false
		e.matchID, e.descriptor, e.slot = matchID, d, i
		e.expiresAt = s.now().Add(matchedTTL)
		e.opponent = displayName
		if e == caller {
			e.opponent = group[0].displayName
		}
	}
	s.matchesCreatedTotal++
	v := caller.matchedView()
	v.QueueID = "" // the caller has its answer and no entry to poll
	s.mu.Unlock()

	s.writeMatched(w, v, accountID, d)
}

// dropAccountEntriesLocked removes an account's earlier queue entries: an
// account waits at most once, and is never paired with itself. An entry whose
// match is being written stays.
func (s *Server) dropAccountEntriesLocked(accountID string, now time.Time) {
	for id, e := range s.queueEntries {
		if e.accountID == accountID && !e.matching {
			delete(s.queueEntries, id)
			s.setWaitersLocked(e.partition(), s.liveWaitersLocked(e.partition(), now))
		}
	}
}

func (s *Server) setWaitersLocked(part queuePartition, entries []*queueEntry) {
	if len(entries) == 0 {
		delete(s.waiters, part)
		return
	}
	ids := make([]string, len(entries))
	for i, e := range entries {
		ids[i] = e.queueID
	}
	s.waiters[part] = ids
}

func (s *Server) liveWaitersLocked(part queuePartition, now time.Time) []*queueEntry {
	var live []*queueEntry
	for _, id := range s.waiters[part] {
		if e, ok := s.entryLocked(id, now); ok && e.descriptor == nil && !e.matching {
			live = append(live, e)
		}
	}
	return live
}

// handleGetQueue is the queue poll. The unguessable queueId is the credential.
func (s *Server) handleGetQueue(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	now := s.now()
	e, ok := s.entryLocked(r.PathValue("queueId"), now)
	if !ok {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "queue_not_found")
		return
	}
	if e.descriptor == nil {
		if !e.matching {
			e.expiresAt = now.Add(queueTTL)
		}
		v := queuedView{Status: "queued", QueueID: e.queueID}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, v)
		return
	}
	v, accountID, d := e.matchedView(), e.accountID, e.descriptor
	s.mu.Unlock()
	s.writeMatched(w, v, accountID, d)
}

func (s *Server) handleDeleteQueue(w http.ResponseWriter, r *http.Request) {
	queueID := r.PathValue("queueId")
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	e, ok := s.entryLocked(queueID, now)
	if !ok || e.descriptor != nil || e.matching {
		writeError(w, http.StatusNotFound, "queue_not_found")
		return
	}
	delete(s.queueEntries, queueID)
	s.setWaitersLocked(e.partition(), s.liveWaitersLocked(e.partition(), now))
	w.WriteHeader(http.StatusNoContent)
}
