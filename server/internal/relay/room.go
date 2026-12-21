// Package relay implements the server-ordered lockstep match room.
//
// Room is pure logic: no sockets, no goroutines, no timers. The transport
// (cmd/relay) feeds it inputs and calls Tick every TickInterval; Room returns
// Events describing what to send. Time comes from an injected Clock so tests
// drive it deterministically.
package relay

import (
	"errors"
	"fmt"
	"math"
	"slices"
	"sync"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

// PlayerID is the relay-assigned slot (0-based), written into every command.
type PlayerID uint8

// SpectatorPlayerID is the reserved playerId sent in Welcome frames to read-only spectators.
const SpectatorPlayerID uint8 = 0xFE

// Config tunes a Room. Zero values are replaced by DefaultConfig values.
type Config struct {
	Players            int           // players required before the match starts
	TickInterval       time.Duration // 50 ms = 20 Hz
	MinInputDelay      int           // ticks; floor of the adaptive delay (3)
	MaxInputDelay      int           // ticks; ceiling of the adaptive delay
	HashInterval       uint32        // checkpoint every N ticks (50)
	HashWindow         uint32        // ticks to wait for all hash reports before judging with what arrived
	SilenceTimeout     time.Duration // silent longer than this -> AI takeover (10 s)
	CommandsPerSecond  float64       // sustained per-player command rate
	CommandBurst       int           // token bucket size
	MaxCommandsPerTurn int           // per player per turn
	MaxFutureTicks     uint32        // reject targetTick further ahead than this
	MaxHistoryTurns    int           // emitted turns kept for reconnect fast-forward (24000)
	SnapshotInterval   uint32        // request snapshot every N turns (1200)
	Seed               uint32
}

// maxSnapshotBytes is the maximum accepted snapshot payload size (2 MiB).
const maxSnapshotBytes = protocol.MaxSnapshotBytes

// Snapshot is a cached simulation snapshot used to resume reconnecting players.
type Snapshot struct {
	Tick uint32
	Hash uint32
	Data []byte
}

// DefaultConfig returns production defaults (see docs/adr netcode ADR).
func DefaultConfig() Config {
	return Config{
		Players:            2,
		TickInterval:       50 * time.Millisecond,
		MinInputDelay:      3,
		MaxInputDelay:      12,
		HashInterval:       50,
		HashWindow:         200,
		SilenceTimeout:     10 * time.Second,
		CommandsPerSecond:  20, // 1200 APM sustained
		CommandBurst:       40,
		MaxCommandsPerTurn: 16,
		MaxFutureTicks:     40,
		MaxHistoryTurns:    24000,
		SnapshotInterval:   1200,
	}
}

func (c Config) withDefaults() Config {
	d := DefaultConfig()
	if c.Players <= 0 {
		c.Players = d.Players
	}
	if c.TickInterval <= 0 {
		c.TickInterval = d.TickInterval
	}
	if c.MinInputDelay <= 0 {
		c.MinInputDelay = d.MinInputDelay
	}
	if c.MaxInputDelay < c.MinInputDelay {
		c.MaxInputDelay = max(d.MaxInputDelay, c.MinInputDelay)
	}
	if c.HashInterval == 0 {
		c.HashInterval = d.HashInterval
	}
	if c.HashWindow == 0 {
		c.HashWindow = d.HashWindow
	}
	if c.SilenceTimeout <= 0 {
		c.SilenceTimeout = d.SilenceTimeout
	}
	if c.CommandsPerSecond <= 0 {
		c.CommandsPerSecond = d.CommandsPerSecond
	}
	if c.CommandBurst <= 0 {
		c.CommandBurst = d.CommandBurst
	}
	if c.MaxCommandsPerTurn <= 0 {
		c.MaxCommandsPerTurn = d.MaxCommandsPerTurn
	}
	if c.MaxFutureTicks == 0 {
		c.MaxFutureTicks = d.MaxFutureTicks
	}
	if c.MaxHistoryTurns <= 0 {
		c.MaxHistoryTurns = d.MaxHistoryTurns
	}
	if c.SnapshotInterval == 0 {
		c.SnapshotInterval = d.SnapshotInterval
	}
	return c
}

// Errors returned by Room methods.
var (
	ErrUnknownPlayer    = errors.New("relay: unknown player")
	ErrNotStarted       = errors.New("relay: match not started")
	ErrRateLimited      = errors.New("relay: command rate limit exceeded")
	ErrTooFarAhead      = errors.New("relay: targetTick too far ahead")
	ErrAIControlled     = errors.New("relay: player is AI-controlled")
	ErrBadHashTick      = errors.New("relay: hash tick is not a checkpoint or not yet simulated")
	ErrAlreadyStarted   = errors.New("relay: match already started")
	ErrTurnFull         = errors.New("relay: too many commands for one turn")
	ErrCommandTooLarge  = errors.New("relay: command body too large")
	ErrForbiddenCommand = errors.New("relay: forbidden command kind")
	ErrSnapshotInvalid  = errors.New("relay: invalid snapshot")
	ErrSnapshotConflict = errors.New("relay: snapshot hash conflicts with checkpoint")
)

// Event is something the transport must deliver. Target nil = broadcast.
type Event interface{ isEvent() }

// StartEvent: all players present; turns begin at StartTick.
type StartEvent struct {
	StartTick uint32
	Players   []PlayerID
}

// TurnEvent: broadcast this TURN (always emitted, possibly empty).
type TurnEvent struct{ Turn protocol.Turn }

// InputDelayEvent: adaptive input-delay hint changed.
type InputDelayEvent struct{ Ticks int }

// TakeoverEvent: Player is AI-controlled from Tick on. Emitted before the
// TurnEvent for Tick in the same Tick() batch so clients switch in lockstep.
type TakeoverEvent struct {
	Player PlayerID
	Tick   uint32
	Reason string
}

// DesyncEvent: state hashes disagree at Tick.
type DesyncEvent struct {
	Tick   uint32
	Hashes []protocol.PlayerHash // ordered by player id
}

// SnapshotRequestEvent asks one connected human player to upload a snapshot for Tick.
type SnapshotRequestEvent struct {
	Player PlayerID
	Tick   uint32
}

func (StartEvent) isEvent()           {}
func (TurnEvent) isEvent()            {}
func (InputDelayEvent) isEvent()      {}
func (TakeoverEvent) isEvent()        {}
func (DesyncEvent) isEvent()          {}
func (SnapshotRequestEvent) isEvent() {}

type player struct {
	id        PlayerID
	lastSeen  time.Time
	ai        bool
	connected bool
	bucket    *tokenBucket
	srtt      time.Duration // smoothed RTT (RFC 6298 style)
	rttvar    time.Duration
	hasRTT    bool
}

// Stats are cheap counters for logging/metrics.
type Stats struct {
	Turns        uint64
	Commands     uint64
	LateCommands uint64 // rescheduled because targetTick had already been sent
	RateLimited  uint64
	Desyncs      uint64
}

// Room is one match. All methods are safe for concurrent use.
type Room struct {
	mu          sync.Mutex
	id          string
	cfg         Config
	clock       Clock
	versions    *protocol.Versions // set by first joiner
	players     []*player
	started     bool
	nextTurn    uint32 // next TURN to broadcast
	pending     map[uint32][]protocol.Command
	perTurn     map[uint32][]int // per-player command counts for a pending turn
	hashes      map[uint32]map[PlayerID]uint32
	checkpoints map[uint32]uint32 // judged checkpoint hashes for snapshot validation
	history     []protocol.Turn   // bounded ring buffer of emitted turns
	histHead    int               // index of oldest turn once len(history) == MaxHistoryTurns
	snapshot    *Snapshot         // latest accepted snapshot (nil if none)
	lastSnapRR  int               // round-robin cursor for SnapshotRequestEvent
	delay       int
	lastDrop    uint32 // turn of last input-delay decrease (hysteresis)
	desynced    bool
	stats       Stats
}

// NewRoom creates an empty room.
func NewRoom(id string, cfg Config, clock Clock) *Room {
	cfg = cfg.withDefaults()
	return &Room{
		id:          id,
		cfg:         cfg,
		clock:       clock,
		pending:     map[uint32][]protocol.Command{},
		perTurn:     map[uint32][]int{},
		hashes:      map[uint32]map[PlayerID]uint32{},
		checkpoints: map[uint32]uint32{},
		delay:       cfg.MinInputDelay,
	}
}

// ID returns the match id.
func (r *Room) ID() string { return r.id }

// Config returns the effective configuration.
func (r *Room) Config() Config { return r.cfg }

// Join validates the handshake and assigns a slot. On rejection it returns
// the reason (also usable as an error). When the last expected player joins,
// the returned events contain a StartEvent.
func (r *Room) Join(h protocol.Hello) (protocol.Welcome, []Event, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if reason := protocol.CheckVersions(h.Versions(), r.versions); reason != "" {
		return protocol.Welcome{}, nil, reason
	}
	if r.started || len(r.players) >= r.cfg.Players {
		return protocol.Welcome{}, nil, protocol.RejectMatchFull
	}
	if r.versions == nil {
		v := h.Versions()
		r.versions = &v
	}
	now := r.clock.Now()
	p := &player{
		id:        PlayerID(len(r.players)),
		lastSeen:  now,
		connected: true,
		bucket:    newTokenBucket(r.cfg.CommandsPerSecond, r.cfg.CommandBurst, now),
	}
	r.players = append(r.players, p)
	w := protocol.Welcome{
		Type:              "welcome",
		PlayerID:          uint8(p.id),
		Descriptor:        r.placeholderDescriptorLocked(),
		TickHz:            int(time.Second / r.cfg.TickInterval),
		InputDelayTicks:   r.delay,
		HashIntervalTicks: int(r.cfg.HashInterval),
		StartTick:         0,
	}
	var evs []Event
	if len(r.players) == r.cfg.Players {
		evs = append(evs, r.startLocked())
	}
	return w, evs, nil
}

// Start begins the match early (e.g. lobby host pressed start with fewer
// players). Idempotent errors if already started.
func (r *Room) Start() (StartEvent, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.started {
		return StartEvent{}, ErrAlreadyStarted
	}
	return r.startLocked(), nil
}

func (r *Room) startLocked() StartEvent {
	r.started = true
	now := r.clock.Now()
	ids := make([]PlayerID, len(r.players))
	for i, p := range r.players {
		ids[i] = p.id
		p.lastSeen = now // silence timer starts with the match
	}
	return StartEvent{StartTick: r.nextTurn, Players: ids}
}

// Started reports whether turns are flowing.
func (r *Room) Started() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.started
}

// Desynced reports whether any checkpoint mismatched.
func (r *Room) Desynced() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.desynced
}

// Stats returns a snapshot of counters.
func (r *Room) Stats() Stats {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.stats
}

// InputDelay returns the current adaptive input-delay hint in ticks.
func (r *Room) InputDelay() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.delay
}

// NextTurn returns the tick of the next TURN to be broadcast.
func (r *Room) NextTurn() uint32 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.nextTurn
}

// Versions returns a copy of the match version triple if set.
func (r *Room) Versions() protocol.Versions {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.versions == nil {
		return protocol.Versions{}
	}
	return *r.versions
}

// TurnLog returns a copy of recorded non-empty turns in chronological order.
func (r *Room) TurnLog() []protocol.Turn {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []protocol.Turn
	r.forEachHistoryLocked(func(t protocol.Turn) {
		if len(t.Commands) > 0 {
			out = append(out, cloneTurn(t))
		}
	})
	return out
}

// TurnAt returns a cloned turn for tick if it is still retained in history.
func (r *Room) TurnAt(tick uint32) (protocol.Turn, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := len(r.history)
	if n == 0 {
		return protocol.Turn{}, false
	}
	oldest := r.history[r.histHead].Tick
	if tick < oldest {
		return protocol.Turn{}, false
	}
	offset := uint64(tick - oldest)
	if offset >= uint64(n) {
		return protocol.Turn{}, false
	}
	t := r.history[(r.histHead+int(offset))%n]
	if t.Tick != tick {
		return protocol.Turn{}, false
	}
	return cloneTurn(t), true
}

// SpectatorCatchUp returns a spectator Welcome, the latest cached snapshot at
// or before cutoff (nil if none or newer than cutoff), buffered turns in
// [startTick, cutoff), and cutoff = max(0, nextTurn - delayTicks).
func (r *Room) SpectatorCatchUp(delayTicks uint32) (protocol.Welcome, *Snapshot, []protocol.Turn, uint32, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.started {
		return protocol.Welcome{}, nil, nil, 0, ErrNotStarted
	}
	var cutoff uint32
	if r.nextTurn > delayTicks {
		cutoff = r.nextTurn - delayTicks
	}
	var snapCopy *Snapshot
	var fromTick uint32
	if r.snapshot != nil && r.snapshot.Tick <= cutoff {
		snapCopy = &Snapshot{
			Tick: r.snapshot.Tick,
			Hash: r.snapshot.Hash,
			Data: append([]byte(nil), r.snapshot.Data...),
		}
		fromTick = r.snapshot.Tick
	}
	var buffered []protocol.Turn
	r.forEachHistoryLocked(func(t protocol.Turn) {
		if t.Tick >= fromTick && t.Tick < cutoff {
			buffered = append(buffered, cloneTurn(t))
		}
	})
	w := protocol.Welcome{
		Type:              "welcome",
		PlayerID:          SpectatorPlayerID,
		Descriptor:        r.placeholderDescriptorLocked(),
		TickHz:            int(time.Second / r.cfg.TickInterval),
		InputDelayTicks:   r.delay,
		HashIntervalTicks: int(r.cfg.HashInterval),
		StartTick:         fromTick,
	}
	return w, snapCopy, buffered, cutoff, nil
}

// placeholderDescriptorLocked describes what the relay knows today: seed, player
// count and versions. Leaders, map and rules are stand-ins that clients ignore
// until ticket descriptors replace this (ADR-0026).
func (r *Room) placeholderDescriptorLocked() protocol.MatchDescriptor {
	n := min(max(r.cfg.Players, 1), protocol.MaxSlots)
	mode := map[int]string{2: protocol.Mode1v1, 4: protocol.Mode2v2, 6: protocol.Mode3v3}[n]
	if mode == "" {
		mode = protocol.ModeCoop
	}
	id := []byte(r.id[:min(len(r.id), 64)])
	for i := range id {
		if !protocol.DescriptorIDPattern.Match(id[i : i+1]) {
			id[i] = '-'
		}
	}
	if len(id) == 0 {
		id = []byte("dev")
	}
	d := protocol.MatchDescriptor{
		V:       1,
		MatchID: string(id),
		Seed:    r.cfg.Seed,
		Mode:    mode,
		Map:     protocol.MatchMap{ID: "procedural"},
		Rules:   protocol.MatchRules{Disasters: "off", StartingSupply: 600, AllowUnitlessTerraform: true},
	}
	if v := r.versions; v != nil {
		d.Versions = protocol.MatchVersions{Sim: uint32(v.Sim), Protocol: uint32(v.Protocol), Content: v.Content}
	}
	for i := range n {
		team, leader := uint8(0), "terra"
		if i >= (n+1)/2 {
			team, leader = 1, "mara"
		}
		d.Slots = append(d.Slots, protocol.MatchSlot{Slot: uint8(i), Team: team, Leader: leader, Controller: protocol.ControllerHuman})
	}
	return d
}

func cloneTurn(t protocol.Turn) protocol.Turn {
	cmds := make([]protocol.Command, len(t.Commands))
	for i, c := range t.Commands {
		cmds[i] = protocol.Command{
			Kind:   c.Kind,
			Player: c.Player,
			Body:   append([]byte(nil), c.Body...),
		}
	}
	return protocol.Turn{Tick: t.Tick, Commands: cmds}
}

func (r *Room) appendHistoryLocked(t protocol.Turn) {
	if r.cfg.MaxHistoryTurns <= 0 {
		return
	}
	if len(r.history) < r.cfg.MaxHistoryTurns {
		r.history = append(r.history, t)
		return
	}
	evicted := r.history[r.histHead]
	delete(r.checkpoints, evicted.Tick)
	r.history[r.histHead] = t
	r.histHead = (r.histHead + 1) % r.cfg.MaxHistoryTurns
}

func (r *Room) forEachHistoryLocked(fn func(protocol.Turn)) {
	n := len(r.history)
	for i := 0; i < n; i++ {
		fn(r.history[(r.histHead+i)%n])
	}
}

func (r *Room) prependSystemCommandLocked(turn uint32, c protocol.Command) {
	r.pending[turn] = append([]protocol.Command{c}, r.pending[turn]...)
}

func (r *Room) pickSnapshotPlayerLocked() (PlayerID, bool) {
	n := len(r.players)
	if n == 0 {
		return 0, false
	}
	start := r.lastSnapRR % n
	for i := 0; i < n; i++ {
		idx := (start + i) % n
		p := r.players[idx]
		if p.connected && !p.ai {
			r.lastSnapRR = (idx + 1) % n
			return p.id, true
		}
	}
	return 0, false
}

// StoreSnapshot caches a snapshot uploaded by a human player for reconnects.
func (r *Room) StoreSnapshot(id PlayerID, tick, hash uint32, data []byte) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, err := r.get(id)
	if err != nil {
		return err
	}
	p.lastSeen = r.clock.Now()
	if p.ai {
		return ErrAIControlled
	}
	if !r.started {
		return ErrNotStarted
	}
	// Checkpoint tick T is the state after T ticks, computable once TURN(T-1) is out (ADR-0029).
	if tick > r.nextTurn {
		return ErrSnapshotInvalid
	}
	if len(data) > maxSnapshotBytes {
		return ErrSnapshotInvalid
	}
	if cp, ok := r.checkpoints[tick]; ok && cp != hash {
		return ErrSnapshotConflict
	}
	if pending, ok := r.hashes[tick]; ok {
		for _, h := range pending {
			if h != hash {
				return ErrSnapshotConflict
			}
		}
	}
	if r.snapshot != nil && tick < r.snapshot.Tick {
		return nil
	}
	r.snapshot = &Snapshot{
		Tick: tick,
		Hash: hash,
		Data: append([]byte(nil), data...),
	}
	return nil
}

// Rejoin validates a reconnecting player's handshake, marks the player
// connected, and returns a Welcome (StartTick set to the snapshot tick, or 0
// when no snapshot is cached), a copy of the latest snapshot (nil if none),
// and buffered turns from snapTick..nextTurn-1.
func (r *Room) Rejoin(h protocol.Hello) (protocol.Welcome, *Snapshot, []protocol.Turn, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if reason := protocol.CheckVersions(h.Versions(), r.versions); reason != "" {
		return protocol.Welcome{}, nil, nil, reason
	}
	if !r.started {
		return protocol.Welcome{}, nil, nil, ErrNotStarted
	}
	if int(h.PlayerID) >= len(r.players) {
		return protocol.Welcome{}, nil, nil, ErrUnknownPlayer
	}
	p := r.players[h.PlayerID]
	p.connected = true
	p.lastSeen = r.clock.Now()

	var snapCopy *Snapshot
	var fromTick uint32
	if r.snapshot != nil {
		snapCopy = &Snapshot{
			Tick: r.snapshot.Tick,
			Hash: r.snapshot.Hash,
			Data: append([]byte(nil), r.snapshot.Data...),
		}
		fromTick = r.snapshot.Tick
	}
	var buffered []protocol.Turn
	r.forEachHistoryLocked(func(t protocol.Turn) {
		if t.Tick >= fromTick && t.Tick < r.nextTurn {
			buffered = append(buffered, cloneTurn(t))
		}
	})
	w := protocol.Welcome{
		Type:              "welcome",
		PlayerID:          uint8(p.id),
		Descriptor:        r.placeholderDescriptorLocked(),
		TickHz:            int(time.Second / r.cfg.TickInterval),
		InputDelayTicks:   r.delay,
		HashIntervalTicks: int(r.cfg.HashInterval),
		StartTick:         fromTick,
	}
	return w, snapCopy, buffered, nil
}

// MarkCaughtUp refreshes liveness for a player who finished fast-forwarding.
// If the player is currently AI-controlled, control returns to human via an
// in-TURN PlayerControl command prepended into nextTurn.
func (r *Room) MarkCaughtUp(id PlayerID, tick, hash uint32) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, err := r.get(id)
	if err != nil {
		return err
	}
	p.lastSeen = r.clock.Now()
	if p.ai {
		p.ai = false
		r.prependSystemCommandLocked(r.nextTurn, protocol.Command{
			Kind:   protocol.KindPlayerControl,
			Player: protocol.SystemPlayer,
			Body:   []byte{uint8(id), protocol.ControlHuman},
		})
	}
	return nil
}

func (r *Room) get(id PlayerID) (*player, error) {
	if int(id) >= len(r.players) {
		return nil, ErrUnknownPlayer
	}
	return r.players[id], nil
}

// Touch records liveness for any inbound message (ping, hash, submit, ...).
func (r *Room) Touch(id PlayerID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if p, err := r.get(id); err == nil {
		p.lastSeen = r.clock.Now()
	}
}

// Disconnect marks the socket gone. The player keeps their slot; if they stay
// silent past SilenceTimeout the AI takes over (reconnect lands later).
func (r *Room) Disconnect(id PlayerID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if p, err := r.get(id); err == nil {
		p.connected = false
	}
}

// Submit schedules a player's commands. The relay is the ordering authority:
// commands land in turn max(targetTick, nextTurn) in arrival order, and the
// player byte is overwritten with the authenticated id. Bodies are copied.
// It returns the turn the batch was scheduled into.
func (r *Room) Submit(id PlayerID, s protocol.Submit) (uint32, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, err := r.get(id)
	if err != nil {
		return 0, err
	}
	now := r.clock.Now()
	p.lastSeen = now
	if !r.started {
		return 0, ErrNotStarted
	}
	if p.ai {
		return 0, ErrAIControlled
	}
	if s.TargetTick > r.nextTurn+r.cfg.MaxFutureTicks {
		return 0, ErrTooFarAhead
	}
	for _, c := range s.Commands {
		if c.Kind == protocol.KindPlayerControl {
			return 0, ErrForbiddenCommand
		}
		if len(c.Body) > protocol.MaxBodyLen {
			return 0, ErrCommandTooLarge
		}
	}
	if len(s.Commands) == 0 {
		return 0, nil
	}
	turn := max(s.TargetTick, r.nextTurn)
	counts := r.perTurn[turn]
	if counts == nil {
		counts = make([]int, r.cfg.Players)
		r.perTurn[turn] = counts
	}
	if counts[id]+len(s.Commands) > r.cfg.MaxCommandsPerTurn {
		r.stats.RateLimited += uint64(len(s.Commands))
		return 0, ErrTurnFull
	}
	if !p.bucket.take(len(s.Commands), now) {
		r.stats.RateLimited += uint64(len(s.Commands))
		return 0, ErrRateLimited
	}
	if s.TargetTick < r.nextTurn {
		r.stats.LateCommands += uint64(len(s.Commands))
	}
	counts[id] += len(s.Commands)
	for _, c := range s.Commands {
		body := append([]byte(nil), c.Body...)
		r.pending[turn] = append(r.pending[turn], protocol.Command{Kind: c.Kind, Player: uint8(id), Body: body})
	}
	r.stats.Commands += uint64(len(s.Commands))
	return turn, nil
}

// ObserveRTT feeds a measured round-trip time (PING/PONG) for the player.
func (r *Room) ObserveRTT(id PlayerID, rtt time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, err := r.get(id)
	if err != nil {
		return
	}
	p.lastSeen = r.clock.Now()
	if !p.hasRTT {
		p.srtt, p.rttvar, p.hasRTT = rtt, rtt/2, true
		return
	}
	diff := p.srtt - rtt
	if diff < 0 {
		diff = -diff
	}
	p.rttvar = (3*p.rttvar + diff) / 4
	p.srtt = (7*p.srtt + rtt) / 8
}

// targetDelay: commands need one uplink + one downlink before the client
// must simulate the turn, i.e. ~1 RTT, plus jitter margin and one tick of
// slack for relay batching. Uses the worst human player.
func (r *Room) targetDelay() int {
	var worst time.Duration
	for _, p := range r.players {
		if p.ai || !p.hasRTT {
			continue
		}
		if v := p.srtt + 2*p.rttvar; v > worst {
			worst = v
		}
	}
	ticks := int(math.Ceil(float64(worst)/float64(r.cfg.TickInterval))) + 1
	return min(max(ticks, r.cfg.MinInputDelay), r.cfg.MaxInputDelay)
}

// ReportHash records a checkpoint hash. Once every human player has reported
// (or the window expires in Tick), hashes are compared.
func (r *Room) ReportHash(id PlayerID, h protocol.Hash) ([]Event, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, err := r.get(id)
	if err != nil {
		return nil, err
	}
	p.lastSeen = r.clock.Now()
	if h.Tick%r.cfg.HashInterval != 0 || h.Tick > r.nextTurn {
		return nil, ErrBadHashTick
	}
	if p.ai {
		return nil, nil
	}
	m := r.hashes[h.Tick]
	if m == nil {
		m = map[PlayerID]uint32{}
		r.hashes[h.Tick] = m
	}
	m[id] = h.StateHash
	for _, q := range r.players {
		if q.ai {
			continue
		}
		if _, ok := m[q.id]; !ok {
			return nil, nil
		}
	}
	return r.judgeLocked(h.Tick), nil
}

func (r *Room) judgeLocked(tick uint32) []Event {
	m := r.hashes[tick]
	delete(r.hashes, tick)
	if len(m) == 0 {
		return nil
	}
	if len(m) == 1 {
		for _, h := range m {
			r.checkpoints[tick] = h
		}
		return nil
	}
	hs := make([]protocol.PlayerHash, 0, len(m))
	for pid, h := range m {
		hs = append(hs, protocol.PlayerHash{PlayerID: uint8(pid), Hash: h})
	}
	slices.SortFunc(hs, func(a, b protocol.PlayerHash) int { return int(a.PlayerID) - int(b.PlayerID) })
	for _, h := range hs[1:] {
		if h.Hash != hs[0].Hash {
			r.desynced = true
			r.stats.Desyncs++
			return []Event{DesyncEvent{Tick: tick, Hashes: hs}}
		}
	}
	r.checkpoints[tick] = hs[0].Hash
	return nil
}

// Tick advances the relay by one turn: applies the silence policy, updates
// the input-delay hint, flushes stale hash checkpoints and emits the TURN for
// nextTurn. Call it every TickInterval once started.
func (r *Room) Tick() []Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.started {
		return nil
	}
	now := r.clock.Now()
	var evs []Event

	var sysCmds []protocol.Command
	for _, p := range r.players {
		if !p.ai && now.Sub(p.lastSeen) > r.cfg.SilenceTimeout {
			p.ai = true
			sysCmds = append(sysCmds, protocol.Command{
				Kind:   protocol.KindPlayerControl,
				Player: protocol.SystemPlayer,
				Body:   []byte{uint8(p.id), protocol.ControlAI},
			})
			evs = append(evs, TakeoverEvent{Player: p.id, Tick: r.nextTurn, Reason: "silence"})
		}
	}
	if len(sysCmds) > 0 {
		r.pending[r.nextTurn] = append(sysCmds, r.pending[r.nextTurn]...)
	}

	// Adaptive delay: grow immediately, shrink one tick per 5 s at most (ADR-0010 §3).
	if want := r.targetDelay(); want > r.delay {
		r.delay = want
		r.lastDrop = r.nextTurn
		evs = append(evs, InputDelayEvent{Ticks: want})
	} else if want < r.delay && r.nextTurn-r.lastDrop >= uint32(5*time.Second/r.cfg.TickInterval) {
		r.delay--
		r.lastDrop = r.nextTurn
		evs = append(evs, InputDelayEvent{Ticks: r.delay})
	}

	// Judge checkpoints whose reporting window expired (sorted for determinism).
	var stale []uint32
	for tick := range r.hashes {
		if r.nextTurn >= tick+r.cfg.HashWindow {
			stale = append(stale, tick)
		}
	}
	slices.Sort(stale)
	for _, tick := range stale {
		evs = append(evs, r.judgeLocked(tick)...)
	}

	if r.cfg.SnapshotInterval > 0 && r.nextTurn > 0 && r.nextTurn%r.cfg.SnapshotInterval == 0 {
		if target, ok := r.pickSnapshotPlayerLocked(); ok {
			evs = append(evs, SnapshotRequestEvent{Player: target, Tick: r.nextTurn})
		}
	}

	turn := protocol.Turn{Tick: r.nextTurn, Commands: r.pending[r.nextTurn]}
	if turn.Commands == nil {
		turn.Commands = []protocol.Command{}
	}
	delete(r.pending, r.nextTurn)
	delete(r.perTurn, r.nextTurn)
	r.appendHistoryLocked(cloneTurn(turn))
	evs = append(evs, TurnEvent{Turn: turn})
	r.nextTurn++
	r.stats.Turns++
	return evs
}

// String is for logs.
func (r *Room) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return fmt.Sprintf("room(%s players=%d/%d turn=%d delay=%d)", r.id, len(r.players), r.cfg.Players, r.nextTurn, r.delay)
}
