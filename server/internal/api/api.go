// Package api implements the Faultline HTTP API v0.3 (ADR-0011): guest
// accounts, private lobbies, version-partitioned quick-play matchmaking,
// replay storage, desync report intake, health/readiness probes, and metrics.
package api

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/orteez/faultline/server/internal/auth"
)

const (
	defaultRelayURL       = "ws://localhost:8080/ws"
	defaultMaxReplayBytes = 2 << 20 // 2 MiB
	defaultMaxDesyncBytes = 2 << 20 // 2 MiB
	defaultAllowedOrigin  = "*"
	defaultMapID          = "sunlit-canyon"
	defaultMode           = "1v1"
	defaultMaxPlayers     = 2
	maxLobbyPlayers       = 16
	maxDisplayNameRunes   = 24
	maxControlBodyBytes   = 16 << 10 // 16 KiB
	maxReplayIDLen        = 64
	maxDesyncReports      = 100
	joinCodeLen           = 6
	replayShortIDLen      = 8

	// Unambiguous uppercase alphanumeric alphabet (32 symbols -> 256 % 32 == 0).
	joinCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	base62Alphabet   = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
)

// Config configures the HTTP API server.
type Config struct {
	Secret         []byte
	RelayURL       string
	MaxReplayBytes int64
	MaxDesyncBytes int64
	AllowedOrigin  string
	DataDir        string
	Now            func() time.Time
}

// Versions is the (sim, protocol, content) version triple used to partition
// matchmaking queues and guard lobby joins (ADR-0013).
type Versions struct {
	Sim      int    `json:"sim"`
	Protocol int    `json:"protocol"`
	Content  uint32 `json:"content"`
}

// DesyncReport is a validated desync submission stored in the bounded ring buffer.
type DesyncReport struct {
	ID         string          `json:"id"`
	MatchID    string          `json:"matchId"`
	Tick       int64           `json:"tick"`
	Versions   map[string]any  `json:"versions"`
	Raw        json.RawMessage `json:"raw"`
	ReceivedAt int64           `json:"receivedAt"`
}

type lobby struct {
	matchID     string
	joinCode    string
	mapID       string
	mode        string
	playerCount int
	maxPlayers  int
	versions    Versions
	relayURL    string
}

type queuePartition struct {
	mode     string
	sim      int
	protocol int
	content  uint32
}

type queueEntry struct {
	queueID      string
	partition    queuePartition
	accountID    string
	displayName  string
	mapID        string
	mode         string
	maxPlayers   int
	status       string // "queued" or "matched"
	matchID      string
	relayURL     string
	ticket       string
	opponentName string
}

func modePlayers(mode string) int {
	switch mode {
	case "1v1":
		return 2
	case "2v2":
		return 4
	case "3v3":
		return 6
	default:
		return defaultMaxPlayers
	}
}

type replayRecord struct {
	data        []byte
	contentType string
}

// Server serves the Faultline HTTP API.
type Server struct {
	cfg    Config
	signer *auth.Signer
	now    func() time.Time
	mux    *http.ServeMux

	mu                  sync.Mutex
	guestsTotal         uint64
	matchesCreatedTotal uint64
	desyncReportsTotal  uint64
	lobbies             map[string]*lobby // uppercase joinCode -> lobby
	queueEntries        map[string]*queueEntry
	waiters             map[queuePartition][]string // FIFO queueIDs
	replays             map[string]replayRecord     // used when DataDir == ""
	replayIDs           map[string]struct{}         // tracks unique stored replay IDs
	desyncRing          [maxDesyncReports]DesyncReport
	desyncHead          int
	desyncCount         int
}

// New constructs a Server with defaults applied to cfg.
func New(cfg Config) (*Server, error) {
	if len(cfg.Secret) == 0 {
		return nil, auth.ErrEmptySecret
	}
	if cfg.RelayURL == "" {
		cfg.RelayURL = defaultRelayURL
	}
	if cfg.MaxReplayBytes <= 0 {
		cfg.MaxReplayBytes = defaultMaxReplayBytes
	}
	if cfg.MaxDesyncBytes <= 0 {
		cfg.MaxDesyncBytes = defaultMaxDesyncBytes
	}
	if cfg.AllowedOrigin == "" {
		cfg.AllowedOrigin = defaultAllowedOrigin
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}

	replayIDs := make(map[string]struct{})
	if cfg.DataDir != "" {
		cfg.DataDir = filepath.Clean(cfg.DataDir)
		if err := os.MkdirAll(cfg.DataDir, 0o755); err != nil {
			return nil, fmt.Errorf("api: create data dir: %w", err)
		}
		entries, err := os.ReadDir(cfg.DataDir)
		if err != nil {
			return nil, fmt.Errorf("api: read data dir: %w", err)
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			if strings.HasSuffix(name, ".bin") {
				id := strings.TrimSuffix(name, ".bin")
				if validReplayID(id) {
					replayIDs[id] = struct{}{}
				}
			}
		}
	}

	s := &Server{
		cfg:          cfg,
		signer:       auth.NewSigner(cfg.Secret, auth.WithClock(cfg.Now)),
		now:          cfg.Now,
		mux:          http.NewServeMux(),
		lobbies:      make(map[string]*lobby),
		queueEntries: make(map[string]*queueEntry),
		waiters:      make(map[queuePartition][]string),
		replays:      make(map[string]replayRecord),
		replayIDs:    replayIDs,
	}

	s.mux.HandleFunc("GET /healthz", s.handleHealthz)
	s.mux.HandleFunc("GET /readyz", s.handleReadyz)
	s.mux.HandleFunc("GET /metrics", s.handleMetrics)
	s.mux.HandleFunc("POST /v1/guests", s.handleCreateGuest)
	s.mux.HandleFunc("POST /v1/matches", s.handleCreateMatch)
	s.mux.HandleFunc("GET /v1/matches/{code}", s.handleGetMatch)
	s.mux.HandleFunc("POST /v1/matches/{code}/join", s.handleJoinMatch)
	s.mux.HandleFunc("POST /v1/queue", s.handleEnqueue)
	s.mux.HandleFunc("GET /v1/queue/{queueId}", s.handleGetQueue)
	s.mux.HandleFunc("DELETE /v1/queue/{queueId}", s.handleDeleteQueue)
	s.mux.HandleFunc("POST /v1/replays", s.handlePostReplay)
	s.mux.HandleFunc("PUT /v1/replays/{id}", s.handlePutReplay)
	s.mux.HandleFunc("GET /v1/replays/{id}", s.handleGetReplay)
	s.mux.HandleFunc("POST /v1/desync", s.handleDesync)

	return s, nil
}

// ServeHTTP applies CORS headers, handles OPTIONS preflight requests, and
// dispatches to the API mux.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", s.cfg.AllowedOrigin)
	h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
	h.Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.mux.ServeHTTP(w, r)
}

// DesyncReports returns a chronological snapshot of the bounded desync ring buffer.
func (s *Server) DesyncReports() []DesyncReport {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]DesyncReport, s.desyncCount)
	start := (s.desyncHead - s.desyncCount + maxDesyncReports) % maxDesyncReports
	for i := range s.desyncCount {
		rec := s.desyncRing[(start+i)%maxDesyncReports]
		rec.Raw = append(json.RawMessage(nil), rec.Raw...)
		out[i] = rec
	}
	return out
}

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeRawJSON(w, http.StatusOK, `{"ok":true}`)
}

func (s *Server) handleReadyz(w http.ResponseWriter, _ *http.Request) {
	writeRawJSON(w, http.StatusOK, `{"ok":true,"ready":true}`)
}

func (s *Server) handleMetrics(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	guests := s.guestsTotal
	matches := s.matchesCreatedTotal
	var queueDepth uint64
	for _, list := range s.waiters {
		queueDepth += uint64(len(list))
	}
	replays := uint64(len(s.replayIDs))
	desyncs := s.desyncReportsTotal
	s.mu.Unlock()

	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	_, _ = fmt.Fprintf(w,
		"# HELP faultline_api_guests_total Total guest accounts issued.\n"+
			"# TYPE faultline_api_guests_total counter\n"+
			"faultline_api_guests_total %d\n"+
			"# HELP faultline_api_matches_created_total Total matches created (lobbies and quick-play).\n"+
			"# TYPE faultline_api_matches_created_total counter\n"+
			"faultline_api_matches_created_total %d\n"+
			"# HELP faultline_api_queue_depth Current number of players waiting in matchmaking queues.\n"+
			"# TYPE faultline_api_queue_depth gauge\n"+
			"faultline_api_queue_depth %d\n"+
			"# HELP faultline_api_replays_stored Number of stored replay blobs.\n"+
			"# TYPE faultline_api_replays_stored gauge\n"+
			"faultline_api_replays_stored %d\n"+
			"# HELP faultline_api_desync_reports_total Total desync reports accepted.\n"+
			"# TYPE faultline_api_desync_reports_total counter\n"+
			"faultline_api_desync_reports_total %d\n",
		guests, matches, queueDepth, replays, desyncs,
	)
}

type createGuestRequest struct {
	DisplayName string `json:"displayName"`
}

func (s *Server) handleCreateGuest(w http.ResponseWriter, r *http.Request) {
	var req createGuestRequest
	if err := decodeOptionalJSON(r, &req, maxControlBodyBytes); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	displayName, err := sanitizeDisplayName(req.DisplayName)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "entropy_error")
		return
	}
	accountID, err := randomPrefixedHex("g_", 8)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "entropy_error")
		return
	}
	token, expiresAt, err := s.signer.SignGuest(accountID, displayName)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "signing_error")
		return
	}

	s.mu.Lock()
	s.guestsTotal++
	s.mu.Unlock()

	writeJSON(w, http.StatusCreated, map[string]any{
		"accountId":   accountID,
		"displayName": displayName,
		"token":       token,
		"expiresAt":   expiresAt,
	})
}

type createMatchRequest struct {
	MapID      string   `json:"mapId"`
	Mode       string   `json:"mode"`
	MaxPlayers int      `json:"maxPlayers"`
	Versions   Versions `json:"versions"`
}

func (s *Server) handleCreateMatch(w http.ResponseWriter, r *http.Request) {
	accountID, _, err := s.resolveIdentity(r, "")
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	var req createMatchRequest
	if err := decodeOptionalJSON(r, &req, maxControlBodyBytes); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	mapID := strings.TrimSpace(req.MapID)
	if mapID == "" {
		mapID = defaultMapID
	}
	mode := strings.TrimSpace(req.Mode)
	if mode == "" {
		mode = defaultMode
	}
	maxPlayers := req.MaxPlayers
	if maxPlayers == 0 {
		maxPlayers = modePlayers(mode)
	} else if maxPlayers < 2 || maxPlayers > maxLobbyPlayers {
		writeError(w, http.StatusBadRequest, "invalid_max_players")
		return
	}

	matchID, err := randomPrefixedHex("m_", 8)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "entropy_error")
		return
	}

	var joinCode string
	s.mu.Lock()
	for range 32 {
		code, cerr := randomAlphabet(joinCodeAlphabet, joinCodeLen)
		if cerr != nil {
			s.mu.Unlock()
			writeError(w, http.StatusInternalServerError, "entropy_error")
			return
		}
		if _, exists := s.lobbies[code]; !exists {
			joinCode = code
			break
		}
	}
	if joinCode == "" {
		s.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "join_code_exhausted")
		return
	}
	s.lobbies[joinCode] = &lobby{
		matchID:     matchID,
		joinCode:    joinCode,
		mapID:       mapID,
		mode:        mode,
		playerCount: 1,
		maxPlayers:  maxPlayers,
		versions:    req.Versions,
		relayURL:    s.cfg.RelayURL,
	}
	s.matchesCreatedTotal++
	s.mu.Unlock()

	ticket, expiresAt, err := s.signer.SignMatchTicketWithPlayers(accountID, matchID, s.cfg.RelayURL, auth.OpenSlot, maxPlayers)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "signing_error")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"matchId":    matchID,
		"joinCode":   joinCode,
		"mapId":      mapID,
		"mode":       mode,
		"maxPlayers": maxPlayers,
		"relayUrl":   s.cfg.RelayURL,
		"ticket":     ticket,
		"expiresAt":  expiresAt,
		"versions":   req.Versions,
	})
}

func (s *Server) handleGetMatch(w http.ResponseWriter, r *http.Request) {
	code := strings.ToUpper(strings.TrimSpace(r.PathValue("code")))
	s.mu.Lock()
	lb, ok := s.lobbies[code]
	if !ok {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "match_not_found")
		return
	}
	resp := map[string]any{
		"matchId":     lb.matchID,
		"joinCode":    lb.joinCode,
		"mapId":       lb.mapID,
		"mode":        lb.mode,
		"playerCount": lb.playerCount,
		"maxPlayers":  lb.maxPlayers,
		"versions":    lb.versions,
		"relayUrl":    lb.relayURL,
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, resp)
}

type joinMatchRequest struct {
	Versions Versions `json:"versions"`
}

func (s *Server) handleJoinMatch(w http.ResponseWriter, r *http.Request) {
	code := strings.ToUpper(strings.TrimSpace(r.PathValue("code")))
	accountID, _, err := s.resolveIdentity(r, "")
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	var req joinMatchRequest
	if err := decodeOptionalJSON(r, &req, maxControlBodyBytes); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	s.mu.Lock()
	lb, ok := s.lobbies[code]
	if !ok {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "match_not_found")
		return
	}
	if req.Versions != lb.versions {
		s.mu.Unlock()
		writeError(w, http.StatusConflict, "version_mismatch")
		return
	}
	if lb.playerCount >= lb.maxPlayers {
		s.mu.Unlock()
		writeError(w, http.StatusConflict, "match_full")
		return
	}
	lb.playerCount++
	matchID := lb.matchID
	joinCode := lb.joinCode
	mapID := lb.mapID
	mode := lb.mode
	maxPlayers := lb.maxPlayers
	relayURL := lb.relayURL
	s.mu.Unlock()

	ticket, expiresAt, err := s.signer.SignMatchTicketWithPlayers(accountID, matchID, relayURL, auth.OpenSlot, maxPlayers)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "signing_error")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"matchId":    matchID,
		"joinCode":   joinCode,
		"mapId":      mapID,
		"mode":       mode,
		"maxPlayers": maxPlayers,
		"relayUrl":   relayURL,
		"ticket":     ticket,
		"expiresAt":  expiresAt,
	})
}

type queueRequest struct {
	Mode        string   `json:"mode"`
	MapID       string   `json:"mapId"`
	DisplayName string   `json:"displayName"`
	Versions    Versions `json:"versions"`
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
	mode := strings.TrimSpace(req.Mode)
	if mode == "" {
		mode = defaultMode
	}
	mapID := strings.TrimSpace(req.MapID)
	if mapID == "" {
		mapID = defaultMapID
	}

	part := queuePartition{
		mode:     mode,
		sim:      req.Versions.Sim,
		protocol: req.Versions.Protocol,
		content:  req.Versions.Content,
	}

	needed := modePlayers(mode)

	s.mu.Lock()
	var live []*queueEntry
	for _, id := range s.waiters[part] {
		if entry, ok := s.queueEntries[id]; ok && entry.status == "queued" {
			live = append(live, entry)
		}
	}

	if len(live)+1 >= needed {
		popped := live[:needed-1]
		remaining := live[needed-1:]

		matchID, merr := randomPrefixedHex("m_", 8)
		if merr != nil {
			s.setWaitersLocked(part, live)
			s.mu.Unlock()
			writeError(w, http.StatusInternalServerError, "entropy_error")
			return
		}
		waiterTickets := make([]string, len(popped))
		for i, waiter := range popped {
			tok, _, werr := s.signer.SignMatchTicketWithPlayers(waiter.accountID, matchID, s.cfg.RelayURL, auth.OpenSlot, needed)
			if werr != nil {
				s.setWaitersLocked(part, live)
				s.mu.Unlock()
				writeError(w, http.StatusInternalServerError, "signing_error")
				return
			}
			waiterTickets[i] = tok
		}
		callerTicket, _, cerr := s.signer.SignMatchTicketWithPlayers(accountID, matchID, s.cfg.RelayURL, auth.OpenSlot, needed)
		if cerr != nil {
			s.setWaitersLocked(part, live)
			s.mu.Unlock()
			writeError(w, http.StatusInternalServerError, "signing_error")
			return
		}

		chosenMap := popped[0].mapID
		opponentName := popped[0].displayName
		for i, waiter := range popped {
			waiter.status = "matched"
			waiter.matchID = matchID
			waiter.relayURL = s.cfg.RelayURL
			waiter.ticket = waiterTickets[i]
			waiter.opponentName = displayName
			waiter.maxPlayers = needed
		}
		s.setWaitersLocked(part, remaining)
		s.matchesCreatedTotal++
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{
			"status":       "matched",
			"matchId":      matchID,
			"relayUrl":     s.cfg.RelayURL,
			"ticket":       callerTicket,
			"opponentName": opponentName,
			"mapId":        chosenMap,
			"mode":         mode,
			"maxPlayers":   needed,
		})
		return
	}

	queueID, qerr := randomPrefixedHex("q_", 8)
	if qerr != nil {
		s.setWaitersLocked(part, live)
		s.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "entropy_error")
		return
	}
	entry := &queueEntry{
		queueID:     queueID,
		partition:   part,
		accountID:   accountID,
		displayName: displayName,
		mapID:       mapID,
		mode:        mode,
		maxPlayers:  needed,
		status:      "queued",
	}
	s.queueEntries[queueID] = entry
	s.setWaitersLocked(part, append(live, entry))
	s.mu.Unlock()

	writeJSON(w, http.StatusAccepted, map[string]any{
		"status":  "queued",
		"queueId": queueID,
	})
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

func (s *Server) handleGetQueue(w http.ResponseWriter, r *http.Request) {
	queueID := r.PathValue("queueId")
	s.mu.Lock()
	entry, ok := s.queueEntries[queueID]
	if !ok {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "queue_not_found")
		return
	}
	if entry.status == "matched" {
		resp := map[string]any{
			"status":       "matched",
			"matchId":      entry.matchID,
			"relayUrl":     entry.relayURL,
			"ticket":       entry.ticket,
			"opponentName": entry.opponentName,
			"mapId":        entry.mapID,
			"mode":         entry.mode,
			"maxPlayers":   entry.maxPlayers,
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, resp)
		return
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "queued",
		"queueId": queueID,
	})
}

func (s *Server) handleDeleteQueue(w http.ResponseWriter, r *http.Request) {
	queueID := r.PathValue("queueId")
	s.mu.Lock()
	entry, ok := s.queueEntries[queueID]
	if !ok || entry.status != "queued" {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "queue_not_found")
		return
	}
	delete(s.queueEntries, queueID)
	list := s.waiters[entry.partition]
	filtered := list[:0]
	for _, id := range list {
		if id != queueID {
			filtered = append(filtered, id)
		}
	}
	if len(filtered) == 0 {
		delete(s.waiters, entry.partition)
	} else {
		s.waiters[entry.partition] = filtered
	}
	s.mu.Unlock()

	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handlePostReplay(w http.ResponseWriter, r *http.Request) {
	data, contentType, err := readLimitedBody(r, s.cfg.MaxReplayBytes, "application/octet-stream")
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, "replay_too_large")
			return
		}
		writeError(w, http.StatusBadRequest, "read_error")
		return
	}

	var id string
	s.mu.Lock()
	for range 32 {
		cand, cerr := randomAlphabet(base62Alphabet, replayShortIDLen)
		if cerr != nil {
			s.mu.Unlock()
			writeError(w, http.StatusInternalServerError, "entropy_error")
			return
		}
		if _, exists := s.replayIDs[cand]; !exists {
			id = cand
			s.replayIDs[id] = struct{}{}
			break
		}
	}
	s.mu.Unlock()
	if id == "" {
		writeError(w, http.StatusInternalServerError, "replay_id_exhausted")
		return
	}

	if err := s.storeReplay(id, data, contentType); err != nil {
		s.mu.Lock()
		delete(s.replayIDs, id)
		s.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "storage_error")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"id":    id,
		"url":   "/v1/replays/" + id,
		"bytes": len(data),
	})
}

func (s *Server) handlePutReplay(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validReplayID(id) {
		writeError(w, http.StatusBadRequest, "invalid_replay_id")
		return
	}
	data, contentType, err := readLimitedBody(r, s.cfg.MaxReplayBytes, "application/octet-stream")
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, "replay_too_large")
			return
		}
		writeError(w, http.StatusBadRequest, "read_error")
		return
	}
	if err := s.storeReplay(id, data, contentType); err != nil {
		writeError(w, http.StatusInternalServerError, "storage_error")
		return
	}
	s.mu.Lock()
	s.replayIDs[id] = struct{}{}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"id":    id,
		"url":   "/v1/replays/" + id,
		"bytes": len(data),
	})
}

func (s *Server) handleGetReplay(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validReplayID(id) {
		writeError(w, http.StatusBadRequest, "invalid_replay_id")
		return
	}
	rec, ok, err := s.loadReplay(id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "storage_error")
		return
	}
	if !ok {
		writeError(w, http.StatusNotFound, "replay_not_found")
		return
	}
	w.Header().Set("Content-Type", rec.contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(rec.data)
}

func (s *Server) storeReplay(id string, data []byte, contentType string) error {
	if s.cfg.DataDir == "" {
		s.mu.Lock()
		s.replays[id] = replayRecord{
			data:        append([]byte(nil), data...),
			contentType: contentType,
		}
		s.mu.Unlock()
		return nil
	}
	dataPath, ctPath, err := s.replayPaths(id)
	if err != nil {
		return err
	}
	// Write content-type metadata first so readers that find .bin always see .ct.
	if err := writeFileAtomic(s.cfg.DataDir, ctPath, []byte(contentType)); err != nil {
		return err
	}
	return writeFileAtomic(s.cfg.DataDir, dataPath, data)
}

func (s *Server) loadReplay(id string) (replayRecord, bool, error) {
	if s.cfg.DataDir == "" {
		s.mu.Lock()
		rec, ok := s.replays[id]
		s.mu.Unlock()
		return rec, ok, nil
	}
	dataPath, ctPath, err := s.replayPaths(id)
	if err != nil {
		return replayRecord{}, false, err
	}
	data, err := os.ReadFile(dataPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return replayRecord{}, false, nil
		}
		return replayRecord{}, false, err
	}
	contentType := "application/octet-stream"
	if ctBytes, err := os.ReadFile(ctPath); err == nil && len(ctBytes) > 0 {
		contentType = string(ctBytes)
	}
	return replayRecord{data: data, contentType: contentType}, true, nil
}

func (s *Server) replayPaths(id string) (dataPath string, ctPath string, err error) {
	if !validReplayID(id) {
		return "", "", errors.New("invalid replay id")
	}
	base := filepath.Clean(s.cfg.DataDir)
	dataPath = filepath.Join(base, id+".bin")
	ctPath = filepath.Join(base, id+".ct")
	if filepath.Dir(dataPath) != base || filepath.Dir(ctPath) != base {
		return "", "", errors.New("replay path escape rejected")
	}
	return dataPath, ctPath, nil
}

type desyncReportRequest struct {
	MatchID  string          `json:"matchId"`
	Tick     *int64          `json:"tick"`
	Versions *map[string]any `json:"versions"`
}

func (s *Server) handleDesync(w http.ResponseWriter, r *http.Request) {
	body, _, err := readLimitedBody(r, s.cfg.MaxDesyncBytes, "application/json")
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, "desync_report_too_large")
			return
		}
		writeError(w, http.StatusBadRequest, "read_error")
		return
	}
	var req desyncReportRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json")
		return
	}
	matchID := strings.TrimSpace(req.MatchID)
	if matchID == "" {
		writeError(w, http.StatusBadRequest, "missing_match_id")
		return
	}
	if req.Tick == nil || *req.Tick < 0 {
		writeError(w, http.StatusBadRequest, "invalid_tick")
		return
	}
	if req.Versions == nil {
		writeError(w, http.StatusBadRequest, "missing_versions")
		return
	}

	id, err := randomPrefixedHex("d_", 8)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "entropy_error")
		return
	}

	report := DesyncReport{
		ID:         id,
		MatchID:    matchID,
		Tick:       *req.Tick,
		Versions:   *req.Versions,
		Raw:        append(json.RawMessage(nil), body...),
		ReceivedAt: s.now().Unix(),
	}

	s.mu.Lock()
	s.desyncRing[s.desyncHead] = report
	s.desyncHead = (s.desyncHead + 1) % maxDesyncReports
	if s.desyncCount < maxDesyncReports {
		s.desyncCount++
	}
	s.desyncReportsTotal++
	s.mu.Unlock()

	writeJSON(w, http.StatusAccepted, map[string]any{
		"id":       id,
		"received": true,
	})
}

func (s *Server) resolveIdentity(r *http.Request, fallbackName string) (accountID string, displayName string, err error) {
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	if authz != "" {
		scheme, tok, ok := strings.Cut(authz, " ")
		if !ok || !strings.EqualFold(scheme, "Bearer") || strings.TrimSpace(tok) == "" {
			return "", "", auth.ErrMalformedToken
		}
		claims, verr := s.signer.VerifyGuest(strings.TrimSpace(tok))
		if verr != nil {
			return "", "", verr
		}
		name := claims.DisplayName
		if name == "" {
			name, err = sanitizeDisplayName(fallbackName)
			if err != nil {
				return "", "", err
			}
		}
		return claims.AccountID, name, nil
	}
	accountID, err = randomPrefixedHex("g_", 8)
	if err != nil {
		return "", "", err
	}
	displayName, err = sanitizeDisplayName(fallbackName)
	if err != nil {
		return "", "", err
	}
	return accountID, displayName, nil
}

func sanitizeDisplayName(raw string) (string, error) {
	var b strings.Builder
	count := 0
	for _, r := range strings.TrimSpace(raw) {
		if !unicode.IsPrint(r) {
			continue
		}
		b.WriteRune(r)
		count++
		if count == maxDisplayNameRunes {
			break
		}
	}
	out := strings.TrimSpace(b.String())
	if out != "" {
		return out, nil
	}
	suffix, err := randomHex(2)
	if err != nil {
		return "", err
	}
	return "Guest-" + strings.ToUpper(suffix), nil
}

func validReplayID(id string) bool {
	if id == "" || len(id) > maxReplayIDLen {
		return false
	}
	for i := range len(id) {
		c := id[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		if !isAlpha && !isDigit && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

var errBodyTooLarge = errors.New("request body too large")

func readLimitedBody(r *http.Request, maxBytes int64, defaultCT string) ([]byte, string, error) {
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	if ct == "" {
		ct = defaultCT
	}
	if r.Body == nil {
		return nil, ct, nil
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return nil, "", err
	}
	if int64(len(data)) > maxBytes {
		return nil, "", errBodyTooLarge
	}
	return data, ct, nil
}

func decodeOptionalJSON(r *http.Request, dst any, maxBytes int64) error {
	if r.Body == nil {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return errors.New("read_error")
	}
	if int64(len(body)) > maxBytes {
		return errors.New("body_too_large")
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return nil
	}
	if err := json.Unmarshal(body, dst); err != nil {
		return errors.New("invalid_json")
	}
	return nil
}

func writeFileAtomic(dir, target string, data []byte) error {
	tmp, err := os.CreateTemp(dir, ".tmp-replay-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func randomHex(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func randomPrefixedHex(prefix string, nBytes int) (string, error) {
	h, err := randomHex(nBytes)
	if err != nil {
		return "", err
	}
	return prefix + h, nil
}

func randomAlphabet(alphabet string, length int) (string, error) {
	limit := 256 - (256 % len(alphabet))
	out := make([]byte, 0, length)
	var buf [32]byte
	for len(out) < length {
		if _, err := rand.Read(buf[:]); err != nil {
			return "", err
		}
		for _, b := range buf {
			if int(b) >= limit {
				continue
			}
			out = append(out, alphabet[int(b)%len(alphabet)])
			if len(out) == length {
				break
			}
		}
	}
	return string(out), nil
}

func writeRawJSON(w http.ResponseWriter, status int, raw string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(raw))
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		writeRawJSON(w, http.StatusInternalServerError, `{"error":"encode_error"}`)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}
