package relay

import (
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

// Event is something the transport must deliver, in order.
type Event interface{ isEvent() }

// StartEvent: the tick-0 gate opened; turns begin at StartTick.
type StartEvent struct {
	StartTick uint32
	Players   []PlayerID
}

// TurnEvent: broadcast this TURN (always emitted, possibly empty).
type TurnEvent struct{ Turn protocol.Turn }

// InputDelayEvent: adaptive input-delay hint changed.
type InputDelayEvent struct{ Ticks int }

// TakeoverEvent: Player is AI-controlled from Tick on. The switch itself
// travels in TURN Tick.
type TakeoverEvent struct {
	Player PlayerID
	Tick   uint32
	Reason string
}

// QuietEvent: Player has been silent for a while and the AI takes over in
// TakeoverIn. It is for players only, and nothing depends on it (ADR-0038).
type QuietEvent struct {
	Player     PlayerID
	TakeoverIn time.Duration
}

// DesyncEvent: state hashes disagree at Tick.
type DesyncEvent struct {
	Tick   uint32
	Hashes []protocol.PlayerHash // ordered by player id
}

// ResyncEvent: send Player a resumeState and its turns on the live connection.
type ResyncEvent struct {
	Player  PlayerID
	CatchUp CatchUp
}

// KeptUnvotedEvent: nobody was left to judge Player's claim at Tick, and the
// sim behind it was kept across a reconnect (ADR-0036 §2). For the log only.
type KeptUnvotedEvent struct {
	Player PlayerID
	Tick   uint32
}

// EndEvent is the last event of a room. SetupMismatch means the tick-0 hashes
// differed: clients get a reject instead of matchEnd.
type EndEvent struct {
	Reason        string // protocol.End*, or ReasonSetupMismatch
	WinnerTeam    int8   // -1 = none
	Tick          uint32
	SetupMismatch bool
}

// ReasonSetupMismatch is the end reason of a room that failed the tick-0 gate.
const ReasonSetupMismatch = string(protocol.RejectSetupMismatch)

func (StartEvent) isEvent()       {}
func (TurnEvent) isEvent()        {}
func (InputDelayEvent) isEvent()  {}
func (TakeoverEvent) isEvent()    {}
func (QuietEvent) isEvent()       {}
func (DesyncEvent) isEvent()      {}
func (ResyncEvent) isEvent()      {}
func (KeptUnvotedEvent) isEvent() {}
func (EndEvent) isEvent()         {}
