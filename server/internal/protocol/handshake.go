package protocol

import "encoding/json"

// JSON control messages (WIRE.md section 2). These travel in WebSocket text
// frames and are not part of the deterministic stream.

// Hello is the first client -> server frame.
type Hello struct {
	Type            string `json:"type"` // "hello"
	ProtocolVersion int    `json:"protocolVersion"`
	SimVersion      int    `json:"simVersion"`
	ContentVersion  uint32 `json:"contentVersion"`
	MatchID         string `json:"matchId"`
	Token           string `json:"token"`
	ClientBuild     string `json:"clientBuild"`
	Resume          bool   `json:"resume,omitempty"`
	// ResumeToken is required by the relay when Resume is true (ADR-0028).
	ResumeToken string `json:"resumeToken,omitempty"`
	PlayerID    uint8  `json:"playerId,omitempty"`
	Role        string `json:"role,omitempty"`
	// Descriptor is read only by an unverified development relay (ADR-0026).
	// Validate it with ParseDescriptor before use.
	Descriptor json.RawMessage `json:"descriptor,omitempty"`
}

// Versions extracts the version triple that must agree across a match.
func (h Hello) Versions() Versions {
	return Versions{Protocol: h.ProtocolVersion, Sim: h.SimVersion, Content: h.ContentVersion}
}

// Versions is the (protocol, sim, content) triple carried by a handshake and
// stored in every replay.
type Versions struct {
	Protocol int
	Sim      int
	Content  uint32
}

// Welcome is the server -> client success reply.
type Welcome struct {
	Type       string          `json:"type"` // "welcome"
	PlayerID   uint8           `json:"playerId"`
	Descriptor MatchDescriptor `json:"descriptor"`
	// ResumeToken is 32 lowercase hex chars, or "" when this connection cannot resume.
	ResumeToken       string `json:"resumeToken"`
	TickHz            int    `json:"tickHz"`
	InputDelayTicks   int    `json:"inputDelayTicks"`
	HashIntervalTicks int    `json:"hashIntervalTicks"`
	StartTick         uint32 `json:"startTick"`
}

// Reject is the server -> client failure reply; the socket is then closed
// with CloseCode(reason).
type Reject struct {
	Type   string       `json:"type"` // "reject"
	Reason RejectReason `json:"reason"`
}

// RejectReason enumerates handshake failures. Order matters: the close code
// is 4000 + index.
type RejectReason string

// Reject reasons in WIRE.md order.
const (
	RejectProtocolMismatch RejectReason = "protocol_mismatch"
	RejectSimMismatch      RejectReason = "sim_mismatch"
	RejectContentMismatch  RejectReason = "content_mismatch"
	RejectMatchFull        RejectReason = "match_full"
	RejectBadToken         RejectReason = "bad_token"
	RejectMatchNotFound    RejectReason = "match_not_found"
	RejectSetupMismatch    RejectReason = "setup_mismatch"
	RejectBadResumeToken   RejectReason = "bad_resume_token"
	RejectSlotClaimed      RejectReason = "slot_claimed"
	RejectMatchEnded       RejectReason = "match_ended"
	RejectServerDraining   RejectReason = "server_draining"
)

var rejectOrder = [...]RejectReason{
	RejectProtocolMismatch, RejectSimMismatch, RejectContentMismatch,
	RejectMatchFull, RejectBadToken, RejectMatchNotFound,
	RejectSetupMismatch, RejectBadResumeToken, RejectSlotClaimed,
	RejectMatchEnded, RejectServerDraining,
}

// CloseCode returns the WebSocket close code (4000 + reason index), or 4999
// for an unknown reason.
func CloseCode(r RejectReason) int {
	for i, v := range rejectOrder {
		if v == r {
			return 4000 + i
		}
	}
	return 4999
}

// Error implements error so a RejectReason can be returned directly.
func (r RejectReason) Error() string { return "handshake rejected: " + string(r) }

// CheckVersions validates a joining player's versions against the relay's
// protocol version and, if ref is non-nil, against the first player's
// sim/content versions. It returns "" when acceptable.
func CheckVersions(v Versions, ref *Versions) RejectReason {
	if v.Protocol != ProtocolVersion {
		return RejectProtocolMismatch
	}
	if ref == nil {
		return ""
	}
	if v.Sim != ref.Sim {
		return RejectSimMismatch
	}
	if v.Content != ref.Content {
		return RejectContentMismatch
	}
	return ""
}

// Relay-defined JSON control messages (ignorable by old peers, so they do
// not require a PROTOCOL_VERSION bump). See server/internal/protocol/README
// notes in server/README.md.

// Start announces that all players are present; TURN startTick follows.
type Start struct {
	Type      string `json:"type"` // "start"
	StartTick uint32 `json:"startTick"`
	Players   []int  `json:"players"`
}

// InputDelay is the relay's adaptive input-delay hint. Clients tag new
// commands with currentTick + Ticks. Purely advisory: late commands are
// rescheduled by the relay, never dropped.
type InputDelay struct {
	Type  string `json:"type"` // "inputDelay"
	Ticks int    `json:"ticks"`
}

// Takeover says PlayerID is AI-controlled from Tick on. The relay sends it on
// every socket before TURN Tick, so all clients switch at the same tick.
type Takeover struct {
	Type     string `json:"type"` // "takeover"
	PlayerID uint8  `json:"playerId"`
	Tick     uint32 `json:"tick"`
	Reason   string `json:"reason"` // "silence"
}

// PlayerHash is one player's reported hash for a checkpoint.
type PlayerHash struct {
	PlayerID uint8  `json:"playerId"`
	Hash     uint32 `json:"hash"`
}

// Desync reports mismatching state hashes at a checkpoint tick.
type Desync struct {
	Type   string       `json:"type"` // "desync"
	Tick   uint32       `json:"tick"`
	Hashes []PlayerHash `json:"hashes"`
}

// QuickPing broadcasts a tactical ping to all players in the match.
type QuickPing struct {
	Type     string  `json:"type"` // "quickPing"
	PlayerID uint8   `json:"playerId,omitempty"`
	Kind     string  `json:"kind"` // "attack"|"defend"|"terraform"|"omw"|"danger"
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	Tick     uint32  `json:"tick,omitempty"`
}

// SnapshotRequest asks one connected human client to upload a full state snapshot.
type SnapshotRequest struct {
	Type string `json:"type"` // "snapshotRequest"
	Tick uint32 `json:"tick"`
}

// SnapshotUpload delivers a client-serialized full state snapshot to the relay.
type SnapshotUpload struct {
	Type       string `json:"type"` // "snapshotUpload"
	Tick       uint32 `json:"tick"`
	Hash       uint32 `json:"hash"`
	DataBase64 string `json:"dataBase64"`
}
