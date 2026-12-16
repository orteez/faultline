// Package wsserver is the WebSocket transport around relay.Room. It owns
// sockets, goroutines and timers; all match rules live in internal/relay.
package wsserver

import (
	"context"
	"crypto/rand"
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

// Options configure the transport.
type Options struct {
	Room           relay.Config  // template for new rooms (Seed is randomised per match)
	OriginPatterns []string      // passed to websocket.AcceptOptions
	HelloTimeout   time.Duration // max wait for the hello frame
	PingInterval   time.Duration // relay -> client RTT probes
	SendQueue      int           // per-connection outbound buffer (frames)
	MaxFrameBytes  int64
	Logger         *slog.Logger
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
		o.MaxFrameBytes = 64 << 10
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

type match struct {
	srv   *Server
	room  *relay.Room
	log   *slog.Logger
	mu    sync.Mutex
	conns map[relay.PlayerID]*conn
	pings map[pingKey]time.Time
	nonce uint32
	stop  chan struct{}
	once  sync.Once
}

func (s *Server) getMatch(id string) (*match, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("server shutting down")
	}
	if m, ok := s.matches[id]; ok {
		return m, nil
	}
	cfg := s.opts.Room
	var seed [4]byte
	_, _ = rand.Read(seed[:])
	cfg.Seed = binary.LittleEndian.Uint32(seed[:])
	m := &match{
		srv:   s,
		room:  relay.NewRoom(id, cfg, relay.SystemClock{}),
		log:   s.log.With("match", id),
		conns: map[relay.PlayerID]*conn{},
		pings: map[pingKey]time.Time{},
		stop:  make(chan struct{}),
	}
	s.matches[id] = m
	return m, nil
}

func (s *Server) removeMatch(id string, m *match) {
	s.mu.Lock()
	if s.matches[id] == m {
		delete(s.matches, id)
	}
	s.mu.Unlock()
	m.shutdown()
}

// Close disconnects every client with StatusGoingAway (graceful shutdown).
func (s *Server) Close() {
	s.mu.Lock()
	s.closed = true
	ms := make([]*match, 0, len(s.matches))
	for _, m := range s.matches {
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
	// TODO(api): validate hello.Token against cmd/api once guest accounts land.
	m, err := s.getMatch(matchID)
	if err != nil {
		_ = ws.Close(websocket.StatusGoingAway, "shutting down")
		return
	}
	welcome, evs, err := m.room.Join(hello)
	if err != nil {
		var reason protocol.RejectReason
		if !errors.As(err, &reason) {
			reason = protocol.RejectMatchFull
		}
		m.log.Info("handshake rejected", "reason", reason, "client", hello.ClientBuild)
		s.reject(ctx, ws, reason)
		return
	}
	c := &conn{id: relay.PlayerID(welcome.PlayerID), ws: ws, out: make(chan outFrame, s.opts.SendQueue), cancel: cancel}
	if err := writeJSON(ctx, ws, welcome); err != nil {
		m.room.Disconnect(c.id)
		return
	}
	m.mu.Lock()
	m.conns[c.id] = c
	m.mu.Unlock()
	m.log.Info("player joined", "player", c.id, "client", hello.ClientBuild)

	go m.writer(ctx, c)
	m.dispatch(evs)
	m.reader(ctx, c)

	m.room.Disconnect(c.id)
	c.close(websocket.StatusNormalClosure, "")
	m.mu.Lock()
	delete(m.conns, c.id)
	empty := len(m.conns) == 0
	m.mu.Unlock()
	m.log.Info("player disconnected", "player", c.id)
	if empty {
		// TODO(reconnect): keep the room for a grace period so players can
		// resume via snapshot + fast-forward.
		s.removeMatch(matchID, m)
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

func (m *match) reader(ctx context.Context, c *conn) {
	for {
		typ, data, err := c.ws.Read(ctx)
		if err != nil {
			return
		}
		m.room.Touch(c.id)
		if typ != websocket.MessageBinary {
			continue // TODO(chat): relay-defined JSON messages (chat, ready, ...)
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

// dispatch converts room events into frames. Order is preserved: a takeover
// is queued before the TURN it applies to.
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
			m.log.Warn("ai takeover", "player", v.Player, "tick", v.Tick, "reason", v.Reason)
			m.broadcastJSON(protocol.Takeover{Type: "takeover", PlayerID: uint8(v.Player), Tick: v.Tick, Reason: v.Reason})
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
			m.dispatch(m.room.Tick())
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
