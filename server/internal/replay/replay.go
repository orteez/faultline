// Package replay describes a finished match as the relay saw it and turns it
// into a file. Encoder is the seam for the FLR2 codec (ADR-0027); until that
// lands, GoldenJSON writes the faultline-golden@1 JSON.
package replay

import (
	"encoding/base64"
	"encoding/json"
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
	Tick  uint32  `json:"tick"`
	Slots []uint8 `json:"slots"` // outliers; every reporter when there was no majority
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

// GoldenJSON writes faultline-golden@1 plus the match descriptor.
type GoldenJSON struct{}

type goldenTurn struct {
	Tick     uint32           `json:"tick"`
	Commands []map[string]any `json:"commands"`
}

type goldenDoc struct {
	Format       string                   `json:"format"`
	Name         string                   `json:"name"`
	Versions     protocol.MatchVersions   `json:"versions"`
	Descriptor   protocol.MatchDescriptor `json:"descriptor"`
	Seed         uint32                   `json:"seed"`
	Mode         string                   `json:"mode"`
	Config       map[string]int           `json:"config"`
	Ticks        uint32                   `json:"ticks"`
	HashInterval uint32                   `json:"hashInterval"`
	Commands     []goldenTurn             `json:"commands"`
	Checkpoints  []Checkpoint             `json:"checkpoints"`
}

// Encode implements Encoder.
func (GoldenJSON) Encode(r Record) ([]byte, string, error) {
	turns := make([]goldenTurn, len(r.Turns))
	for i, t := range r.Turns {
		cmds := make([]map[string]any, len(t.Commands))
		for j, c := range t.Commands {
			cmds[j] = commandToJSON(c)
		}
		turns[i] = goldenTurn{Tick: t.Tick, Commands: cmds}
	}
	hashes := r.Hashes
	if hashes == nil {
		hashes = []Checkpoint{}
	}
	b, err := json.Marshal(goldenDoc{
		Format:     "faultline-golden@1",
		Name:       r.MatchID,
		Versions:   r.Descriptor.Versions,
		Descriptor: r.Descriptor,
		Seed:       r.Descriptor.Seed,
		Mode:       r.Descriptor.Mode,
		// The format predates maps; starter maps are 128x128.
		Config:       map[string]int{"width": 128, "height": 128, "players": len(r.Descriptor.Slots)},
		Ticks:        r.EndTick,
		HashInterval: r.HashInterval,
		Commands:     turns,
		Checkpoints:  hashes,
	})
	return b, "application/json", err
}

func commandToJSON(c protocol.Command) map[string]any {
	out := map[string]any{"kind": c.Kind, "player": c.Player}
	body, err := protocol.DecodeBody(c)
	if err != nil {
		out["bodyBase64"] = base64.StdEncoding.EncodeToString(c.Body)
		return out
	}
	switch v := body.(type) {
	case protocol.Move:
		out["flags"], out["units"], out["x"], out["y"] = v.Flags, v.Units, v.X, v.Y
	case protocol.Attack:
		out["flags"], out["units"], out["target"] = v.Flags, v.Units, v.Target
	case protocol.Build:
		out["hub"], out["socket"], out["buildingType"] = v.Hub, v.Socket, v.BuildingType
	case protocol.Train:
		out["building"], out["unitType"], out["count"] = v.Building, v.UnitType, v.Count
	case protocol.Terraform:
		out["unit"], out["cx"], out["cy"], out["radius"], out["delta"] = v.Unit, v.Cx, v.Cy, v.Radius, v.Delta
	case protocol.CastPower:
		out["slot"], out["cx"], out["cy"], out["cx2"], out["cy2"] = v.Slot, v.Cx, v.Cy, v.Cx2, v.Cy2
	case protocol.Stop:
		out["units"] = v.Units
	case protocol.PlayerControl:
		out["slot"], out["mode"] = v.Slot, v.Mode
	default:
		out["bodyBase64"] = base64.StdEncoding.EncodeToString(c.Body)
	}
	return out
}
