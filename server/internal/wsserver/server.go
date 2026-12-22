// Package wsserver is the WebSocket transport around relay.Room. It owns
// sockets, goroutines and timers; all match rules live in internal/relay.
package wsserver

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"crypto/rand"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
	"github.com/orteez/faultline/server/internal/replay"
)

const (
	defaultMaxBinaryBytes      = 64 << 10
	defaultMaxTextBytes        = 4 << 20 // fits base64-encoded 2 MiB snapshotUpload frames
	defaultSpectatorDelayTicks = 600     // 30 s at 20 Hz (ADR-0014 §5)
	defaultMaxSpectators       = 50
	defaultEndLinger           = 60 * time.Second
	// tombstoneTTL outlives any ticket, so a claimed slot cannot be claimed
	// again after its room is released.
	tombstoneTTL = 2 * auth.TicketTTL
)

// MetricsSnapshot is a point-in-time view of relay counters and gauges.
type MetricsSnapshot struct {
	MatchesActive       int
	PlayersConnected    int
	SpectatorsConnected int
	TurnsBroadcast      uint64
	DesyncsTotal        uint64
	RejectedHashes      uint64
	ShortCheckpoints    uint64
	RoomsForming        int
	RoomsRunning        int
	RoomsEnded          int
	Endings             map[string]uint64 // by end reason
}

// Options configure the transport.
type Options struct {
	Room           relay.Config // template for new rooms (Seed is randomised per match)
	OriginPatterns []string     // passed to websocket.AcceptOptions
	HelloTimeout   time.Duration
	PingInterval   time.Duration // relay -> client RTT probes
	SendQueue      int           // per-connection outbound buffer (messages)
	MaxFrameBytes  int64
	Logger         *slog.Logger
	// Tickets verifies match tickets. Nil runs an unverified development relay
	// (ADR-0028 §6): anyone may join and the first joiner's descriptor is used.
	Tickets             *auth.TicketVerifier
	EmptyGracePeriod    time.Duration // end a room with no human connected (0 -> 30 s; < 0 at once)
	EndLinger           time.Duration // sockets stay open after matchEnd (0 -> 60 s; < 0 none)
	SpectatorDelayTicks int           // delayed turn delivery for spectators (0 -> 600; < 0 -> none)
	MaxSpectators       int           // per match (default 50)
	// OnMatchEnd runs once per ended room, before it is released. It should
	// only persist the record.
	OnMatchEnd func(replay.Record)
}

func (o Options) withDefaults() Options {
	if o.HelloTimeout <= 0 {
		o.HelloTimeout = 5 * time.Second
	}
	if o.PingInterval <= 0 {
		o.PingInterval = time.Second
	}
	if o.SendQueue <= 0 {
		o.SendQueue = 256 // ~12 s of turns
	}
	if o.MaxFrameBytes <= 0 {
		o.MaxFrameBytes = defaultMaxTextBytes
	}
	if o.EmptyGracePeriod != 0 {
		o.Room.AbandonTimeout = o.EmptyGracePeriod
	}
	if o.EndLinger == 0 {
		o.EndLinger = defaultEndLinger
	}
	if o.SpectatorDelayTicks == 0 {
		o.SpectatorDelayTicks = defaultSpectatorDelayTicks
	} else if o.SpectatorDelayTicks < 0 {
		o.SpectatorDelayTicks = 0
	}
	if o.MaxSpectators <= 0 {
		o.MaxSpectators = defaultMaxSpectators
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	return o
}

// Server routes /ws?match=ID connections into matches.
type Server struct {
	opts           Options
	log            *slog.Logger
	turnsBroadcast atomic.Uint64
	desyncsTotal   atomic.Uint64

	mu         sync.Mutex
	matches    map[string]*match
	tombstones map[string]time.Time // released verified match ids -> forget at
	closed     bool
	draining   bool
	endings    map[string]uint64
	released   relay.Stats
}

// New creates a Server.
func New(opts Options) *Server {
	opts = opts.withDefaults()
	return &Server{
		opts: opts, log: opts.Logger,
		matches: map[string]*match{}, tombstones: map[string]time.Time{}, endings: map[string]uint64{},
	}
}

type outFrame struct {
	typ  websocket.MessageType
	data []byte
}

// outItem is one queue entry: frames written in order, then an optional close.
type outItem struct {
	frames []outFrame
	close  websocket.StatusCode // 0 keeps the socket open
	reason string
}

type conn struct {
	id        relay.PlayerID
	spectator bool
	ws        *websocket.Conn
	out       chan outItem
	cancel    context.CancelFunc
	once      sync.Once
	confirmed bool    // reader goroutine only
	limits    limiter // reader goroutine only
	sentSnap  uint32  // spectators; guarded by match.dispatchMu
}

func (s *Server) newConn(ws *websocket.Conn, cancel context.CancelFunc, id relay.PlayerID) *conn {
	return &conn{id: id, ws: ws, out: make(chan outItem, s.opts.SendQueue), cancel: cancel}
}

// enqueue never blocks; a full queue means a stalled client, which is dropped
// rather than allowed to block the turn loop for everyone.
func (c *conn) enqueue(it outItem) {
	select {
	case c.out <- it:
	default:
		c.close(websocket.StatusPolicyViolation, "send queue overflow")
	}
}

func (c *conn) send(f ...outFrame) { c.enqueue(outItem{frames: f}) }

// sendDroppable queues a frame nothing depends on (a ping) only while the
// queue is less than half full, so pings can never get a client disconnected.
func (c *conn) sendDroppable(f outFrame) {
	if len(c.out) < cap(c.out)/2 {
		c.send(f)
	}
}

// finish writes f, then closes the socket.
func (c *conn) finish(code websocket.StatusCode, reason string, f ...outFrame) {
	c.enqueue(outItem{frames: f, close: code, reason: reason})
}

func (c *conn) close(code websocket.StatusCode, reason string) {
	c.once.Do(func() {
		go func() {
			_ = c.ws.Close(code, reason)
			c.cancel()
		}()
	})
}

func (c *conn) writer(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case it := <-c.out:
			for _, f := range it.frames {
				wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
				err := c.ws.Write(wctx, f.typ, f.data)
				cancel()
				if err != nil {
					c.close(websocket.StatusInternalError, "write failed")
					return
				}
			}
			if it.close != 0 {
				c.close(it.close, it.reason)
				return
			}
		}
	}
}

func textFrame(v any) (outFrame, error) {
	b, err := json.Marshal(v)
	return outFrame{websocket.MessageText, b}, err
}

type pingKey struct {
	player relay.PlayerID
	nonce  uint32
}

// Lock order: match.dispatchMu -> Server.mu -> match.mu -> relay.Room.mu.
type match struct {
	srv  *Server
	room *relay.Room
	log  *slog.Logger
	// dispatchMu serializes every room call that yields events with their
	// delivery, and with attaching a catch-up to a connection.
	dispatchMu sync.Mutex
	releaseAt  time.Time // guarded by dispatchMu; set once ended
	mu         sync.Mutex
	conns      map[relay.PlayerID]*conn
	spectators map[*conn]struct{}
	pings      map[pingKey]time.Time
	nonce      uint32
	joining    int // guarded by Server.mu
	stop       chan struct{}
}

// acquire returns the match, creating it from desc (nil: a stand-in for
// players). The caller must call done.
func (s *Server) acquire(id string, desc *protocol.MatchDescriptor, players int) (*match, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, protocol.RejectServerDraining
	}
	verified := s.opts.Tickets != nil
	m, ok := s.matches[id]
	if !ok {
		if s.tombstonedLocked(id) {
			return nil, protocol.RejectMatchEnded
		}
		if s.draining {
			return nil, protocol.RejectServerDraining
		}
		cfg := s.opts.Room
		if players > 0 {
			cfg.Players = players
		}
		cfg.Descriptor, cfg.Verified = desc, verified
		var seed [4]byte
		_, _ = rand.Read(seed[:])
		cfg.Seed = binary.LittleEndian.Uint32(seed[:])
		m = &match{
			srv:        s,
			room:       relay.NewRoom(id, cfg, relay.SystemClock{}),
			log:        s.log.With("match", id),
			conns:      map[relay.PlayerID]*conn{},
			spectators: map[*conn]struct{}{},
			pings:      map[pingKey]time.Time{},
			stop:       make(chan struct{}),
		}
		s.matches[id] = m
		go m.loop()
	} else if verified && desc != nil {
		if h, err := desc.Hash(); err != nil || h != m.room.DescriptorHash() {
			return nil, protocol.RejectSetupMismatch
		}
	}
	m.joining++
	return m, nil
}

func (s *Server) tombstonedLocked(id string) bool {
	until, ok := s.tombstones[id]
	if ok && time.Now().After(until) {
		delete(s.tombstones, id)
		ok = false
	}
	return ok
}

// lookup finds an existing match; the caller must call done on success.
func (s *Server) lookup(id string) (*match, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if m, ok := s.matches[id]; ok && !s.closed {
		m.joining++
		return m, nil
	}
	if s.tombstonedLocked(id) {
		return nil, protocol.RejectMatchEnded
	}
	return nil, protocol.RejectMatchNotFound
}

// done ends an acquire or lookup. A room nobody ever got into is dropped.
func (s *Server) done(m *match) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m.joining--
	if m.joining == 0 && !m.room.Claimed() && s.matches[m.room.ID()] == m {
		delete(s.matches, m.room.ID())
		close(m.stop)
	}
}

func (s *Server) alive(m *match) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.matches[m.room.ID()] == m
}

// releaseLocked drops an ended room once its linger passed or everyone left.
// Call with m.dispatchMu held.
func (m *match) releaseLocked(force bool) {
	if m.releaseAt.IsZero() {
		return
	}
	s := m.srv
	s.mu.Lock()
	defer s.mu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	if s.matches[m.room.ID()] != m {
		return
	}
	if !force && time.Now().Before(m.releaseAt) && (len(m.conns)+len(m.spectators)+m.joining) > 0 {
		return
	}
	delete(s.matches, m.room.ID())
	now := time.Now()
	for id, until := range s.tombstones {
		if now.After(until) {
			delete(s.tombstones, id)
		}
	}
	if m.room.Verified() {
		s.tombstones[m.room.ID()] = now.Add(tombstoneTTL)
	}
	st := m.room.Stats()
	s.released.RejectedHashes += st.RejectedHashes
	s.released.ShortCheckpoints += st.ShortCheckpoints
	for _, c := range m.conns {
		c.finish(websocket.StatusNormalClosure, "match ended")
	}
	for c := range m.spectators {
		c.finish(websocket.StatusNormalClosure, "match ended")
	}
	close(m.stop)
}

func (s *Server) snapshotMatches() []*match {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]*match, 0, len(s.matches))
	for _, m := range s.matches {
		out = append(out, m)
	}
	return out
}

// StartDraining refuses new rooms; running ones continue.
func (s *Server) StartDraining() {
	s.mu.Lock()
	s.draining = true
	s.mu.Unlock()
}

// Draining reports whether StartDraining was called.
func (s *Server) Draining() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.draining
}

// Drain waits for every room to end. When ctx is done first, the rest end as
// relay_shutdown. Every record has been handed to OnMatchEnd on return.
func (s *Server) Drain(ctx context.Context) {
	s.StartDraining()
	poll := time.NewTicker(50 * time.Millisecond)
	defer poll.Stop()
	for {
		live := false
		for _, m := range s.snapshotMatches() {
			// Taking dispatchMu waits for an in-flight OnMatchEnd.
			m.dispatchMu.Lock()
			live = live || m.room.Phase() != relay.PhaseEnded
			m.dispatchMu.Unlock()
		}
		if !live {
			return
		}
		select {
		case <-ctx.Done():
			s.endAll()
			return
		case <-poll.C:
		}
	}
}

func (s *Server) endAll() {
	for _, m := range s.snapshotMatches() {
		m.dispatchMu.Lock()
		m.dispatch(m.room.End(protocol.EndRelayShutdown))
		m.dispatchMu.Unlock()
	}
}

// Close ends every room as relay_shutdown and disconnects every client with
// StatusGoingAway.
func (s *Server) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	for _, m := range s.snapshotMatches() {
		m.dispatchMu.Lock()
		m.dispatch(m.room.End(protocol.EndRelayShutdown))
		m.mu.Lock()
		for _, c := range m.conns {
			c.finish(websocket.StatusGoingAway, "server shutting down")
		}
		for c := range m.spectators {
			c.finish(websocket.StatusGoingAway, "server shutting down")
		}
		m.mu.Unlock()
		m.releaseLocked(true)
		m.dispatchMu.Unlock()
	}
}

// MatchCount returns the number of live matches.
func (s *Server) MatchCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.matches)
}

// Metrics returns a point-in-time snapshot of relay metrics.
func (s *Server) Metrics() MetricsSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := MetricsSnapshot{
		MatchesActive:    len(s.matches),
		TurnsBroadcast:   s.turnsBroadcast.Load(),
		DesyncsTotal:     s.desyncsTotal.Load(),
		RejectedHashes:   s.released.RejectedHashes,
		ShortCheckpoints: s.released.ShortCheckpoints,
		Endings:          maps.Clone(s.endings),
	}
	for _, m := range s.matches {
		st := m.room.Stats()
		snap.RejectedHashes += st.RejectedHashes
		snap.ShortCheckpoints += st.ShortCheckpoints
		switch m.room.Phase() {
		case relay.PhaseForming:
			snap.RoomsForming++
		case relay.PhaseRunning:
			snap.RoomsRunning++
		default:
			snap.RoomsEnded++
		}
		m.mu.Lock()
		snap.PlayersConnected += len(m.conns)
		snap.SpectatorsConnected += len(m.spectators)
		m.mu.Unlock()
	}
	return snap
}

// ServeHTTP handles /ws?match=ID.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	matchID := r.URL.Query().Get("match")
	if matchID == "" || len(matchID) > 64 {
		http.Error(w, "missing or invalid match id", http.StatusBadRequest)
		return
	}
	var queryPlayers int
	switch r.URL.Query().Get("players") {
	case "2":
		queryPlayers = 2
	case "4":
		queryPlayers = 4
	case "6":
		queryPlayers = 6
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: s.opts.OriginPatterns})
	if err != nil {
		s.log.Debug("accept failed", "err", err)
		return
	}
	ws.SetReadLimit(s.opts.MaxFrameBytes)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	s.handle(ctx, cancel, ws, matchID, queryPlayers)
}

func writeJSON(ctx context.Context, ws *websocket.Conn, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return ws.Write(ctx, websocket.MessageText, b)
}

func (s *Server) reject(ctx context.Context, ws *websocket.Conn, reason protocol.RejectReason) {
	_ = writeJSON(ctx, ws, protocol.Reject{Type: "reject", Reason: reason})
	_ = ws.Close(websocket.StatusCode(protocol.CloseCode(reason)), string(reason))
}

func (s *Server) handle(ctx context.Context, cancel context.CancelFunc, ws *websocket.Conn, matchID string, queryPlayers int) {
	hctx, hcancel := context.WithTimeout(ctx, s.opts.HelloTimeout)
	typ, data, err := ws.Read(hctx)
	hcancel()
	if err != nil || typ != websocket.MessageText {
		_ = ws.Close(websocket.StatusPolicyViolation, "expected hello")
		return
	}
	var hello protocol.Hello
	if err := json.Unmarshal(data, &hello); err != nil || hello.Type != "hello" {
		_ = ws.Close(websocket.StatusPolicyViolation, "bad hello")
		return
	}
	m, c, err := s.attach(cancel, ws, matchID, queryPlayers, hello)
	if err != nil {
		var reason protocol.RejectReason
		if !errors.As(err, &reason) {
			s.log.Error("handshake", "match", matchID, "err", err)
			_ = ws.Close(websocket.StatusInternalError, "handshake failed")
			return
		}
		s.log.Info("handshake rejected", "match", matchID, "reason", reason, "resume", hello.Resume, "role", hello.Role, "client", hello.ClientBuild)
		s.reject(ctx, ws, reason)
		return
	}
	m.log.Info("connected", "player", c.id, "resume", hello.Resume, "spectator", c.spectator, "client", hello.ClientBuild)
	go c.writer(ctx)
	m.reader(ctx, c)
	m.detach(c)
}

// attach admits a connection with its opening frames already queued.
func (s *Server) attach(cancel context.CancelFunc, ws *websocket.Conn, matchID string, queryPlayers int, hello protocol.Hello) (*match, *conn, error) {
	if hello.MatchID != "" && hello.MatchID != matchID {
		return nil, nil, protocol.RejectMatchNotFound
	}
	if reason := protocol.CheckVersions(hello.Versions(), nil); reason != "" {
		return nil, nil, reason
	}
	spectator := hello.Role == "spectator"
	// A resume needs no ticket: the resume token names the slot (ADR-0028).
	resume := hello.Resume && !spectator

	var ticket auth.Ticket
	var desc *protocol.MatchDescriptor
	slot, players := relay.AnySlot, queryPlayers
	switch {
	case resume:
	case s.opts.Tickets != nil:
		var err error
		ticket, err = s.opts.Tickets.Verify(hello.Token, matchID)
		if err != nil || (ticket.Kind == auth.KindSpectate) != spectator {
			return nil, nil, protocol.RejectBadToken
		}
		desc, slot, players = &ticket.Descriptor, ticket.Slot, 0
	case !spectator && len(hello.Descriptor) > 0:
		d, err := protocol.ParseDescriptor(hello.Descriptor)
		if err != nil || d.MatchID != matchID {
			return nil, nil, protocol.RejectSetupMismatch
		}
		desc = &d
	}

	var m *match
	var err error
	if resume || spectator {
		m, err = s.lookup(matchID)
	} else {
		m, err = s.acquire(matchID, desc, players)
	}
	if err != nil {
		return nil, nil, err
	}
	defer s.done(m)
	m.dispatchMu.Lock()
	defer m.dispatchMu.Unlock()
	if !s.alive(m) {
		return nil, nil, protocol.RejectMatchNotFound
	}

	var c *conn
	var frames []outFrame
	switch {
	case spectator:
		if desc != nil {
			if h, err := desc.Hash(); err != nil || h != m.room.DescriptorHash() {
				return nil, nil, protocol.RejectSetupMismatch
			}
		}
		if reason := m.room.CheckVersions(hello.Versions()); reason != "" {
			return nil, nil, reason
		}
		cu, err := m.room.SpectatorCatchUp(uint32(s.opts.SpectatorDelayTicks), 0)
		if errors.Is(err, relay.ErrNotStarted) {
			return nil, nil, protocol.RejectMatchNotFound
		} else if err != nil {
			return nil, nil, err
		}
		if frames, err = catchUpFrames(cu, true); err != nil {
			return nil, nil, err
		}
		c = s.newConn(ws, cancel, relay.PlayerID(relay.SpectatorPlayerID))
		c.spectator = true
		c.sentSnap = snapshotTick(cu)
	case resume:
		cu, err := m.room.Rejoin(hello)
		if err != nil {
			return nil, nil, err
		}
		if frames, err = catchUpFrames(cu, true); err != nil {
			return nil, nil, err
		}
		c = s.newConn(ws, cancel, relay.PlayerID(cu.Welcome.PlayerID))
	default:
		welcome, err := m.room.Join(hello, slot)
		if err != nil {
			return nil, nil, err
		}
		f, err := textFrame(welcome)
		if err != nil {
			return nil, nil, err
		}
		frames = []outFrame{f}
		c = s.newConn(ws, cancel, relay.PlayerID(welcome.PlayerID))
	}
	c.send(frames...)

	m.mu.Lock()
	defer m.mu.Unlock()
	if spectator {
		if len(m.spectators) >= s.opts.MaxSpectators {
			return nil, nil, protocol.RejectMatchFull
		}
		m.spectators[c] = struct{}{}
		return m, c, nil
	}
	if old := m.conns[c.id]; old != nil {
		old.close(websocket.StatusGoingAway, "replaced by resume")
	}
	m.conns[c.id] = c
	return m, c, nil
}

func snapshotTick(cu relay.CatchUp) uint32 {
	if cu.Snapshot == nil {
		return 0
	}
	return cu.Snapshot.Tick
}

// marshalResumeState frames resumeState, sent even without a snapshot (ADR-0029).
func marshalResumeState(snap *relay.Snapshot, currentTurn uint32) ([]byte, error) {
	msg := protocol.ResumeState{Type: "resumeState", CurrentTurn: currentTurn}
	if snap != nil {
		msg.Tick, msg.Hash, msg.Data = snap.Tick, snap.Hash, snap.Data
	}
	return json.Marshal(msg)
}

func turnFrames(dst []outFrame, turns []protocol.Turn) ([]outFrame, error) {
	for _, t := range turns {
		b, err := t.Encode()
		if err != nil {
			return nil, err
		}
		dst = append(dst, outFrame{websocket.MessageBinary, b})
	}
	return dst, nil
}

func catchUpFrames(cu relay.CatchUp, welcome bool) ([]outFrame, error) {
	frames := make([]outFrame, 0, 2+len(cu.Turns))
	if welcome {
		f, err := textFrame(cu.Welcome)
		if err != nil {
			return nil, err
		}
		frames = append(frames, f)
	}
	b, err := marshalResumeState(cu.Snapshot, cu.CurrentTurn)
	if err != nil {
		return nil, err
	}
	return turnFrames(append(frames, outFrame{websocket.MessageText, b}), cu.Turns)
}

// detach removes a closed connection.
func (m *match) detach(c *conn) {
	c.close(websocket.StatusNormalClosure, "")
	m.dispatchMu.Lock()
	defer m.dispatchMu.Unlock()
	m.mu.Lock()
	current := !c.spectator && m.conns[c.id] == c
	if current {
		delete(m.conns, c.id)
	}
	delete(m.spectators, c)
	m.mu.Unlock()
	if current {
		m.dispatch(m.room.Disconnect(c.id))
	}
	m.releaseLocked(false)
	m.log.Info("disconnected", "player", c.id, "spectator", c.spectator)
}

func isValidQuickPingKind(kind string) bool {
	switch kind {
	case "attack", "defend", "terraform", "omw", "danger":
		return true
	default:
		return false
	}
}

// apply runs a room call that yields events and delivers them in order.
func (m *match) apply(c *conn, what string, fn func() ([]relay.Event, error)) {
	m.dispatchMu.Lock()
	defer m.dispatchMu.Unlock()
	evs, err := fn()
	if errors.Is(err, relay.ErrBadHashTick) {
		if c.limits.allow(classWarning) {
			m.log.Warn("hash rejected", "player", c.id, "err", err)
		}
	} else if err != nil {
		m.log.Debug(what+" rejected", "player", c.id, "err", err)
	}
	m.dispatch(evs)
}

func (m *match) handleText(c *conn, data []byte) {
	large := len(data) > largeTextBytes
	if large && !c.limits.allow(classSnapshot) || !large && !c.limits.allow(classText) {
		return
	}
	var env struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(data, &env); err != nil {
		if c.limits.allow(classBad) {
			m.log.Debug("bad json frame", "player", c.id, "err", err)
		}
		return
	}
	class := classBad
	switch env.Type {
	case "quickPing":
		class = classQuickPing
	case "snapshotUpload":
		class = classSnapshot
	case "caughtUp":
		class = classCaughtUp
	case "snapshotRejected":
		class = classSnapshotRejected
	case "matchResult":
		class = classResult
	}
	switch {
	case large && class != classSnapshot:
		return
	case !large && !c.limits.allow(class):
		return
	}
	switch env.Type {
	case "quickPing":
		var qp protocol.QuickPing
		if err := json.Unmarshal(data, &qp); err != nil {
			m.log.Debug("bad quickPing", "player", c.id, "err", err)
			return
		}
		if !isValidQuickPingKind(qp.Kind) {
			m.log.Debug("invalid quickPing kind", "player", c.id, "kind", qp.Kind)
			return
		}
		qp.Type = "quickPing"
		qp.PlayerID = uint8(c.id)
		qp.Tick = m.room.NextTurn()
		f, err := textFrame(qp)
		if err != nil {
			m.log.Error("marshal", "err", err)
			return
		}
		m.broadcastDroppable(f)
	case "snapshotUpload":
		var up protocol.SnapshotUpload
		if err := json.Unmarshal(data, &up); err != nil {
			m.log.Debug("bad snapshotUpload", "player", c.id, "err", err)
			return
		}
		raw, err := base64.StdEncoding.DecodeString(up.DataBase64)
		if err != nil {
			m.log.Debug("bad snapshotUpload base64", "player", c.id, "err", err)
			return
		}
		if err := m.room.StoreSnapshot(c.id, up.Tick, up.Hash, raw); err != nil {
			m.log.Debug("snapshot rejected", "player", c.id, "tick", up.Tick, "err", err)
		}
	case "caughtUp", "snapshotRejected", "matchResult":
		msg, err := protocol.ParseControl(data)
		if err != nil {
			m.log.Debug("bad control message", "player", c.id, "err", err)
			return
		}
		switch v := msg.(type) {
		case protocol.CaughtUp:
			if err := m.room.CaughtUp(c.id, v.Tick, v.Hash); err != nil {
				m.log.Debug("caughtUp rejected", "player", c.id, "tick", v.Tick, "err", err)
			}
		case protocol.SnapshotRejected:
			m.log.Warn("snapshot failed verification", "player", c.id, "tick", v.Tick)
			m.apply(c, "snapshotRejected", func() ([]relay.Event, error) { return m.room.RejectSnapshot(c.id, v.Tick, v.Hash) })
		case protocol.MatchResult:
			m.apply(c, "matchResult", func() ([]relay.Event, error) { return m.room.ReportResult(c.id, v) })
		}
	default:
		m.log.Debug("unexpected json message", "player", c.id, "type", env.Type)
	}
}

// spectatorText lets a spectator reject a snapshot; the ring keeps it (a
// spectator cannot take it from the players) and an older one is sent.
func (m *match) spectatorText(c *conn, data []byte) {
	if len(data) > largeTextBytes || !c.limits.allow(classSnapshotRejected) {
		return
	}
	msg, err := protocol.ParseControl(data)
	v, ok := msg.(protocol.SnapshotRejected)
	if err != nil || !ok {
		return
	}
	m.dispatchMu.Lock()
	defer m.dispatchMu.Unlock()
	if v.Tick == 0 || v.Tick != c.sentSnap {
		return
	}
	cu, err := m.room.SpectatorCatchUp(uint32(m.srv.opts.SpectatorDelayTicks), v.Tick)
	if err != nil {
		return
	}
	frames, err := catchUpFrames(cu, false)
	if err != nil {
		m.log.Error("encode catch-up", "err", err)
		return
	}
	c.sentSnap = snapshotTick(cu)
	c.send(frames...)
}

func (m *match) current(c *conn) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.conns[c.id] == c
}

func (m *match) reader(ctx context.Context, c *conn) {
	for {
		typ, data, err := c.ws.Read(ctx)
		if err != nil {
			return
		}
		if c.spectator {
			if typ == websocket.MessageText {
				m.spectatorText(c, data)
				continue
			}
			if len(data) > defaultMaxBinaryBytes {
				continue
			}
			if msg, err := protocol.Decode(data); err == nil {
				if ping, ok := msg.(protocol.Ping); ok && c.limits.allow(classPing) {
					c.sendDroppable(outFrame{websocket.MessageBinary, protocol.Pong(ping).Encode()})
				}
			}
			continue
		}
		if !m.current(c) {
			continue // superseded by a resume
		}
		if !c.confirmed {
			c.confirmed = true
			m.room.Confirm(c.id)
		}
		m.room.Touch(c.id)
		if typ != websocket.MessageBinary {
			m.handleText(c, data)
			continue
		}
		m.handleBinary(c, data)
	}
}

func (m *match) handleBinary(c *conn, data []byte) {
	var msg any
	err := errors.New("binary frame too large")
	if len(data) <= defaultMaxBinaryBytes {
		msg, err = protocol.Decode(data)
	}
	if err != nil {
		if c.limits.allow(classBad) {
			m.log.Debug("bad frame", "player", c.id, "bytes", len(data), "err", err)
		}
		return
	}
	switch v := msg.(type) {
	case protocol.Submit:
		if !c.limits.allow(classSubmit) {
			return
		}
		if _, err := m.room.Submit(c.id, v); err != nil {
			m.log.Debug("submit rejected", "player", c.id, "err", err)
		}
	case protocol.Hash:
		if c.limits.allow(classHash) {
			m.apply(c, "hash", func() ([]relay.Event, error) { return m.room.ReportHash(c.id, v) })
		}
	case protocol.Ping:
		if c.limits.allow(classPing) {
			c.sendDroppable(outFrame{websocket.MessageBinary, protocol.Pong(v).Encode()})
		}
	case protocol.Pong:
		if !c.limits.allow(classPong) {
			return
		}
		m.mu.Lock()
		key := pingKey{c.id, v.Nonce}
		sent, ok := m.pings[key]
		delete(m.pings, key)
		m.mu.Unlock()
		if ok {
			m.room.ObserveRTT(c.id, time.Since(sent))
		}
	default:
		if c.limits.allow(classBad) {
			m.log.Debug("unexpected message", "player", c.id, "type", data[0])
		}
	}
}

func (m *match) broadcast(f outFrame) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, c := range m.conns {
		c.send(f)
	}
}

func (m *match) broadcastDroppable(f outFrame) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, c := range m.conns {
		c.sendDroppable(f)
	}
}

func (m *match) broadcastSpectators(f ...outFrame) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for sc := range m.spectators {
		sc.send(f...)
	}
}

func (m *match) broadcastJSON(v any) {
	f, err := textFrame(v)
	if err != nil {
		m.log.Error("marshal", "err", err)
		return
	}
	m.broadcast(f)
}

func (m *match) sendTo(id relay.PlayerID, f ...outFrame) {
	m.mu.Lock()
	c := m.conns[id]
	m.mu.Unlock()
	if c != nil {
		c.send(f...)
	}
}

// dispatch converts room events into frames. Call with dispatchMu held.
func (m *match) dispatch(evs []relay.Event) {
	for _, e := range evs {
		switch v := e.(type) {
		case relay.StartEvent:
			ids := make([]int, len(v.Players))
			for i, p := range v.Players {
				ids[i] = int(p)
			}
			m.log.Info("match started", "players", ids)
			m.broadcastJSON(protocol.Start{Type: "start", StartTick: v.StartTick, Players: ids})
		case relay.TurnEvent:
			b, err := v.Turn.Encode()
			if err != nil {
				m.log.Error("encode turn", "err", err)
				continue
			}
			m.broadcast(outFrame{websocket.MessageBinary, b})
			m.srv.turnsBroadcast.Add(1)
			delay := uint32(m.srv.opts.SpectatorDelayTicks)
			if delay == 0 {
				m.broadcastSpectators(outFrame{websocket.MessageBinary, b})
			} else if v.Turn.Tick >= delay {
				if dt, ok := m.room.TurnAt(v.Turn.Tick - delay); ok {
					frames, err := turnFrames(nil, []protocol.Turn{dt})
					if err != nil {
						m.log.Error("encode delayed turn", "tick", dt.Tick, "err", err)
						continue
					}
					m.broadcastSpectators(frames...)
				}
			}
		case relay.InputDelayEvent:
			m.broadcastJSON(protocol.InputDelay{Type: "inputDelay", Ticks: v.Ticks})
		case relay.TakeoverEvent:
			// AI takeover travels in-TURN as KindPlayerControl (ADR-0010 §4).
			m.log.Warn("ai takeover", "player", v.Player, "tick", v.Tick, "reason", v.Reason)
		case relay.SnapshotRequestEvent:
			f, err := textFrame(protocol.SnapshotRequest{Type: "snapshotRequest", Tick: v.Tick})
			if err == nil {
				m.sendTo(v.Player, f)
			}
		case relay.BotHostEvent:
			m.log.Info("bot host", "player", v.Player, "slot", v.Slot, "bot", v.Bot)
			f, err := textFrame(protocol.BotHost{Type: "botHost", Slot: v.Slot, Bot: v.Bot})
			if err == nil {
				m.sendTo(v.Player, f)
			}
		case relay.BotHostEndEvent:
			f, err := textFrame(protocol.BotHostEnd{Type: "botHostEnd", Slot: v.Slot})
			if err == nil {
				m.sendTo(v.Player, f)
			}
		case relay.DesyncEvent:
			m.srv.desyncsTotal.Add(1)
			m.log.Error("desync", "tick", v.Tick, "hashes", v.Hashes)
			m.broadcastJSON(protocol.Desync{Type: "desync", Tick: v.Tick, Hashes: v.Hashes})
		case relay.ResyncEvent:
			frames, err := catchUpFrames(v.CatchUp, false)
			if err != nil {
				m.log.Error("encode resync", "err", err)
				continue
			}
			m.sendTo(v.Player, frames...)
		case relay.EndEvent:
			m.ended(v)
		}
	}
}

func (m *match) ended(v relay.EndEvent) {
	m.log.Info("match ended", "reason", v.Reason, "winnerTeam", v.WinnerTeam, "tick", v.Tick)
	m.srv.mu.Lock()
	m.srv.endings[v.Reason]++
	m.srv.mu.Unlock()
	if cb := m.srv.opts.OnMatchEnd; cb != nil {
		cb(m.room.Record())
	}
	m.releaseAt = time.Now().Add(max(m.srv.opts.EndLinger, 0))

	if v.SetupMismatch {
		f, err := textFrame(protocol.Reject{Type: "reject", Reason: protocol.RejectSetupMismatch})
		if err != nil {
			return
		}
		code := websocket.StatusCode(protocol.CloseCode(protocol.RejectSetupMismatch))
		m.mu.Lock()
		for _, c := range m.conns {
			c.finish(code, v.Reason, f)
		}
		for c := range m.spectators {
			c.finish(code, v.Reason, f)
		}
		m.mu.Unlock()
		return
	}
	end, err := textFrame(protocol.MatchEnd{Type: "matchEnd", Reason: v.Reason, WinnerTeam: v.WinnerTeam, Tick: v.Tick})
	if err != nil {
		m.log.Error("marshal", "err", err)
		return
	}
	m.broadcast(end)
	// Nothing is left to ghost: give spectators the delayed turns at once.
	var rest []outFrame
	delay, next := uint32(m.srv.opts.SpectatorDelayTicks), m.room.NextTurn()
	if delay > 0 {
		for t := next - min(delay, next); t < next; t++ {
			if turn, ok := m.room.TurnAt(t); ok {
				if rest, err = turnFrames(rest, []protocol.Turn{turn}); err != nil {
					m.log.Error("encode turn", "err", err)
					return
				}
			}
		}
	}
	m.broadcastSpectators(append(rest, end)...)
}

// loop drives the room at TickInterval and probes RTT at PingInterval.
func (m *match) loop() {
	tick := time.NewTicker(m.room.Config().TickInterval)
	ping := time.NewTicker(m.srv.opts.PingInterval)
	defer tick.Stop()
	defer ping.Stop()
	for {
		select {
		case <-m.stop:
			return
		case <-tick.C:
			m.dispatchMu.Lock()
			m.dispatch(m.room.Tick())
			m.releaseLocked(false)
			m.dispatchMu.Unlock()
		case now := <-ping.C:
			m.mu.Lock()
			m.nonce++
			n := m.nonce
			for id := range m.conns {
				m.pings[pingKey{id, n}] = now
			}
			for k, t := range m.pings { // forget unanswered probes
				if now.Sub(t) > 10*time.Second {
					delete(m.pings, k)
				}
			}
			m.mu.Unlock()
			m.broadcastDroppable(outFrame{websocket.MessageBinary, protocol.Ping{Nonce: n}.Encode()})
		}
	}
}
