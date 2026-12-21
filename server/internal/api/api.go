// Package api implements the Faultline HTTP API (ADR-0011): guest accounts,
// private lobbies, version-partitioned quick-play matchmaking, replay storage,
// desync report intake, health/readiness probes, and metrics.
//
// Lobbies and queue entries live in bounded memory with expiry; replays, desync
// reports and match records go through the stores in package store (ADR-0031).
package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/store"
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
	maxNameBytes          = 64       // mapId and mode
	maxContentTypeBytes   = 255      // stored with a replay
	maxDesyncReports      = 100      // returned by DesyncReports
	joinCodeLen           = 6
	replayShortIDLen      = 8

	// Unambiguous uppercase alphanumeric alphabet (32 symbols -> 256 % 32 == 0).
	joinCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	base62Alphabet   = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
)

// Expiry and capacity limits (ADR-0031).
const (
	// lobbyTTL runs from a lobby's last create, read or join.
	lobbyTTL = 10 * time.Minute
	// queueTTL runs from a queued entry's last poll (clients poll every 1.5 s).
	queueTTL = 10 * time.Second
	// matchedTTL keeps a matched queue entry, or a full (launched) lobby, for
	// the ticket lifetime.
	matchedTTL = auth.MatchTicketTTL

	// DefaultMaxLobbies and DefaultMaxQueueEntries are the hard caps. At a cap
	// the api answers 503 instead of evicting live players.
	DefaultMaxLobbies      = 5000
	DefaultMaxQueueEntries = 5000

	lobbyRetryAfter = 60 * time.Second
	queueRetryAfter = 10 * time.Second
	sweepInterval   = time.Second
)

// Config configures the HTTP API server.
type Config struct {
	Secret         []byte
	RelayURL       string
	MaxReplayBytes int64
	MaxDesyncBytes int64
	AllowedOrigin  string
	// DataDir holds replays, desync reports and the match log. New locks it
	// exclusively. Empty keeps everything in memory (development only).
	DataDir string
	Now     func() time.Time
	Logger  *slog.Logger

	// DiskQuotaBytes bounds stored blobs (default store.DefaultQuotaBytes, or
	// store.DefaultMemoryQuotaBytes without a DataDir).
	DiskQuotaBytes int64
	// Blobs and Matches override the stores derived from DataDir.
	Blobs   store.BlobStore
	Matches store.MatchStore

	MaxLobbies      int
	MaxQueueEntries int

	// PostLimit applies per client address to every POST except guest creation,
	// which has the tighter GuestLimit.
	PostLimit  RateLimit
	GuestLimit RateLimit
	// TrustedProxies lists the proxies whose X-Forwarded-For is believed.
	TrustedProxies []netip.Prefix
}

// Versions is the (sim, protocol, content) version triple used to partition
// matchmaking queues and guard lobby joins (ADR-0013).
type Versions struct {
	Sim      int    `json:"sim"`
	Protocol int    `json:"protocol"`
	Content  uint32 `json:"content"`
}

// DesyncReport is a validated desync submission, persisted in the blob store.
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
	expiresAt   time.Time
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
	expiresAt    time.Time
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

// Server serves the Faultline HTTP API.
type Server struct {
	cfg     Config
	signer  *auth.Signer
	now     func() time.Time
	mux     *http.ServeMux
	log     *slog.Logger
	blobs   store.BlobStore
	matches store.MatchStore
	closers []io.Closer

	posts  *limiter
	guests *limiter

	mu                  sync.Mutex
	guestsTotal         uint64
	matchesCreatedTotal uint64
	desyncReportsTotal  uint64
	lobbies             map[string]*lobby // uppercase joinCode -> lobby
	queueEntries        map[string]*queueEntry
	waiters             map[queuePartition][]string // FIFO queueIDs
	lobbyPeak           int                         // map high-water marks, see shrink
	queuePeak           int
	waiterPeak          int
}

// New constructs a Server with defaults applied to cfg. Call Close to release
// the data dir, and Run to expire idle state.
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
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.MaxLobbies <= 0 {
		cfg.MaxLobbies = DefaultMaxLobbies
	}
	if cfg.MaxQueueEntries <= 0 {
		cfg.MaxQueueEntries = DefaultMaxQueueEntries
	}

	s := &Server{
		cfg:          cfg,
		signer:       auth.NewSigner(cfg.Secret, auth.WithClock(cfg.Now)),
		now:          cfg.Now,
		mux:          http.NewServeMux(),
		log:          cfg.Logger,
		blobs:        cfg.Blobs,
		matches:      cfg.Matches,
		posts:        newLimiter(cfg.PostLimit.orDefault(DefaultPostLimit)),
		guests:       newLimiter(cfg.GuestLimit.orDefault(DefaultGuestLimit)),
		lobbies:      make(map[string]*lobby),
		queueEntries: make(map[string]*queueEntry),
		waiters:      make(map[queuePartition][]string),
	}
	if err := s.openStores(); err != nil {
		_ = s.Close()
		return nil, err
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

func (s *Server) openStores() error {
	opts := store.Options{QuotaBytes: s.cfg.DiskQuotaBytes, Now: s.now}
	if s.cfg.DataDir == "" {
		if s.blobs == nil {
			s.blobs = store.NewMemoryBlobStore(opts)
		}
		if s.matches == nil {
			s.matches = store.NewMemoryMatchStore(opts)
		}
		return nil
	}
	lock, err := store.LockDir(s.cfg.DataDir)
	if err != nil {
		return fmt.Errorf("api: %w", err)
	}
	s.closers = append(s.closers, lock)
	if s.blobs == nil {
		blobs, err := store.OpenFileBlobStore(s.cfg.DataDir, opts)
		if err != nil {
			return fmt.Errorf("api: %w", err)
		}
		s.blobs = blobs
	}
	if s.matches == nil {
		matches, err := store.OpenFileMatchStore(s.cfg.DataDir, opts)
		if err != nil {
			return fmt.Errorf("api: %w", err)
		}
		s.closers = append(s.closers, matches)
		s.matches = matches
	}
	return nil
}

// Close closes the stores and releases the data dir lock.
func (s *Server) Close() error {
	var errs []error
	for i := len(s.closers) - 1; i >= 0; i-- {
		errs = append(errs, s.closers[i].Close())
	}
	s.closers = nil
	return errors.Join(errs...)
}

// Run sweeps expired state once a second until ctx is done. Expiry itself is
// judged by Config.Now.
func (s *Server) Run(ctx context.Context) {
	ticker := time.NewTicker(sweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.Sweep()
		}
	}
}

// Sweep removes expired lobbies, queue entries and idle rate limit buckets.
func (s *Server) Sweep() {
	now := s.now()
	s.posts.prune(now)
	s.guests.prune(now)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.lobbyPeak = max(s.lobbyPeak, len(s.lobbies))
	s.queuePeak = max(s.queuePeak, len(s.queueEntries))
	s.waiterPeak = max(s.waiterPeak, len(s.waiters))
	for code, lb := range s.lobbies {
		if !now.Before(lb.expiresAt) {
			delete(s.lobbies, code)
		}
	}
	for id, entry := range s.queueEntries {
		if !now.Before(entry.expiresAt) {
			delete(s.queueEntries, id)
		}
	}
	for part := range s.waiters {
		s.setWaitersLocked(part, s.liveWaitersLocked(part, now))
	}
	s.lobbies = shrink(s.lobbies, &s.lobbyPeak)
	s.queueEntries = shrink(s.queueEntries, &s.queuePeak)
	s.waiters = shrink(s.waiters, &s.waiterPeak)
}

// shrink copies a map that has emptied out, because Go maps never release
// their buckets.
func shrink[K comparable, V any](m map[K]V, peak *int) map[K]V {
	if *peak <= 64 || len(m) > *peak/4 {
		return m
	}
	out := make(map[K]V, len(m))
	for k, v := range m {
		out[k] = v
	}
	*peak = len(out)
	return out
}

// lobbyLocked returns an unexpired lobby.
func (s *Server) lobbyLocked(code string, now time.Time) (*lobby, bool) {
	lb, ok := s.lobbies[code]
	if !ok || !now.Before(lb.expiresAt) {
		return nil, false
	}
	return lb, true
}

// entryLocked returns an unexpired queue entry.
func (s *Server) entryLocked(id string, now time.Time) (*queueEntry, bool) {
	entry, ok := s.queueEntries[id]
	if !ok || !now.Before(entry.expiresAt) {
		return nil, false
	}
	return entry, true
}

func (s *Server) liveWaitersLocked(part queuePartition, now time.Time) []*queueEntry {
	var live []*queueEntry
	for _, id := range s.waiters[part] {
		if entry, ok := s.entryLocked(id, now); ok && entry.status == "queued" {
			live = append(live, entry)
		}
	}
	return live
}

// recordMatch persists a launched match. A storage failure is logged and does
// not fail the players' request.
func (s *Server) recordMatch(ctx context.Context, m store.Match) {
	m.CreatedAt = s.now().Unix()
	if err := s.matches.Create(ctx, m); err != nil {
		s.log.Error("record match", "matchId", m.ID, "err", err)
	}
}

// ServeHTTP applies CORS headers, handles OPTIONS preflight requests, and
// dispatches to the API mux.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", s.cfg.AllowedOrigin)
	h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
	h.Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
	h.Set("Access-Control-Expose-Headers", "Retry-After")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method == http.MethodPost {
		limit := s.posts
		if r.URL.Path == "/v1/guests" {
			limit = s.guests
		}
		if wait, ok := limit.allow(clientAddr(r, s.cfg.TrustedProxies), s.now()); !ok {
			writeRetry(w, http.StatusTooManyRequests, "rate_limited", wait)
			return
		}
	}
	s.mux.ServeHTTP(w, r)
}

// DesyncReports returns the newest stored desync reports, oldest first.
func (s *Server) DesyncReports() []DesyncReport {
	ctx := context.Background()
	ids, err := s.blobs.Newest(ctx, store.KindDesync, maxDesyncReports)
	if err != nil {
		s.log.Error("list desync reports", "err", err)
		return nil
	}
	out := make([]DesyncReport, 0, len(ids))
	for _, id := range ids {
		blob, err := s.blobs.Get(ctx, store.KindDesync, id)
		if err != nil {
			continue // evicted since listing
		}
		var report DesyncReport
		if err := json.Unmarshal(blob.Data, &report); err != nil {
			s.log.Error("decode desync report", "id", id, "err", err)
			continue
		}
		out = append(out, report)
	}
	return out
}

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeRawJSON(w, http.StatusOK, `{"ok":true}`)
}

func (s *Server) handleReadyz(w http.ResponseWriter, _ *http.Request) {
	writeRawJSON(w, http.StatusOK, `{"ok":true,"ready":true}`)
}

func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	stored, err := s.blobs.Count(r.Context(), store.KindReplay)
	if err != nil {
		s.log.Error("count replays", "err", err)
	}

	s.mu.Lock()
	guests := s.guestsTotal
	matches := s.matchesCreatedTotal
	var queueDepth uint64
	for _, list := range s.waiters {
		queueDepth += uint64(len(list))
	}
	replays := uint64(stored)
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
	if len(mapID) > maxNameBytes || len(mode) > maxNameBytes {
		writeError(w, http.StatusBadRequest, "name_too_long")
		return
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
	if len(s.lobbies) >= s.cfg.MaxLobbies {
		s.mu.Unlock()
		writeRetry(w, http.StatusServiceUnavailable, "lobbies_full", lobbyRetryAfter)
		return
	}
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
		expiresAt:   s.now().Add(lobbyTTL),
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
	now := s.now()
	lb, ok := s.lobbyLocked(code, now)
	if !ok {
		s.mu.Unlock()
		writeError(w, http.StatusNotFound, "match_not_found")
		return
	}
	if lb.playerCount < lb.maxPlayers {
		lb.expiresAt = now.Add(lobbyTTL)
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
	now := s.now()
	lb, ok := s.lobbyLocked(code, now)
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
	// A full lobby has launched: keep it only for the ticket lifetime.
	full := lb.playerCount >= lb.maxPlayers
	if full {
		lb.expiresAt = now.Add(matchedTTL)
	} else {
		lb.expiresAt = now.Add(lobbyTTL)
	}
	versions := lb.versions
	matchID := lb.matchID
	joinCode := lb.joinCode
	mapID := lb.mapID
	mode := lb.mode
	maxPlayers := lb.maxPlayers
	relayURL := lb.relayURL
	s.mu.Unlock()

	if full {
		s.recordMatch(r.Context(), store.Match{
			ID: matchID, MapID: mapID, Mode: mode, MaxPlayers: maxPlayers, Versions: store.Versions(versions),
		})
	}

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
	if len(mapID) > maxNameBytes || len(mode) > maxNameBytes {
		writeError(w, http.StatusBadRequest, "name_too_long")
		return
	}

	part := queuePartition{
		mode:     mode,
		sim:      req.Versions.Sim,
		protocol: req.Versions.Protocol,
		content:  req.Versions.Content,
	}

	needed := modePlayers(mode)

	s.mu.Lock()
	now := s.now()
	live := s.liveWaitersLocked(part, now)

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
			waiter.expiresAt = now.Add(matchedTTL)
		}
		s.setWaitersLocked(part, remaining)
		s.matchesCreatedTotal++
		s.mu.Unlock()

		s.recordMatch(r.Context(), store.Match{
			ID: matchID, MapID: chosenMap, Mode: mode, MaxPlayers: needed, Versions: store.Versions(req.Versions),
		})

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

	if len(s.queueEntries) >= s.cfg.MaxQueueEntries {
		s.setWaitersLocked(part, live)
		s.mu.Unlock()
		writeRetry(w, http.StatusServiceUnavailable, "queue_full", queueRetryAfter)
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
		expiresAt:   now.Add(queueTTL),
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
	now := s.now()
	entry, ok := s.entryLocked(queueID, now)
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
	entry.expiresAt = now.Add(queueTTL)
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "queued",
		"queueId": queueID,
	})
}

func (s *Server) handleDeleteQueue(w http.ResponseWriter, r *http.Request) {
	queueID := r.PathValue("queueId")
	s.mu.Lock()
	entry, ok := s.entryLocked(queueID, s.now())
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

	blob := replayBlob(data, contentType)
	var id string
	for range 32 {
		cand, cerr := randomAlphabet(base62Alphabet, replayShortIDLen)
		if cerr != nil {
			writeError(w, http.StatusInternalServerError, "entropy_error")
			return
		}
		err := s.blobs.Create(r.Context(), store.KindReplay, cand, blob)
		if errors.Is(err, store.ErrExists) {
			continue
		}
		if err != nil {
			s.writeStoreError(w, err)
			return
		}
		id = cand
		break
	}
	if id == "" {
		writeError(w, http.StatusInternalServerError, "replay_id_exhausted")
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
	if !store.ValidID(id) {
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
	if err := s.blobs.Put(r.Context(), store.KindReplay, id, replayBlob(data, contentType)); err != nil {
		s.writeStoreError(w, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"id":    id,
		"url":   "/v1/replays/" + id,
		"bytes": len(data),
	})
}

func (s *Server) handleGetReplay(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !store.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid_replay_id")
		return
	}
	blob, err := s.blobs.Get(r.Context(), store.KindReplay, id)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "replay_not_found")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	w.Header().Set("Content-Type", blob.ContentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(blob.Data)
}

func replayBlob(data []byte, contentType string) store.Blob {
	if len(contentType) > maxContentTypeBytes {
		contentType = "application/octet-stream"
	}
	return store.Blob{Data: data, ContentType: contentType}
}

func (s *Server) writeStoreError(w http.ResponseWriter, err error) {
	s.log.Error("storage", "err", err)
	if errors.Is(err, store.ErrNoSpace) {
		writeError(w, http.StatusInsufficientStorage, "storage_full")
		return
	}
	writeError(w, http.StatusInternalServerError, "storage_error")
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
		Raw:        body,
		ReceivedAt: s.now().Unix(),
	}

	encoded, err := json.Marshal(report)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "encode_error")
		return
	}
	blob := store.Blob{Data: encoded, ContentType: "application/json"}
	if err := s.blobs.Create(r.Context(), store.KindDesync, id, blob); err != nil {
		s.writeStoreError(w, err)
		return
	}

	s.mu.Lock()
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

// writeRetry writes an error with a Retry-After header in whole seconds.
func writeRetry(w http.ResponseWriter, status int, code string, wait time.Duration) {
	seconds := max(1, int(math.Ceil(wait.Seconds())))
	w.Header().Set("Retry-After", strconv.Itoa(seconds))
	writeError(w, status, code)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}
