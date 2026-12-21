// Package replay describes a finished match as the relay saw it and turns it
// into a file through Encoder; FLR2 is the format (ADR-0027).
package replay

import (
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

// Checkpoint is a hash the relay judged: the state after exactly Tick ticks.
type Checkpoint struct {
	Tick uint32 `json:"tick"`
	Hash uint32 `json:"hash"`
}

// Desync is one checkpoint at which some slots disagreed.
type Desync struct {
	Tick  uint32 `json:"tick"`
	Slots []int  `json:"slots"` // outliers; every reporter when there was no majority
}

// Record is everything a replay writer and the result upload need.
type Record struct {
	MatchID    string
	Descriptor protocol.MatchDescriptor
	// Verified is true when the room was built from a signed ticket.
	Verified  bool
	Started   bool
	StartedAt time.Time
	EndedAt   time.Time
	// Reason is a protocol.End* value, or "setup_mismatch".
	Reason     string
	WinnerTeam int8   // -1 = none
	WinReason  string // "elimination" | "control" | "timeout", or ""
	EndTick    uint32
	FinalHash  uint32          // agreed result hash, else the last judged checkpoint
	Turns      []protocol.Turn // non-empty turns below EndTick, ascending
	Hashes     []Checkpoint    // ascending, includes tick 0 once started
	Desyncs    []Desync
	// LockedSlots diverged twice and stayed with the AI (ADR-0029 §8).
	LockedSlots  []uint8
	HashInterval uint32
}

// Encoder serialises a started match into a replay file.
type Encoder interface {
	Encode(Record) (data []byte, contentType string, err error)
}
