// Package wsserver is the WebSocket transport around relay.Room. It owns
// sockets, goroutines and timers; all match rules live in internal/relay.
package wsserver

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

const (
	defaultMaxBinaryBytes = 64 << 10
	defaultMaxTextBytes   = 4 << 20 // fits base64-encoded 2 MiB snapshotUpload frames
	defaultEmptyGrace     = 30 * time.Second
)

// Options configure the transport.
type Options struct {
	Room             relay.Config  // template for new rooms (Seed is randomised per match)
	OriginPatterns   []string      // passed to websocket.AcceptOptions
	HelloTimeout     time.Duration // max wait for the hello frame
	PingInterval     time.Duration // relay -> client RTT probes
	SendQueue        int           // per-connection outbound buffer (frames)
	MaxFrameBytes    int64
	Logger           *slog.Logger
	TokenVerifier    func(token, matchID string) (playerSlot int, ok bool) // optional; return slot >= 0 to pin resume to that slot, < 0 for any slot
	EmptyGracePeriod time.Duration                                         // keep empty matches alive for reconnect (default 30s; < 0 removes immediately)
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
	if o.EmptyGracePeriod == 0 {
		o.EmptyGracePeriod = defaultEmptyGrace
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	return o
}

// Server routes /ws?match=ID connections into matches.
type Server struct {
	opts    Options
	log     *slog.Logger
	mu      sync.Mutex
	matches map[string]*match
	closed  bool
}

// New creates a Server.
func New(opts Options) *Server {
	opts = opts.withDefaults()
	return &Server{opts: opts, log: opts.Logger, matches: map[string]*match{}}
}

type outFrame struct {
	typ  websocket.MessageType
	data []byte
}

type conn struct {
	id     relay.PlayerID
	ws     *websocket.Conn
	out    chan outFrame
	cancel context.CancelFunc
	once   sync.Once
}

// send enqueues without blocking; a full queue means a stalled client, which
// is dropped rather than allowed to block the turn loop for everyone.
func (c *conn) send(f outFrame) {
	select {
	case c.out <- f:
	default:
		c.close(websocket.StatusPolicyViolation, "send queue overflow")
	}
}

func (c *conn) close(code websocket.StatusCode, reason string) {
	c.once.Do(func() {
		c.cancel()
		go func() { _ = c.ws.Close(code, reason) }()
	})
}

type pingKey struct {
	player relay.PlayerID
	nonce  uint32
}

// Lock order: match.dispatchMu -> Server.mu -> match.mu -> relay.Room.mu.
type match struct {
	srv        *Server
	room       *relay.Room
	log        *slog.Logger
	dispatchMu sync.Mutex // serializes Tick dispatch against Rejoin catch-up attachment
	mu         sync.Mutex
	conns      map[relay.PlayerID]*conn
	pings      map[pingKey]time.Time
	nonce      uint32
	joining    int
	emptyTimer *time.Timer
	stop       chan struct{}
	once       sync.Once
}

func (s *Server) acquireMatchForJoin(id string) (*match, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("server shutting down")
	}
	m, ok := s.matches[id]
	if !ok {
		cfg := s.opts.Room
		var seed [4]byte
		_, _ = rand.Read(seed[:])
		cfg.Seed = binary.LittleEndian.Uint32(seed[:])
		m = &match{
			srv:   s,
			room:  relay.NewRoom(id, cfg, relay.SystemClock{}),
			log:   s.log.With("match", id),
			conns: map[relay.PlayerID]*conn{},
			pings: map[pingKey]time.Time{},
			stop:  make(chan struct{}),
		}
		s.matches[id] = m
	}
	m.mu.Lock()
	m.joining++
	if m.emptyTimer != nil {
		m.emptyTimer.Stop()
		m.emptyTimer = nil
	}
	m.mu.Unlock()
	return m, nil
}

func (s *Server) acquireMatchForResume(id string) (*match, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, false
	}
	m, ok := s.matches[id]
	if !ok {
		return nil, false
	}
	m.mu.Lock()
	m.joining++
	if m.emptyTimer != nil {
		m.emptyTimer.Stop()
		m.emptyTimer = nil
	}
	m.mu.Unlock()
	return m, true
}

// scheduleEmptyLocked must be called with s.mu and m.mu held. It returns true
// if the match was removed immediately and m.shutdown() must run after unlock.
func (s *Server) scheduleEmptyLocked(id string, m *match) bool {
	if len(m.conns) != 0 || m.joining != 0 || s.matches[id] != m {
		return false
	}
	if s.closed || s.opts.EmptyGracePeriod < 0 {
		if m.emptyTimer != nil {
			m.emptyTimer.Stop()
			m.emptyTimer = nil
		}
		delete(s.matches, id)
		return true
	}
	if m.emptyTimer != nil {
		m.emptyTimer.Stop()
	}
	m.emptyTimer = time.AfterFunc(s.opts.EmptyGracePeriod, func() {
		s.removeMatchIfEmpty(id, m)
	})
	return false
}

func (s *Server) releaseJoining(id string, m *match) {
	s.mu.Lock()
	m.mu.Lock()
	m.joining--
	removeNow := s.scheduleEmptyLocked(id, m)
	m.mu.Unlock()
	s.mu.Unlock()
	if removeNow {
		m.shutdown()
	}
}

func (s *Server) removeMatchIfEmpty(id string, m *match) {
	s.mu.Lock()
	if s.matches[id] != m {
		s.mu.Unlock()
		return
	}
	m.mu.Lock()
	m.emptyTimer = nil
	if len(m.conns) > 0 || m.joining > 0 {
		m.mu.Unlock()
		s.mu.Unlock()
		return
	}
	delete(s.matches, id)
	m.mu.Unlock()
	s.mu.Unlock()
	m.shutdown()
}

// Close disconnects every client with StatusGoingAway (graceful shutdown).
func (s *Server) Close() {
	s.mu.Lock()
	s.closed = true
	ms := make([]*match, 0, len(s.matches))
	for _, m := range s.matches {
		m.mu.Lock()
		if m.emptyTimer != nil {
			m.emptyTimer.Stop()
			m.emptyTimer = nil
		}
		m.mu.Unlock()
		ms = append(ms, m)
	}
	s.matches = map[string]*match{}
	s.mu.Unlock()
	for _, m := range ms {
		m.mu.Lock()
		for _, c := range m.conns {
			c.close(websocket.StatusGoingAway, "server shutting down")
		}
		m.mu.Unlock()
		m.shutdown()
	}
}

// MatchCount returns the number of live matches.
func (s *Server) MatchCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.matches)
}

// ServeHTTP handles /ws?match=ID.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	matchID := r.URL.Query().Get("match")
	if matchID == "" || len(matchID) > 64 {
		http.Error(w, "missing or invalid match id", http.StatusBadRequest)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: s.opts.OriginPatterns})
	if err != nil {
		s.log.Debug("accept failed", "err", err)
		return
	}
	ws.SetReadLimit(s.opts.MaxFrameBytes)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	s.handle(ctx, cancel, ws, matchID)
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

func (s *Server) handle(ctx context.Context, cancel context.CancelFunc, ws *websocket.Conn, matchID string) {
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
	if hello.MatchID != "" && hello.MatchID != matchID {
		s.reject(ctx, ws, protocol.RejectMatchNotFound)
		return
	}
	if s.opts.TokenVerifier != nil {
		slot, ok := s.opts.TokenVerifier(hello.Token, matchID)
		if !ok || (hello.Resume && slot >= 0 && int(hello.PlayerID) != slot) {
			s.reject(ctx, ws, protocol.RejectBadToken)
			return
		}
	}

	var m *match
	var c *conn
	if hello.Resume {
		var ok bool
		m, ok = s.acquireMatchForResume(matchID)
		if !ok {
			s.reject(ctx, ws, protocol.RejectMatchNotFound)
			return
		}
		c, err = m.attachResume(cancel, ws, hello)
		if err != nil {
			s.releaseJoining(matchID, m)
			var reason protocol.RejectReason
			if !errors.As(err, &reason) {
				reason = protocol.RejectMatchNotFound
			}
			m.log.Info("resume rejected", "reason", reason, "player", hello.PlayerID, "client", hello.ClientBuild)
			s.reject(ctx, ws, reason)
			return
		}
		m.log.Info("player resumed", "player", c.id, "client", hello.ClientBuild)
		go m.writer(ctx, c)
	} else {
		m, err = s.acquireMatchForJoin(matchID)
		if err != nil {
			_ = ws.Close(websocket.StatusGoingAway, "shutting down")
			return
		}
		welcome, evs, err := m.room.Join(hello)
		if err != nil {
			s.releaseJoining(matchID, m)
			var reason protocol.RejectReason
			if !errors.As(err, &reason) {
				reason = protocol.RejectMatchFull
			}
			m.log.Info("handshake rejected", "reason", reason, "client", hello.ClientBuild)
			s.reject(ctx, ws, reason)
			return
		}
		c = &conn{id: relay.PlayerID(welcome.PlayerID), ws: ws, out: make(chan outFrame, s.opts.SendQueue), cancel: cancel}
		if err := writeJSON(ctx, ws, welcome); err != nil {
			m.room.Disconnect(c.id)
			s.releaseJoining(matchID, m)
			return
		}
		s.mu.Lock()
		m.mu.Lock()
		m.joining--
		if s.matches[matchID] != m {
			m.mu.Unlock()
			s.mu.Unlock()
			m.room.Disconnect(c.id)
			_ = ws.Close(websocket.StatusGoingAway, "match closed")
			return
		}
		m.conns[c.id] = c
		m.mu.Unlock()
		s.mu.Unlock()
		m.log.Info("player joined", "player", c.id, "client", hello.ClientBuild)
		go m.writer(ctx, c)
		m.dispatch(evs)
	}

	m.reader(ctx, c)
	s.handleDisconnect(matchID, m, c)
}

func (m *match) attachResume(cancel context.CancelFunc, ws *websocket.Conn, hello protocol.Hello) (*conn, error) {
	m.dispatchMu.Lock()
	defer m.dispatchMu.Unlock()

	welcome, snap, turns, err := m.room.Rejoin(hello)
	if err != nil {
		return nil, err
	}
	currentTurn := m.room.NextTurn()

	frames := make([]outFrame, 0, 2+len(turns))
	wb, err := json.Marshal(welcome)
	if err != nil {
		return nil, err
	}
	frames = append(frames, outFrame{websocket.MessageText, wb})
	if snap != nil {
		sb, err := json.Marshal(protocol.ResumeSnapshot{
			Type:        "resumeSnapshot",
			Tick:        snap.Tick,
			Hash:        snap.Hash,
			DataBase64:  base64.StdEncoding.EncodeToString(snap.Data),
			CurrentTurn: currentTurn,
		})
		if err != nil {
			return nil, err
		}
		frames = append(frames, outFrame{websocket.MessageText, sb})
	}
	for _, tr := range turns {
		tb, err := tr.Encode()
		if err != nil {
			return nil, err
		}
		frames = append(frames, outFrame{websocket.MessageBinary, tb})
	}

	c := &conn{
		id:     relay.PlayerID(welcome.PlayerID),
		ws:     ws,
		out:    make(chan outFrame, m.srv.opts.SendQueue+len(frames)),
		cancel: cancel,
	}
	for _, f := range frames {
		c.out <- f
	}

	m.srv.mu.Lock()
	m.mu.Lock()
	if m.srv.matches[m.room.ID()] != m {
		m.mu.Unlock()
		m.srv.mu.Unlock()
		return nil, protocol.RejectMatchNotFound
	}
	m.joining--
	old := m.conns[c.id]
	m.conns[c.id] = c
	m.mu.Unlock()
	m.srv.mu.Unlock()
	if old != nil {
		old.close(websocket.StatusGoingAway, "replaced by resume")
	}
	return c, nil
}

func (s *Server) handleDisconnect(matchID string, m *match, c *conn) {
	c.close(websocket.StatusNormalClosure, "")
	m.dispatchMu.Lock()
	s.mu.Lock()
	m.mu.Lock()
	if m.conns[c.id] == c {
		delete(m.conns, c.id)
		m.room.Disconnect(c.id)
	}
	removeNow := s.scheduleEmptyLocked(matchID, m)
	m.mu.Unlock()
	s.mu.Unlock()
	m.dispatchMu.Unlock()
	m.log.Info("player disconnected", "player", c.id)
	if removeNow {
		m.shutdown()
	}
}

func (m *match) writer(ctx context.Context, c *conn) {
	for {
		select {
		case <-ctx.Done():
			return
		case f := <-c.out:
			wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := c.ws.Write(wctx, f.typ, f.data)
			cancel()
			if err != nil {
				c.close(websocket.StatusInternalError, "write failed")
				return
			}
		}
	}
}

func isValidQuickPingKind(kind string) bool {
	switch kind {
	case "attack", "defend", "terraform", "omw", "danger":
		return true
	default:
		return false
	}
}

func (m *match) handleText(c *conn, data []byte) {
	var env struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(data, &env); err != nil {
		m.log.Debug("bad json frame", "player", c.id, "err", err)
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
		m.broadcastJSON(qp)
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
	case "caughtUp":
		var cu protocol.CaughtUp
		if err := json.Unmarshal(data, &cu); err != nil {
			m.log.Debug("bad caughtUp", "player", c.id, "err", err)
			return
		}
		if err := m.room.MarkCaughtUp(c.id, cu.Tick, cu.Hash); err != nil {
			m.log.Debug("caughtUp rejected", "player", c.id, "tick", cu.Tick, "err", err)
		}
	default:
		m.log.Debug("unexpected json message", "player", c.id, "type", env.Type)
	}
}

func (m *match) reader(ctx context.Context, c *conn) {
	for {
		typ, data, err := c.ws.Read(ctx)
		if err != nil {
			return
		}
		m.room.Touch(c.id)
		if typ != websocket.MessageBinary {
			if typ == websocket.MessageText {
				m.handleText(c, data)
			}
			continue
		}
		if len(data) > defaultMaxBinaryBytes {
			m.log.Debug("binary frame too large", "player", c.id, "bytes", len(data))
			continue
		}
		msg, err := protocol.Decode(data)
		if err != nil {
			m.log.Debug("bad frame", "player", c.id, "err", err)
			continue
		}
		switch v := msg.(type) {
		case protocol.Submit:
			if _, err := m.room.Submit(c.id, v); err != nil {
				m.log.Debug("submit rejected", "player", c.id, "err", err)
			}
		case protocol.Hash:
			evs, err := m.room.ReportHash(c.id, v)
			if err != nil {
				m.log.Debug("hash rejected", "player", c.id, "err", err)
			}
			m.dispatch(evs)
		case protocol.Ping:
			c.send(outFrame{websocket.MessageBinary, protocol.Pong(v).Encode()})
		case protocol.Pong:
			m.mu.Lock()
			key := pingKey{c.id, v.Nonce}
			sent, ok := m.pings[key]
			delete(m.pings, key)
			m.mu.Unlock()
			if ok {
				m.room.ObserveRTT(c.id, time.Since(sent))
			}
		default:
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

func (m *match) broadcastJSON(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		m.log.Error("marshal", "err", err)
		return
	}
	m.broadcast(outFrame{websocket.MessageText, b})
}

func (m *match) sendJSONTo(id relay.PlayerID, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		m.log.Error("marshal", "err", err)
		return
	}
	m.mu.Lock()
	c := m.conns[id]
	m.mu.Unlock()
	if c != nil {
		c.send(outFrame{websocket.MessageText, b})
	}
}

// dispatch converts room events into frames. Order is preserved: system
// commands travel in-TURN before player commands for the same tick.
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
			go m.loop()
		case relay.TurnEvent:
			b, err := v.Turn.Encode()
			if err != nil {
				m.log.Error("encode turn", "err", err)
				continue
			}
			m.broadcast(outFrame{websocket.MessageBinary, b})
		case relay.InputDelayEvent:
			m.broadcastJSON(protocol.InputDelay{Type: "inputDelay", Ticks: v.Ticks})
		case relay.TakeoverEvent:
			// AI takeover travels in-TURN as KindPlayerControl (ADR-0010 §4).
			m.log.Warn("ai takeover", "player", v.Player, "tick", v.Tick, "reason", v.Reason)
		case relay.SnapshotRequestEvent:
			m.sendJSONTo(v.Player, protocol.SnapshotRequest{Type: "snapshotRequest", Tick: v.Tick})
		case relay.DesyncEvent:
			m.log.Error("desync", "tick", v.Tick, "hashes", v.Hashes)
			m.broadcastJSON(protocol.Desync{Type: "desync", Tick: v.Tick, Hashes: v.Hashes})
		}
	}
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
			m.broadcast(outFrame{websocket.MessageBinary, protocol.Ping{Nonce: n}.Encode()})
		}
	}
}

func (m *match) shutdown() { m.once.Do(func() { close(m.stop) }) }
