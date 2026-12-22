package api

// Lobbies: create -> join -> pick -> ready -> launch.

import (
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

type member struct {
	accountID   string // "" marks an empty slot
	displayName string
	leader      string
	ready       bool
	bot         string // a difficulty: the slot is a bot and accountID is ""
}

func (m member) filled() bool { return m.accountID != "" || m.bot != "" }

type lobby struct {
	setup
	matchID  string
	joinCode string
	slots    []member
	host     string // accountId
	// launching is set while the match record is written; the lobby is then
	// closed to changes. descriptor is set once tickets may be issued.
	launching  bool
	descriptor *protocol.MatchDescriptor
	expiresAt  time.Time
}

func (lb *lobby) seatOf(accountID string) int {
	return slices.IndexFunc(lb.slots, func(m member) bool { return accountID != "" && m.accountID == accountID })
}

func (lb *lobby) open() int {
	return slices.IndexFunc(lb.slots, func(m member) bool { return !m.filled() })
}

// touch extends a lobby that has not launched.
func (lb *lobby) touch(now time.Time) {
	if !lb.launching {
		lb.expiresAt = now.Add(lobbyTTL)
	}
}

type slotView struct {
	Slot        int    `json:"slot"`
	Team        int    `json:"team"`
	Occupied    bool   `json:"occupied"`
	DisplayName string `json:"displayName,omitempty"`
	Leader      string `json:"leader,omitempty"`
	Ready       bool   `json:"ready"`
	Host        bool   `json:"host"`
	Bot         string `json:"bot,omitempty"`
}

type lobbyView struct {
	MatchID     string     `json:"matchId"`
	JoinCode    string     `json:"joinCode"`
	MapID       string     `json:"mapId"`
	Mode        string     `json:"mode"`
	Disasters   string     `json:"disasters"`
	Fog         bool       `json:"fog"`
	MaxPlayers  int        `json:"maxPlayers"`
	PlayerCount int        `json:"playerCount"`
	Versions    Versions   `json:"versions"`
	Status      string     `json:"status"` // "open" | "launched"
	Slots       []slotView `json:"slots"`
	// YourSlot is null for a caller who is not a member.
	YourSlot *int `json:"yourSlot"`
	// The grant is present for a member of a launched lobby.
	*grant
}

// viewLocked describes lb as accountID sees it. The grant is added by
// writeLobby, outside the lock.
func (lb *lobby) viewLocked(accountID string) lobbyView {
	v := lobbyView{
		MatchID: lb.matchID, JoinCode: lb.joinCode, MapID: lb.mapID, Mode: lb.mode, Disasters: lb.disasters, Fog: lb.fog,
		MaxPlayers: lb.players, Versions: lb.versions, Status: "open", Slots: make([]slotView, len(lb.slots)),
	}
	for i, m := range lb.slots {
		v.Slots[i] = slotView{
			Slot: i, Team: lb.team(i, m.bot != ""), Occupied: m.filled(), DisplayName: m.displayName, Leader: m.leader,
			Ready: m.ready, Host: m.accountID != "" && m.accountID == lb.host, Bot: m.bot,
		}
		if m.filled() {
			v.PlayerCount++
		}
	}
	if seat := lb.seatOf(accountID); seat >= 0 {
		v.YourSlot = &seat
	}
	if lb.descriptor != nil {
		v.Status = "launched"
	}
	return v
}

func (s *Server) writeLobby(w http.ResponseWriter, status int, v lobbyView, accountID string, d *protocol.MatchDescriptor) {
	if d != nil && v.YourSlot != nil {
		g, err := s.playGrant(accountID, *v.YourSlot, d)
		if err != nil {
			s.log.Error("sign ticket", "matchId", v.MatchID, "err", err)
			writeError(w, http.StatusInternalServerError, "signing_error")
			return
		}
		v.grant = g
	}
	writeJSON(w, status, v)
}

type createMatchRequest struct {
	MapID      string   `json:"mapId"`
	Mode       string   `json:"mode"`
	MaxPlayers int      `json:"maxPlayers"`
	Disasters  string   `json:"disasters"`
	Fog        bool     `json:"fog"`
	Leader     string   `json:"leader"`
	Versions   Versions `json:"versions"`
}

func (s *Server) handleCreateMatch(w http.ResponseWriter, r *http.Request) {
	claims, err := s.guest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	var req createMatchRequest
	if err := decodeOptionalJSON(r, &req, maxControlBodyBytes); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	st, code := newSetup(req.Mode, req.MapID, req.Disasters, req.MaxPlayers, req.Versions)
	if code != "" {
		writeError(w, http.StatusBadRequest, code)
		return
	}
	if req.Versions.Protocol != protocol.ProtocolVersion {
		writeError(w, http.StatusConflict, "version_mismatch")
		return
	}
	st.fog = req.Fog
	leader := req.Leader
	if leader == "" {
		leader = defaultLeader
	}
	if !leaderIDs[leader] {
		writeError(w, http.StatusBadRequest, "invalid_leader")
		return
	}
	matchID, err := randomPrefixedHex("m_", 8)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "entropy_error")
		return
	}

	lb := &lobby{setup: st, matchID: matchID, slots: make([]member, st.players), host: claims.AccountID}
	lb.slots[0] = member{accountID: claims.AccountID, displayName: claims.DisplayName, leader: leader}

	s.mu.Lock()
	if len(s.lobbies) >= s.cfg.MaxLobbies {
		s.mu.Unlock()
		writeRetry(w, http.StatusServiceUnavailable, "lobbies_full", lobbyRetryAfter)
		return
	}
	for range 32 {
		cand, cerr := randomAlphabet(joinCodeAlphabet, joinCodeLen)
		if cerr != nil {
			break
		}
		if _, exists := s.lobbies[cand]; !exists {
			lb.joinCode = cand
			break
		}
	}
	if lb.joinCode == "" {
		s.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "join_code_exhausted")
		return
	}
	lb.touch(s.now())
	s.lobbies[lb.joinCode] = lb
	s.matchesCreatedTotal++
	v := lb.viewLocked(claims.AccountID)
	s.mu.Unlock()

	writeJSON(w, http.StatusCreated, v)
}

func joinCodeOf(r *http.Request) string {
	return strings.ToUpper(strings.TrimSpace(r.PathValue("code")))
}

// handleGetMatch is the lobby poll. The token is optional; with it a member
// sees yourSlot and, after launch, a fresh ticket.
func (s *Server) handleGetMatch(w http.ResponseWriter, r *http.Request) {
	accountID := ""
	if r.Header.Get("Authorization") != "" {
		claims, err := s.guest(r)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "invalid_token")
			return
		}
		accountID = claims.AccountID
	}
	s.mu.Lock()
	now := s.now()
	lb, ok := s.lobbyLocked(joinCodeOf(r), now)
	if !ok {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "match_not_found")
		return
	}
	lb.touch(now)
	v, d := lb.viewLocked(accountID), lb.descriptor
	s.mu.Unlock()
	s.writeLobby(w, http.StatusOK, v, accountID, d)
}

type memberRequest struct {
	Versions Versions `json:"versions"`
	Leader   string   `json:"leader"`
	Slot     *int     `json:"slot"`
	Ready    *bool    `json:"ready"`
	Bot      string   `json:"bot"`
}

// lobbyAction runs change on an unlaunched lobby under the lock. change returns
// an error status and code, or zero.
func (s *Server) lobbyAction(w http.ResponseWriter, r *http.Request, change func(lb *lobby, accountID, name string, req memberRequest) (int, string)) {
	claims, err := s.guest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	var req memberRequest
	if err := decodeOptionalJSON(r, &req, maxControlBodyBytes); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.Leader != "" && !leaderIDs[req.Leader] {
		writeError(w, http.StatusBadRequest, "invalid_leader")
		return
	}
	s.mu.Lock()
	now := s.now()
	lb, ok := s.lobbyLocked(joinCodeOf(r), now)
	if !ok {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "match_not_found")
		return
	}
	if status, code := change(lb, claims.AccountID, claims.DisplayName, req); status != 0 {
		s.mu.Unlock()
		writeError(w, status, code)
		return
	}
	lb.touch(now)
	v, d := lb.viewLocked(claims.AccountID), lb.descriptor
	s.mu.Unlock()
	s.writeLobby(w, http.StatusOK, v, claims.AccountID, d)
}

// handleJoinMatch takes the first empty slot. Joining again returns the lobby.
func (s *Server) handleJoinMatch(w http.ResponseWriter, r *http.Request) {
	s.lobbyAction(w, r, func(lb *lobby, accountID, name string, req memberRequest) (int, string) {
		if req.Versions != lb.versions {
			return http.StatusConflict, "version_mismatch"
		}
		if lb.seatOf(accountID) >= 0 {
			return 0, ""
		}
		seat := lb.open()
		if seat < 0 {
			return http.StatusConflict, "match_full"
		}
		leader := req.Leader
		if leader == "" {
			leader = defaultLeader
		}
		lb.slots[seat] = member{accountID: accountID, displayName: name, leader: leader}
		return 0, ""
	})
}

// seated guards the actions that need membership of an unlaunched lobby.
func seated(lb *lobby, accountID string) (int, int, string) {
	seat := lb.seatOf(accountID)
	switch {
	case seat < 0:
		return seat, http.StatusForbidden, "not_a_member"
	case lb.launching:
		return seat, http.StatusConflict, "already_launched"
	}
	return seat, 0, ""
}

// handlePickSlot changes leader and/or moves to an empty slot. It clears ready.
func (s *Server) handlePickSlot(w http.ResponseWriter, r *http.Request) {
	s.lobbyAction(w, r, func(lb *lobby, accountID, _ string, req memberRequest) (int, string) {
		seat, status, code := seated(lb, accountID)
		if status != 0 {
			return status, code
		}
		m := lb.slots[seat]
		m.ready = false
		if req.Leader != "" {
			m.leader = req.Leader
		}
		if req.Slot != nil && *req.Slot != seat {
			if *req.Slot < 0 || *req.Slot >= len(lb.slots) {
				return http.StatusBadRequest, "invalid_slot"
			}
			if lb.slots[*req.Slot].filled() {
				return http.StatusConflict, "slot_taken"
			}
			lb.slots[seat] = member{}
			seat = *req.Slot
		}
		lb.slots[seat] = m
		return 0, ""
	})
}

func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	s.lobbyAction(w, r, func(lb *lobby, accountID, _ string, req memberRequest) (int, string) {
		seat, status, code := seated(lb, accountID)
		if status != 0 {
			return status, code
		}
		lb.slots[seat].ready = req.Ready == nil || *req.Ready
		return 0, ""
	})
}

// handleSetBot lets the host put a bot in a free coop slot, change it, or (with
// an empty bot) remove it. Bot slots are always ready and never ranked (ADR-0032).
func (s *Server) handleSetBot(w http.ResponseWriter, r *http.Request) {
	s.lobbyAction(w, r, func(lb *lobby, accountID, _ string, req memberRequest) (int, string) {
		_, status, code := seated(lb, accountID)
		switch {
		case status != 0:
			return status, code
		case lb.host != accountID:
			return http.StatusForbidden, "not_host"
		case lb.mode != protocol.ModeCoop:
			return http.StatusConflict, "bots_need_coop"
		case req.Slot == nil || *req.Slot < 0 || *req.Slot >= len(lb.slots):
			return http.StatusBadRequest, "invalid_slot"
		case req.Bot != "" && !botNames[req.Bot]:
			return http.StatusBadRequest, "invalid_bot"
		case lb.slots[*req.Slot].accountID != "":
			return http.StatusConflict, "slot_taken"
		}
		next := member{}
		if req.Bot != "" {
			leader := req.Leader
			if leader == "" {
				leader = botLeaders[*req.Slot%len(botLeaders)]
			}
			next = member{displayName: "Bot", leader: leader, ready: true, bot: req.Bot}
		}
		lb.slots[*req.Slot] = next
		for i := range lb.slots { // the match changed under them
			if lb.slots[i].accountID != "" {
				lb.slots[i].ready = false
			}
		}
		return 0, ""
	})
}

var botLeaders = []string{"mara", "sylva", "vex"}

// handleLeave frees the caller's slot. The host role moves to the lowest
// occupied slot; an empty lobby is deleted.
func (s *Server) handleLeave(w http.ResponseWriter, r *http.Request) {
	s.lobbyAction(w, r, func(lb *lobby, accountID, _ string, _ memberRequest) (int, string) {
		seat, status, code := seated(lb, accountID)
		if status != 0 {
			return status, code
		}
		lb.slots[seat] = member{}
		if lb.host == accountID {
			i := slices.IndexFunc(lb.slots, func(m member) bool { return m.accountID != "" })
			if i < 0 {
				delete(s.lobbies, lb.joinCode)
			} else {
				lb.host = lb.slots[i].accountID
			}
		}
		return 0, ""
	})
}

// handleLaunch freezes the descriptor. Only the host may, once every slot is
// filled and ready. Repeating it returns the launched lobby.
func (s *Server) handleLaunch(w http.ResponseWriter, r *http.Request) {
	claims, err := s.guest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	accountID := claims.AccountID
	s.mu.Lock()
	lb, ok := s.lobbyLocked(joinCodeOf(r), s.now())
	status, code := 0, ""
	switch {
	case !ok:
		status, code = http.StatusNotFound, "match_not_found"
	case lb.host != accountID:
		status, code = http.StatusForbidden, "not_host"
	case lb.descriptor != nil:
		v, d := lb.viewLocked(accountID), lb.descriptor
		s.mu.Unlock()
		s.writeLobby(w, http.StatusOK, v, accountID, d)
		return
	case lb.launching:
		status, code = http.StatusConflict, "already_launched"
	case lb.open() >= 0 || slices.ContainsFunc(lb.slots, func(m member) bool { return !m.ready }):
		status, code = http.StatusConflict, "not_ready"
	}
	if status != 0 {
		s.mu.Unlock()
		writeError(w, status, code)
		return
	}
	lb.launching = true
	// A launched lobby lives for the ticket lifetime so members can collect.
	lb.expiresAt = s.now().Add(matchedTTL)
	seats := make([]seat, len(lb.slots))
	for i, m := range lb.slots {
		seats[i] = seat{leader: m.leader, bot: m.bot}
	}
	matchID, st := lb.matchID, lb.setup
	s.mu.Unlock()

	d, err := s.freeze(r.Context(), matchID, st, seats)

	s.mu.Lock()
	if err != nil {
		lb.launching = false
		lb.touch(s.now())
		s.mu.Unlock()
		s.writeStoreError(w, err)
		return
	}
	lb.descriptor = d
	lb.expiresAt = s.now().Add(matchedTTL)
	v := lb.viewLocked(accountID)
	s.mu.Unlock()
	s.writeLobby(w, http.StatusOK, v, accountID, d)
}
