package protocol

// Lockstep-recovery and lifecycle control messages (ADR-0029, ADR-0030).
// Mirrors packages/protocol/src/control.ts.

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
)

// MaxSnapshotBytes is the largest snapshot carried on the wire, before base64.
const MaxSnapshotBytes = 2 << 20

const maxSnapshotBase64 = (MaxSnapshotBytes + 2) / 3 * 4

var base64Pattern = regexp.MustCompile(`^[A-Za-z0-9+/]*={0,2}$`)

// ErrInvalidControl is wrapped by every ParseControl failure.
var ErrInvalidControl = errors.New("protocol: invalid control message")

// Win conditions a client can report.
var matchResultReasons = []string{"elimination", "control", "timeout"}

// Reasons the relay ends a match (ADR-0030).
const (
	EndResult        = "result"
	EndUnresolved    = "unresolved"
	EndAbandoned     = "abandoned"
	EndDesync        = "desync"
	EndTimeLimit     = "time_limit"
	EndRelayShutdown = "relay_shutdown"
)

var matchEndReasons = []string{EndResult, EndUnresolved, EndAbandoned, EndDesync, EndTimeLimit, EndRelayShutdown}

// ResumeState follows every resume or spectate Welcome. Data is nil (JSON null)
// when there is no snapshot; Tick and Hash are then 0.
type ResumeState struct {
	Type        string `json:"type"` // "resumeState"
	Tick        uint32 `json:"tick"`
	Hash        uint32 `json:"hash"`
	Data        []byte `json:"data"`
	CurrentTurn uint32 `json:"currentTurn"`
}

// SnapshotRejected reports a snapshot that did not match its hash.
type SnapshotRejected struct {
	Type string `json:"type"` // "snapshotRejected"
	Tick uint32 `json:"tick"`
	Hash uint32 `json:"hash"`
}

// CaughtUp notifies the relay that a reconnecting client finished fast-forwarding.
type CaughtUp struct {
	Type string `json:"type"` // "caughtUp"
	Tick uint32 `json:"tick"`
	Hash uint32 `json:"hash"`
}

// MatchResult is a client's report of the deterministic outcome.
type MatchResult struct {
	Type       string `json:"type"` // "matchResult"
	Tick       uint32 `json:"tick"`
	WinnerTeam int8   `json:"winnerTeam"` // -1 = draw
	Reason     string `json:"reason"`
	Hash       uint32 `json:"hash"`
}

// MatchEnd announces that no further TURNs follow.
type MatchEnd struct {
	Type       string `json:"type"` // "matchEnd"
	Reason     string `json:"reason"`
	WinnerTeam int8   `json:"winnerTeam"` // -1 = none
	Tick       uint32 `json:"tick"`
}

// BotHost tells the receiver to run the bot in Slot (ADR-0032).
type BotHost struct {
	Type string `json:"type"` // "botHost"
	Slot uint8  `json:"slot"`
	Bot  string `json:"bot"`
}

// BotHostEnd tells the receiver to stop running the bot in Slot.
type BotHostEnd struct {
	Type string `json:"type"` // "botHostEnd"
	Slot uint8  `json:"slot"`
}

// PlayerQuiet says that the relay has not heard from Slot for a while, and how
// long is left until the AI takes over (ADR-0038). Display only.
type PlayerQuiet struct {
	Type         string `json:"type"` // "playerQuiet"
	Slot         uint8  `json:"slot"`
	TakeoverInMs uint32 `json:"takeoverInMs"`
}

// ParseControl strictly parses the messages above into ResumeState,
// SnapshotRejected, CaughtUp, MatchResult, MatchEnd, BotHost, BotHostEnd or
// PlayerQuiet. Unknown keys are ignored.
func ParseControl(data []byte) (any, error) {
	var m map[string]any // a map keeps key matching case-sensitive, like TypeScript
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidControl, err)
	}
	var bad error
	fail := func(k string) {
		if bad == nil {
			bad = fmt.Errorf("%w: field %q", ErrInvalidControl, k)
		}
	}
	integer := func(k string, lo, hi float64) int64 {
		n, ok := m[k].(float64)
		if !ok || n != math.Trunc(n) || n < lo || n > hi {
			fail(k)
			return 0
		}
		return int64(n)
	}
	u32 := func(k string) uint32 { return uint32(integer(k, 0, math.MaxUint32)) }
	team := func() int8 { return int8(integer("winnerTeam", -1, MaxSlots-1)) }
	oneOf := func(k string, values []string) string {
		s, ok := m[k].(string)
		if !ok || !slices.Contains(values, s) {
			fail(k)
		}
		return s
	}

	typ, _ := m["type"].(string)
	var out any
	switch typ {
	case "resumeState":
		r := ResumeState{Type: typ, Tick: u32("tick"), Hash: u32("hash"), CurrentTurn: u32("currentTurn")}
		switch v, present := m["data"]; s := v.(type) {
		case nil:
			if !present || r.Tick != 0 || r.Hash != 0 {
				fail("data")
			}
		case string:
			if len(s) == 0 || len(s) > maxSnapshotBase64 || len(s)%4 != 0 || !base64Pattern.MatchString(s) {
				fail("data")
			} else if err := json.Unmarshal(fmt.Appendf(nil, "%q", s), &r.Data); err != nil {
				fail("data")
			}
		default:
			fail("data")
		}
		out = r
	case "snapshotRejected":
		out = SnapshotRejected{Type: typ, Tick: u32("tick"), Hash: u32("hash")}
	case "caughtUp":
		out = CaughtUp{Type: typ, Tick: u32("tick"), Hash: u32("hash")}
	case "matchResult":
		out = MatchResult{Type: typ, Tick: u32("tick"), WinnerTeam: team(), Reason: oneOf("reason", matchResultReasons), Hash: u32("hash")}
	case "matchEnd":
		out = MatchEnd{Type: typ, Reason: oneOf("reason", matchEndReasons), WinnerTeam: team(), Tick: u32("tick")}
	case "botHost":
		bot, ok := m["bot"].(string)
		if !ok || !DescriptorIDPattern.MatchString(bot) {
			fail("bot")
		}
		out = BotHost{Type: typ, Slot: uint8(integer("slot", 0, MaxSlots-1)), Bot: bot}
	case "botHostEnd":
		out = BotHostEnd{Type: typ, Slot: uint8(integer("slot", 0, MaxSlots-1))}
	case "playerQuiet":
		out = PlayerQuiet{Type: typ, Slot: uint8(integer("slot", 0, MaxSlots-1)), TakeoverInMs: u32("takeoverInMs")}
	default:
		fail("type")
	}
	if bad != nil {
		return nil, bad
	}
	return out, nil
}
