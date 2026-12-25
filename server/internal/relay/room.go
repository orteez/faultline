// Package relay implements the server-ordered lockstep match room.
//
// Room is pure logic: no sockets, no goroutines, no timers. The transport
// (wsserver) feeds it inputs and calls Tick every TickInterval from creation
// to release; Room returns Events describing what to send. Time comes from an
// injected Clock so tests drive it deterministically.
//
// Lifecycle (ADR-0030): forming -> running -> ended.
package relay

import (
	"cmp"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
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

// A silent player is announced to the others (ADR-0038).
const (
	quietAfter = 3 * time.Second // silent this long -> first notice
	quietEvery = time.Second     // at most one notice per slot in this long
)

// AnySlot lets Join pick the next unclaimed human slot (unverified dev only).
const AnySlot = -1

// Config tunes a Room. Zero values are replaced by DefaultConfig values.
type Config struct {
	// Descriptor is the match setup (ADR-0026). Nil builds a stand-in for
	// Players humans (unverified dev relay whose first joiner sent none).
	Descriptor *protocol.MatchDescriptor
	// Verified marks a descriptor that came from a signed ticket.
	Verified bool

	Players            int           // slot count when Descriptor is nil
	TickInterval       time.Duration // 50 ms = 20 Hz
	MinInputDelay      int           // ticks; floor of the adaptive delay (3)
	MaxInputDelay      int           // ticks; ceiling of the adaptive delay
	HashInterval       uint32        // checkpoint every N ticks (50)
	HashWindow         uint32        // ticks to wait for all hash reports before judging with what arrived
	CatchUpWindow      uint32        // a returning slot's checkpoint may trail the live turn by this much
	SilenceTimeout     time.Duration // silent longer than this -> AI takeover (10 s)
	FormingTimeout     time.Duration // release a room that never starts (60 s)
	AbandonTimeout     time.Duration // end when no human is connected (30 s; < 0 at once)
	ResultTimeout      time.Duration // from the first matchResult to "unresolved" (10 s)
	ResultHoldMax      time.Duration // that deadline while a client rebuilds, also from the first claim (30 s)
	MaxTicks           uint32        // time cap (72000 = 60 min)
	CommandsPerSecond  float64       // sustained per-player command rate
	CommandBurst       int           // token bucket size
	MaxCommandsPerTurn int           // per player per turn
	MaxFutureTicks     uint32        // reject targetTick further ahead than this
	MaxLogBytes        int           // command log budget per player (4 MiB, capped to fit the replay)
	Seed               uint32        // stand-in descriptor only
}

// defaultMaxLogBytes is the command log budget of one slot (ADR-0034 §7). It
// bounds how large a log a client can force everyone to rebuild from, and
// honest play must never reach it: past it a slot's orders are dropped.
//
// Measured with headless arena bots (every bot, 1v1 and 3v3, up to 60 minutes):
// at most 27 KB per slot, and 54 B/s in the busiest minute, which would be
// 0.2 MB over the longest match (72,000 ticks = 3,600 s).
//
// Estimated for a human: 10 commands a second for that whole hour (600 APM, far
// above real play) with 64-byte orders (25 units selected) is 2.3 MB. To fill
// 4 MiB takes 1.17 KB/s for the whole hour, such as the full 20 commands a
// second rate limit with 22 units in every order.
//
// A room of 4 or 6 slots gets less, so that the replay fits (see NewRoom).
const defaultMaxLogBytes = 4 << 20

// replayHeadroom is the part of the replay cap kept for everything but player
// commands: descriptor, turn framing, system commands and checkpoints.
const replayHeadroom = 1 << 20

// DefaultConfig returns production defaults (see docs/adr netcode ADR).
func DefaultConfig() Config {
	return Config{
		Players:            2,
		TickInterval:       50 * time.Millisecond,
		MinInputDelay:      3,
		MaxInputDelay:      12,
		HashInterval:       50,
		HashWindow:         200,
		CatchUpWindow:      100,
		SilenceTimeout:     10 * time.Second,
		FormingTimeout:     60 * time.Second,
		AbandonTimeout:     30 * time.Second,
		ResultTimeout:      10 * time.Second,
		ResultHoldMax:      30 * time.Second,
		MaxTicks:           72000,
		CommandsPerSecond:  20, // 1200 APM sustained
		CommandBurst:       40,
		MaxCommandsPerTurn: 16,
		MaxFutureTicks:     40,
		MaxLogBytes:        defaultMaxLogBytes,
	}
}

func orDefault[T comparable](v, d T) T {
	var zero T
	if v == zero {
		return d
	}
	return v
}

func (c Config) withDefaults() Config {
	d := DefaultConfig()
	c.Players = min(orDefault(max(c.Players, 0), d.Players), protocol.MaxSlots)
	c.TickInterval = orDefault(max(c.TickInterval, 0), d.TickInterval)
	c.MinInputDelay = orDefault(max(c.MinInputDelay, 0), d.MinInputDelay)
	if c.MaxInputDelay < c.MinInputDelay {
		c.MaxInputDelay = max(d.MaxInputDelay, c.MinInputDelay)
	}
	c.HashInterval = orDefault(c.HashInterval, d.HashInterval)
	c.HashWindow = orDefault(c.HashWindow, d.HashWindow)
	c.CatchUpWindow = orDefault(c.CatchUpWindow, max(d.CatchUpWindow, 2*c.HashInterval))
	c.SilenceTimeout = orDefault(max(c.SilenceTimeout, 0), d.SilenceTimeout)
	c.FormingTimeout = orDefault(max(c.FormingTimeout, 0), d.FormingTimeout)
	c.AbandonTimeout = orDefault(c.AbandonTimeout, d.AbandonTimeout)
	c.ResultTimeout = orDefault(max(c.ResultTimeout, 0), d.ResultTimeout)
	c.ResultHoldMax = max(orDefault(max(c.ResultHoldMax, 0), d.ResultHoldMax), c.ResultTimeout)
	c.MaxTicks = orDefault(c.MaxTicks, d.MaxTicks)
	c.CommandsPerSecond = orDefault(max(c.CommandsPerSecond, 0), d.CommandsPerSecond)
	c.CommandBurst = orDefault(max(c.CommandBurst, 0), d.CommandBurst)
	c.MaxCommandsPerTurn = orDefault(max(c.MaxCommandsPerTurn, 0), d.MaxCommandsPerTurn)
	c.MaxFutureTicks = orDefault(c.MaxFutureTicks, d.MaxFutureTicks)
	c.MaxLogBytes = orDefault(max(c.MaxLogBytes, 0), d.MaxLogBytes)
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
	ErrTurnFull         = errors.New("relay: too many commands for one turn")
	ErrLogFull          = errors.New("relay: player command log budget exhausted")
	ErrCommandTooLarge  = errors.New("relay: command body too large")
	ErrMalformedCommand = errors.New("relay: malformed command")
	ErrForbiddenCommand = errors.New("relay: forbidden command kind")
	ErrBadResult        = errors.New("relay: invalid match result")
	ErrNotCaughtUp      = errors.New("relay: caughtUp does not match a recent checkpoint")
	ErrNotBotHost       = errors.New("relay: only the bot host may submit for a bot slot")
	ErrMixedActors      = errors.New("relay: one batch may act for one slot only")
)

// Phase is a room's lifecycle state.
type Phase int

// Phases in order.
const (
	PhaseForming Phase = iota
	PhaseRunning
	PhaseEnded
)

func (p Phase) String() string { return [...]string{"forming", "running", "ended"}[p] }

type slot struct {
	bot       bool // simulated by the clients; no connection
	claimed   bool
	connected bool
	ai        bool
	diverged  bool // was resynced once
	locked    bool // stays with the AI
	// mustRebuild: the sim the client holds is not to be trusted, so it is sent
	// every turn again. Only a hand-back clears it.
	mustRebuild bool
	servedFrom  uint32 // turn the last resume or resync started at
	// rebuilding: the client was sent turns to run again and has not yet shown
	// that it is level with the match (see levelLocked).
	rebuilding bool
	lastSeen   time.Time
	noticedAt  time.Time // newest QuietEvent for this slot
	bucket     *tokenBucket
	rtts       []time.Duration // last rttWindow RTT samples, oldest first
	logBytes   int

	token     [32]byte // SHA-256 of the current resume token
	prevToken [32]byte // valid until the client speaks on its new connection
	hasPrev   bool
	// confirmed: a client has proved that it holds a resume token, so the
	// ticket can no longer claim the slot (ADR-0037 §1). Nothing clears it.
	confirmed bool

	hash0      *uint32
	minCatchUp uint32         // earliest checkpoint that can hand control back
	claim      *protocol.Hash // caughtUp claim awaiting judgement
	result     *resultKey
	resultAt   time.Time
	lastHash   uint32 // newest checkpoint tick this slot reported
}

type checkpoint struct {
	reports map[PlayerID]uint32
	judged  bool
	hash    uint32
}

type resultKey struct {
	tick   uint32
	winner int8
	reason string
	hash   uint32
}

// Stats are cheap counters for logging/metrics.
type Stats struct {
	Turns            uint64
	Commands         uint64
	LateCommands     uint64 // rescheduled because targetTick had already been sent
	RateLimited      uint64
	Desyncs          uint64
	RejectedHashes   uint64
	ShortCheckpoints uint64 // judged with fewer reports than connected humans
	KeptUnvoted      uint64 // claims from a kept sim believed with nobody to judge them
}

// Room is one match. All methods are safe for concurrent use.
type Room struct {
	mu         sync.Mutex
	id         string
	cfg        Config
	clock      Clock
	desc       protocol.MatchDescriptor
	standIn    bool // desc is invented; its versions come from the first joiner
	versions   *protocol.Versions
	slots      []*slot
	phase      Phase
	botHost    int // slot running the bots; noHost = none
	createdAt  time.Time
	startedAt  time.Time
	endedAt    time.Time
	emptySince time.Time // zero while a human is connected

	nextTurn uint32 // next TURN to broadcast
	system   []protocol.Command
	pending  map[uint32][]protocol.Command
	perTurn  map[uint32][]int // per-slot command counts for a pending turn
	log      []protocol.Turn  // append-only, non-empty turns only

	checkpoints map[uint32]*checkpoint

	judged    uint32    // newest judged checkpoint tick
	resultBy  time.Time // zero while no matchResult stands
	end       EndEvent
	winReason string
	finalHash uint32
	desyncs   []replayDesync

	delay    int
	lastDrop uint32 // turn of last input-delay decrease (hysteresis)
	stats    Stats
}

// NewRoom creates a forming room. cfg.Descriptor, when set, must be valid.
func NewRoom(id string, cfg Config, clock Clock) *Room {
	cfg = cfg.withDefaults()
	r := &Room{
		id:          id,
		cfg:         cfg,
		clock:       clock,
		createdAt:   clock.Now(),
		pending:     map[uint32][]protocol.Command{},
		perTurn:     map[uint32][]int{},
		checkpoints: map[uint32]*checkpoint{},
		delay:       cfg.MinInputDelay,
		botHost:     noHost,
	}
	if cfg.Descriptor != nil {
		r.desc = *cfg.Descriptor
		r.desc.Slots = slices.Clone(cfg.Descriptor.Slots)
		v := r.desc.Versions
		r.versions = &protocol.Versions{Protocol: int(v.Protocol), Sim: int(v.Sim), Content: v.Content}
	} else {
		r.desc = standInDescriptor(id, cfg)
		r.standIn = true
	}
	for _, s := range r.desc.Slots {
		sl := &slot{bot: s.Controller == protocol.ControllerBot}
		if sl.bot { // never claimed, so its command budget starts with the room
			sl.bucket = newTokenBucket(cfg.CommandsPerSecond, cfg.CommandBurst, r.createdAt)
		}
		r.slots = append(r.slots, sl)
	}
	// Every slot spending its whole budget must still fit one replay.
	r.cfg.MaxLogBytes = min(r.cfg.MaxLogBytes, (protocol.MaxReplayBytes-replayHeadroom)/max(len(r.slots), 1))
	return r
}

// standInDescriptor describes what an unverified relay knows when the joiner
// sent no descriptor: seed, player count and versions.
func standInDescriptor(matchID string, cfg Config) protocol.MatchDescriptor {
	n := cfg.Players
	mode := map[int]string{2: protocol.Mode1v1, 4: protocol.Mode2v2, 6: protocol.Mode3v3}[n]
	if mode == "" {
		mode = protocol.ModeCoop
	}
	id := []byte(matchID[:min(len(matchID), 64)])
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
		Seed:    cfg.Seed,
		Mode:    mode,
		Map:     protocol.MatchMap{ID: "procedural"},
		Rules:   protocol.MatchRules{Disasters: "off", StartingSupply: 600, AllowUnitlessTerraform: true},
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

// ID returns the match id.
func (r *Room) ID() string { return r.id }

// Config returns the effective configuration.
func (r *Room) Config() Config { return r.cfg }

// Verified reports whether the room was built from a signed ticket.
func (r *Room) Verified() bool { return r.cfg.Verified }

// DescriptorHash identifies the match setup; later tickets must agree.
func (r *Room) DescriptorHash() uint32 {
	r.mu.Lock()
	defer r.mu.Unlock()
	h, _ := r.desc.Hash()
	return h
}

// Phase returns the lifecycle state.
func (r *Room) Phase() Phase {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.phase
}

// Started reports whether the tick-0 gate opened.
func (r *Room) Started() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return !r.startedAt.IsZero()
}

// Claimed reports whether any slot was ever taken.
func (r *Room) Claimed() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.ContainsFunc(r.slots, func(s *slot) bool { return s.claimed })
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

// CheckVersions validates a handshake against the match versions.
func (r *Room) CheckVersions(v protocol.Versions) protocol.RejectReason {
	r.mu.Lock()
	defer r.mu.Unlock()
	return protocol.CheckVersions(v, r.versions)
}

func (r *Room) get(id PlayerID) (*slot, error) {
	if int(id) >= len(r.slots) || !r.slots[id].claimed {
		return nil, ErrUnknownPlayer
	}
	return r.slots[id], nil
}

// Join claims a slot for a first connection. index is the ticket's slot, or
// AnySlot. A ticket's slot can be claimed again until it is confirmed
// (ADR-0037 §1); the caller drops the connection that held it. The match starts
// later, when every human slot has reported a matching HASH{tick: 0}, which
// confirms them all.
func (r *Room) Join(h protocol.Hello, index int) (protocol.Welcome, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if reason := protocol.CheckVersions(h.Versions(), r.versions); reason != "" {
		return protocol.Welcome{}, reason
	}
	if r.phase == PhaseEnded {
		return protocol.Welcome{}, protocol.RejectMatchEnded
	}
	if index == AnySlot {
		index = slices.IndexFunc(r.slots, func(s *slot) bool { return !s.bot && !s.claimed })
		if index < 0 {
			return protocol.Welcome{}, protocol.RejectMatchFull
		}
	} else if index < 0 || index >= len(r.slots) || r.slots[index].bot {
		return protocol.Welcome{}, protocol.RejectBadToken
	} else if r.slots[index].confirmed {
		return protocol.Welcome{}, protocol.RejectSlotClaimed
	}
	if r.versions == nil {
		v := h.Versions()
		r.versions = &v
		if r.standIn {
			r.desc.Versions = protocol.MatchVersions{Sim: uint32(v.Sim), Protocol: uint32(v.Protocol), Content: v.Content}
		}
	}
	token, sum, err := newResumeToken()
	if err != nil {
		return protocol.Welcome{}, err
	}
	now := r.clock.Now()
	s := r.slots[index]
	if s.claimed {
		// The welcome of the claim before may have arrived after all.
		s.prevToken, s.hasPrev = s.token, true
	}
	s.claimed, s.connected, s.lastSeen, s.token = true, true, now, sum
	s.bucket = newTokenBucket(r.cfg.CommandsPerSecond, r.cfg.CommandBurst, now)
	r.emptySince = time.Time{}
	return r.welcomeLocked(uint8(index), token, 0), nil
}

func (r *Room) welcomeLocked(id uint8, token string, startTick uint32) protocol.Welcome {
	return protocol.Welcome{
		Type:              "welcome",
		PlayerID:          id,
		Descriptor:        r.desc,
		ResumeToken:       token,
		TickHz:            int(time.Second / r.cfg.TickInterval),
		InputDelayTicks:   r.delay,
		HashIntervalTicks: int(r.cfg.HashInterval),
		StartTick:         startTick,
	}
}

func newResumeToken() (string, [32]byte, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", [32]byte{}, err
	}
	t := hex.EncodeToString(b[:])
	return t, sha256.Sum256([]byte(t)), nil
}

// CatchUp is what a resumed, resynced or spectating client needs: a welcome,
// and turns From .. CurrentTurn-1. From is 0, from which the client builds the
// match itself, unless it kept the sim that ran the turns before From
// (ADR-0036). The relay holds no simulation state, so none can reach another
// client (ADR-0034). The turns are read from the log as they are sent
// (TurnsFrom).
type CatchUp struct {
	Welcome     protocol.Welcome
	From        uint32
	CurrentTurn uint32
}

// servedFrom is where the turns for a client asking for from start, out of
// current turns: a claim to be ahead gets everything.
func servedFrom(from, current uint32) uint32 {
	if from > current {
		return 0
	}
	return from
}

// TurnsFrom appends the sent turns from, from+1, ... to dst, stopping before to
// or when dst reaches its capacity. The turns share the logged commands, which
// are never changed, so the caller encodes them without holding the room.
func (r *Room) TurnsFrom(dst []protocol.Turn, from, to uint32) []protocol.Turn {
	r.mu.Lock()
	defer r.mu.Unlock()
	to = min(to, r.nextTurn)
	i, _ := slices.BinarySearchFunc(r.log, from, func(t protocol.Turn, tick uint32) int {
		return cmp.Compare(t.Tick, tick)
	})
	for t := from; t < to && len(dst) < cap(dst); t++ {
		if i < len(r.log) && r.log[i].Tick == t {
			dst = append(dst, r.log[i])
			i++
		} else {
			dst = append(dst, protocol.Turn{Tick: t})
		}
	}
	return dst
}

// Rejoin seats a returning player. The resume token names the slot;
// hello.PlayerID is ignored. A new token is issued, and the presented one
// stays valid until Confirm. from is the first turn the client has not received,
// 0 if it has no sim.
func (r *Room) Rejoin(h protocol.Hello, from uint32) (CatchUp, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if reason := protocol.CheckVersions(h.Versions(), r.versions); reason != "" {
		return CatchUp{}, reason
	}
	if r.phase == PhaseEnded {
		return CatchUp{}, protocol.RejectMatchEnded
	}
	if h.ResumeToken == "" {
		return CatchUp{}, protocol.RejectBadResumeToken
	}
	sum := sha256.Sum256([]byte(h.ResumeToken))
	id := slices.IndexFunc(r.slots, func(s *slot) bool {
		return s.claimed && (subtle.ConstantTimeCompare(s.token[:], sum[:]) == 1 ||
			s.hasPrev && subtle.ConstantTimeCompare(s.prevToken[:], sum[:]) == 1)
	})
	if id < 0 {
		return CatchUp{}, protocol.RejectBadResumeToken
	}
	token, next, err := newResumeToken()
	if err != nil {
		return CatchUp{}, err
	}
	s := r.slots[id]
	s.prevToken, s.hasPrev, s.token = sum, true, next
	// The presented token can only come from a welcome. It stays valid as the
	// previous one until Confirm.
	s.confirmed = true
	s.connected, s.lastSeen, s.claim = true, r.clock.Now(), nil
	s.rebuilding = true
	r.emptySince = time.Time{}
	if r.botHost == id {
		r.botHost = noHost // the new connection has not been told; choose again
	}
	s.servedFrom = servedFrom(from, r.nextTurn)
	if s.mustRebuild {
		s.servedFrom = 0
	}
	return CatchUp{Welcome: r.welcomeLocked(uint8(id), token, 0), From: s.servedFrom, CurrentTurn: r.nextTurn}, nil
}

// Confirm records that the client has spoken on its current connection: the
// previous resume token is retired, and a ticket no longer claims the slot.
// The caller must not let a new claim or resume come between its check that the
// connection is current and this call.
func (r *Room) Confirm(id PlayerID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if s, err := r.get(id); err == nil {
		s.hasPrev, s.confirmed = false, true
	}
}

// SpectatorCatchUp returns the view delayTicks behind the live turn.
func (r *Room) SpectatorCatchUp(delayTicks, from uint32) (CatchUp, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	switch r.phase {
	case PhaseForming:
		return CatchUp{}, ErrNotStarted
	case PhaseEnded:
		return CatchUp{}, protocol.RejectMatchEnded
	}
	var cutoff uint32
	if r.nextTurn > delayTicks {
		cutoff = r.nextTurn - delayTicks
	}
	return CatchUp{Welcome: r.welcomeLocked(SpectatorPlayerID, "", 0), From: servedFrom(from, cutoff), CurrentTurn: cutoff}, nil
}

// Touch records liveness for any inbound message (ping, hash, submit, ...).
func (r *Room) Touch(id PlayerID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if s, err := r.get(id); err == nil {
		s.lastSeen = r.clock.Now()
	}
}

// Disconnect marks the socket gone. The player keeps their slot; if they stay
// silent past SilenceTimeout the AI takes over, and a room with no human
// connected for AbandonTimeout ends.
func (r *Room) Disconnect(id PlayerID) []Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, err := r.get(id)
	if err != nil || r.phase == PhaseEnded {
		return nil
	}
	s.connected, s.rebuilding = false, false
	if !slices.ContainsFunc(r.slots, func(s *slot) bool { return s.connected }) {
		r.emptySince = r.clock.Now()
		if r.cfg.AbandonTimeout < 0 {
			return r.endLocked(protocol.EndAbandoned, -1, r.nextTurn)
		}
	}
	return r.evaluateResultLocked()
}

// Submit schedules a player's commands. The relay is the ordering authority:
// commands land in turn max(targetTick, nextTurn) in arrival order, and the
// player byte is overwritten with the authenticated id. The bot host may
// instead name a bot slot (ADR-0032), which has its own limits. Bodies are copied.
// It returns the turn the batch was scheduled into.
func (r *Room) Submit(id PlayerID, sub protocol.Submit) (uint32, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, err := r.get(id)
	if err != nil {
		return 0, err
	}
	now := r.clock.Now()
	s.lastSeen = now
	if r.phase != PhaseRunning {
		return 0, ErrNotStarted
	}
	if s.ai {
		return 0, ErrAIControlled
	}
	if sub.TargetTick > r.nextTurn+r.cfg.MaxFutureTicks {
		return 0, ErrTooFarAhead
	}
	size := 0
	for _, c := range sub.Commands {
		if c.Kind == protocol.KindPlayerControl {
			return 0, ErrForbiddenCommand
		}
		if len(c.Body) > protocol.MaxBodyLen {
			return 0, ErrCommandTooLarge
		}
		// A command the replay codec cannot write would lose the whole replay.
		if protocol.ValidReplayCommand(c) != nil {
			return 0, ErrMalformedCommand
		}
		size += c.Size()
	}
	if len(sub.Commands) == 0 {
		return 0, nil
	}
	actor, err := r.actorLocked(id, sub.Commands)
	if err != nil {
		return 0, err
	}
	a := r.slots[actor] // limits are per slot acted for
	n := len(sub.Commands)
	turn := max(sub.TargetTick, r.nextTurn)
	counts := r.perTurn[turn]
	if counts == nil {
		counts = make([]int, len(r.slots))
		r.perTurn[turn] = counts
	}
	if counts[actor]+n > r.cfg.MaxCommandsPerTurn {
		r.stats.RateLimited += uint64(n)
		return 0, ErrTurnFull
	}
	if a.logBytes+size > r.cfg.MaxLogBytes {
		return 0, ErrLogFull
	}
	if !a.bucket.take(n, now) {
		r.stats.RateLimited += uint64(n)
		return 0, ErrRateLimited
	}
	if sub.TargetTick < r.nextTurn {
		r.stats.LateCommands += uint64(n)
	}
	counts[actor] += n
	a.logBytes += size
	for _, c := range sub.Commands {
		body := append([]byte(nil), c.Body...)
		r.pending[turn] = append(r.pending[turn], protocol.Command{Kind: c.Kind, Player: uint8(actor), Body: body})
	}
	r.stats.Commands += uint64(n)
	return turn, nil
}

// ObserveRTT feeds a measured round-trip time (PING/PONG) for the player.
func (r *Room) ObserveRTT(id PlayerID, rtt time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, err := r.get(id)
	if err != nil {
		return
	}
	s.lastSeen = r.clock.Now()
	// A probe sent behind a rebuilding client's turns measures the backlog, and
	// must not raise everyone's input delay.
	if s.rebuilding {
		return
	}
	if len(s.rtts) == rttWindow {
		s.rtts = slices.Delete(s.rtts, 0, 1)
	}
	s.rtts = append(s.rtts, rtt)
}

// RTT samples behind the adaptive delay. Probes run once a second, so the window
// covers 20 s. A lost packet stalls the TCP stream and inflates a few samples up
// to several times the real RTT; those must not raise everyone's input delay.
// Seven are ignored because five were too few for a lossy link (ADR-0010 §3).
const (
	rttWindow     = 20
	rttOutliers   = 7 // highest samples ignored
	rttMinSamples = 3 // below this one stalled probe could still set the delay
)

// steadyRTT returns the slot's RTT without loss spikes: the highest sample left
// after dropping the rttOutliers highest, or the lowest one while the window is
// still short.
func (s *slot) steadyRTT() (time.Duration, bool) {
	n := len(s.rtts)
	if n < rttMinSamples {
		return 0, false
	}
	sorted := slices.Sorted(slices.Values(s.rtts))
	return sorted[max(n-1-rttOutliers, 0)], true
}

// targetDelay: commands need one uplink + one downlink before the client
// must simulate the turn, i.e. ~1 RTT, plus one tick of slack for relay
// batching and jitter. Uses the worst human player.
func (r *Room) targetDelay() int {
	var worst time.Duration
	for _, s := range r.slots {
		if s.ai {
			continue
		}
		if v, ok := s.steadyRTT(); ok && v > worst {
			worst = v
		}
	}
	ticks := int(math.Ceil(float64(worst)/float64(r.cfg.TickInterval))) + 1
	return min(max(ticks, r.cfg.MinInputDelay), r.cfg.MaxInputDelay)
}

// Tick enforces deadlines and, while running, emits the TURN for nextTurn.
func (r *Room) Tick() []Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.phase == PhaseEnded {
		return nil
	}
	now := r.clock.Now()
	if !r.emptySince.IsZero() && now.Sub(r.emptySince) >= r.cfg.AbandonTimeout {
		return r.endLocked(protocol.EndAbandoned, -1, r.nextTurn)
	}
	if r.phase == PhaseForming {
		if now.Sub(r.createdAt) >= r.cfg.FormingTimeout {
			return r.endLocked(protocol.EndAbandoned, -1, 0)
		}
		return nil
	}
	var evs []Event
	tookOver := false
	for i, s := range r.slots {
		if s.claimed && !s.ai && now.Sub(s.lastSeen) > r.cfg.SilenceTimeout {
			evs = append(evs, r.takeoverLocked(PlayerID(i), "silence"))
			tookOver = true
		}
	}
	// A takeover shrinks the result quorum, so count again before the deadline.
	if end := r.evaluateResultLocked(); end != nil {
		return append(evs, end...)
	}
	if r.resultExpiredLocked(now) {
		return append(evs, r.endLocked(protocol.EndUnresolved, -1, r.nextTurn)...)
	}
	if r.nextTurn >= r.cfg.MaxTicks {
		return append(evs, r.endLocked(protocol.EndTimeLimit, -1, r.nextTurn)...)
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

	// Judge checkpoints whose reporting window expired, and after a takeover those
	// that waited only for the slot the AI now has: a player who returns just after
	// it is measured against them (sorted for determinism).
	var due []uint32
	for tick, cp := range r.checkpoints {
		if !cp.judged && (r.nextTurn >= tick+r.cfg.HashWindow || tookOver && r.fullyReportedLocked(cp)) {
			due = append(due, tick)
		}
	}
	slices.Sort(due)
	for _, tick := range due {
		evs = append(evs, r.judgeLocked(tick)...)
		if r.phase == PhaseEnded {
			return evs
		}
	}
	evs = append(evs, r.hostBotsLocked()...)
	// After the checkpoints, which can end the match or give a slot to the AI.
	evs = append(evs, r.quietLocked(now)...)

	// System commands travel before player commands of the same turn.
	turn := protocol.Turn{Tick: r.nextTurn, Commands: append(r.system, r.pending[r.nextTurn]...)}
	r.system = nil
	if len(turn.Commands) > 0 {
		r.log = append(r.log, turn)
	} else {
		turn.Commands = []protocol.Command{}
	}
	delete(r.pending, r.nextTurn)
	delete(r.perTurn, r.nextTurn)
	evs = append(evs, TurnEvent{Turn: turn})
	r.nextTurn++
	r.stats.Turns++
	return evs
}

// quietLocked returns the notices due for the slots that have gone silent. A
// closed socket makes no difference: most such clients are back within a second.
func (r *Room) quietLocked(now time.Time) []Event {
	var evs []Event
	for i, s := range r.slots {
		silent := now.Sub(s.lastSeen)
		if !s.claimed || s.ai || silent < quietAfter || now.Sub(s.noticedAt) < quietEvery {
			continue
		}
		s.noticedAt = now
		evs = append(evs, QuietEvent{Player: PlayerID(i), TakeoverIn: max(r.cfg.SilenceTimeout-silent, 0)})
	}
	return evs
}

// String is for logs.
func (r *Room) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return fmt.Sprintf("room(%s %s slots=%d turn=%d delay=%d)", r.id, r.phase, len(r.slots), r.nextTurn, r.delay)
}
