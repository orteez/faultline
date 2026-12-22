package replay

import (
	"bytes"
	"compress/gzip"

	"github.com/orteez/faultline/server/internal/protocol"
)

// ContentType labels a gzipped FLR2 replay (ADR-0027).
const ContentType = "application/x-faultline-replay"

// FLR2 writes the gzipped binary replay container. It is the relay's encoder.
type FLR2 struct{}

var results = map[string]uint8{
	protocol.EndUnresolved:    protocol.ResultUnresolved,
	protocol.EndAbandoned:     protocol.ResultAbandoned,
	protocol.EndDesync:        protocol.ResultDesync,
	protocol.EndTimeLimit:     protocol.ResultTimeLimit,
	protocol.EndRelayShutdown: protocol.ResultRelayShutdown,
}

var winResults = map[string]uint8{
	"elimination": protocol.ResultElimination,
	"control":     protocol.ResultControl,
	"timeout":     protocol.ResultTimeout,
}

// Encode implements Encoder.
func (FLR2) Encode(r Record) ([]byte, string, error) {
	result := results[r.Reason]
	finalHash := r.FinalHash
	if r.Reason == protocol.EndResult {
		result = winResults[r.WinReason]
	} else {
		// Without an agreed result there is no trusted hash at EndTick.
		finalHash = 0
	}
	checkpoints := make([]protocol.ReplayCheckpoint, 0, len(r.Hashes))
	for _, h := range r.Hashes {
		if h.Tick <= r.EndTick {
			checkpoints = append(checkpoints, protocol.ReplayCheckpoint{Tick: h.Tick, Hash: h.Hash})
		}
	}
	raw, err := protocol.Replay{
		Descriptor:      r.Descriptor,
		StartedAtUnixMs: uint64(max(r.StartedAt.UnixMilli(), 0)),
		Turns:           r.Turns,
		Checkpoints:     checkpoints,
		EndTick:         r.EndTick,
		Result:          result,
		WinnerTeam:      r.WinnerTeam,
		FinalHash:       finalHash,
	}.Encode()
	if err != nil {
		return nil, "", err
	}
	var out bytes.Buffer
	zw := gzip.NewWriter(&out)
	if _, err := zw.Write(raw); err != nil {
		return nil, "", err
	}
	if err := zw.Close(); err != nil {
		return nil, "", err
	}
	return out.Bytes(), ContentType, nil
}
