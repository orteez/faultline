package protocol

// FLR2 replay container (ADR-0027). Mirrors packages/protocol/src/replay.ts;
// layout and rules: packages/protocol/REPLAY.md. The codec works on
// uncompressed bytes (hosts apply gzip) and the encoding is canonical.

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"hash/fnv"
	"math"
	"unicode/utf8"
)

// FLR2 version and limits.
const (
	ReplayFormatVersion      = 2
	MaxReplayBytes           = 16 << 20
	MaxReplayMapBytes        = 1 << 20
	MaxReplayDescriptorBytes = 4096
	MaxReplayNameBytes       = 24
	MaxReplayCommandsPerTurn = 255
	maxReplayStartedAt       = 1<<53 - 1
)

const replayMagic = "FLR2"

// How a match ended (Replay.Result).
const (
	ResultUnknown uint8 = iota
	ResultElimination
	ResultControl
	ResultTimeout
	ResultUnresolved
	ResultAbandoned
	ResultDesync
	ResultTimeLimit
	ResultRelayShutdown
)

// ErrInvalidReplay is wrapped by every replay codec failure.
var ErrInvalidReplay = errors.New("protocol: invalid replay")

// ReplayName is a player's display name (1..24 UTF-8 bytes).
type ReplayName struct {
	Slot uint8
	Name string
}

// ReplayCheckpoint is the state hash after Tick ticks.
type ReplayCheckpoint struct {
	Tick uint32
	Hash uint32
}

// Replay is one recorded match.
type Replay struct {
	Descriptor MatchDescriptor
	// Map holds FMAP bytes for maps that do not ship with the game, else nil.
	Map             []byte
	StartedAtUnixMs uint64
	// Names are in ascending slot order.
	Names []ReplayName
	// Turns have strictly ascending ticks below EndTick. Encode drops empty ones.
	Turns []Turn
	// Checkpoints have strictly ascending ticks <= EndTick, the first one tick 0.
	Checkpoints []ReplayCheckpoint
	EndTick     uint32
	Result      uint8
	// WinnerTeam is -1 when there is no winner.
	WinnerTeam int8
	// FinalHash is the state hash at EndTick, or 0 when it is not known.
	FinalHash uint32
}

func replayErr(format string, args ...any) error {
	return fmt.Errorf("%w: "+format, append([]any{ErrInvalidReplay}, args...)...)
}

// ValidReplayCommand reports whether c can be stored in a replay: it is a
// command the TypeScript clients accept. It is looser than DecodeBody for
// move/attack flags (the sim uses bit 1) and castPower slots.
func ValidReplayCommand(c Command) error {
	b := c.Body
	if len(b) > MaxBodyLen {
		return replayErr("command body too long")
	}
	units := func(countAt, fixed int) bool {
		return len(b) > countAt && b[countAt] > 0 && len(b) == fixed+2*int(b[countAt])
	}
	ok := false
	switch c.Kind {
	case KindMove:
		ok = units(1, 10)
	case KindAttack:
		ok = units(1, 4)
	case KindBuild, KindTrain:
		ok = len(b) == 4
	case KindTerraform:
		ok = len(b) == 8
	case KindCastPower:
		ok = len(b) == 10 && b[1] == 0
	case KindStop:
		ok = units(0, 1)
	case KindPlayerControl:
		ok = len(b) == 2 && b[1] <= ControlAI
	}
	if !ok {
		return replayErr("invalid command of kind %d", c.Kind)
	}
	return nil
}

// Encode returns the uncompressed FLR2 bytes. It refuses anything DecodeReplay
// would reject. The castPower reserved byte, which clients ignore, is written as 0.
func (r Replay) Encode() ([]byte, error) {
	descriptor, err := r.Descriptor.Encode()
	if err != nil {
		return nil, replayErr("%v", err)
	}
	if len(r.Map) > MaxReplayMapBytes || len(r.Names) > math.MaxUint8 {
		return nil, replayErr("map or name list too large")
	}
	b := append([]byte(replayMagic), ReplayFormatVersion, 0)
	b = le.AppendUint32(b, uint32(len(descriptor)))
	b = append(b, descriptor...)
	b = le.AppendUint32(b, uint32(len(r.Map)))
	b = append(b, r.Map...)
	b = le.AppendUint64(b, r.StartedAtUnixMs)

	b = append(b, uint8(len(r.Names)))
	for _, n := range r.Names {
		if len(n.Name) > MaxReplayNameBytes {
			return nil, replayErr("name longer than %d bytes", MaxReplayNameBytes)
		}
		b = append(b, n.Slot, uint8(len(n.Name)))
		b = append(b, n.Name...)
	}

	turns := 0
	for _, t := range r.Turns {
		if len(t.Commands) > 0 {
			turns++
		}
	}
	b = le.AppendUint32(b, uint32(turns))
	previous := uint32(0)
	for _, t := range r.Turns {
		if len(t.Commands) == 0 {
			continue
		}
		if len(t.Commands) > MaxReplayCommandsPerTurn {
			return nil, replayErr("turn %d has more than %d commands", t.Tick, MaxReplayCommandsPerTurn)
		}
		// An unsorted tick wraps around and is rejected by the decode below.
		b = binary.AppendUvarint(b, uint64(t.Tick-previous))
		previous = t.Tick
		b = append(b, uint8(len(t.Commands)))
		for _, c := range t.Commands {
			if c.Kind == KindCastPower && len(c.Body) == 10 && c.Body[1] != 0 {
				c.Body = bytes.Clone(c.Body)
				c.Body[1] = 0
			}
			if b, err = AppendCommand(b, c); err != nil {
				return nil, replayErr("%v", err)
			}
		}
		if len(b) > MaxReplayBytes {
			return nil, replayErr("too large")
		}
	}

	b = le.AppendUint32(b, uint32(len(r.Checkpoints)))
	previous = 0
	for _, c := range r.Checkpoints {
		b = binary.AppendUvarint(b, uint64(c.Tick-previous))
		previous = c.Tick
		b = le.AppendUint32(b, c.Hash)
	}

	b = le.AppendUint32(b, r.EndTick)
	b = append(b, r.Result, uint8(r.WinnerTeam))
	b = le.AppendUint32(b, r.FinalHash)
	b = le.AppendUint32(b, crc32.ChecksumIEEE(b))
	if _, err := DecodeReplay(b); err != nil {
		return nil, err
	}
	return b, nil
}

// replayReader reads the body, keeping the first error; later reads return zeros.
type replayReader struct {
	b   []byte
	err error
}

func (r *replayReader) fail(format string, args ...any) {
	if r.err == nil {
		r.err = replayErr(format, args...)
	}
}

func (r *replayReader) take(n int) []byte {
	if r.err != nil || n < 0 || n > len(r.b) {
		r.fail("unexpected end of data")
		return nil
	}
	out := r.b[:n]
	r.b = r.b[n:]
	return out
}

func (r *replayReader) u8() uint8 {
	if b := r.take(1); b != nil {
		return b[0]
	}
	return 0
}

func (r *replayReader) u32() uint32 {
	if b := r.take(4); b != nil {
		return le.Uint32(b)
	}
	return 0
}

func (r *replayReader) u64() uint64 {
	if b := r.take(8); b != nil {
		return le.Uint64(b)
	}
	return 0
}

// tick reads a minimal varint delta from previous (-1 before the first entry).
func (r *replayReader) tick(previous int64) int64 {
	v, n := binary.Uvarint(r.b)
	if r.err != nil || n <= 0 || n > 5 || v > math.MaxUint32 || (n > 1 && r.b[n-1] == 0) {
		r.fail("bad tick varint")
		return 0
	}
	r.b = r.b[n:]
	if previous >= 0 && v == 0 {
		r.fail("ticks must be strictly ascending")
	}
	tick := max(previous, 0) + int64(v)
	if tick > math.MaxUint32 {
		r.fail("tick overflows u32")
	}
	return tick
}

func (r *replayReader) command() Command {
	h := r.take(CommandHeaderSize)
	if h == nil {
		return Command{}
	}
	c := Command{Kind: h[0], Player: h[1], Body: bytes.Clone(r.take(int(le.Uint16(h[2:]))))}
	if r.err == nil {
		r.err = ValidReplayCommand(c)
	}
	return c
}

// DecodeReplay strictly decodes uncompressed FLR2 bytes. The result does not alias data.
func DecodeReplay(data []byte) (Replay, error) {
	var zero Replay
	if len(data) > MaxReplayBytes {
		return zero, replayErr("too large")
	}
	if len(data) < 10 || string(data[:4]) != replayMagic {
		return zero, replayErr("not an FLR2 file")
	}
	if v := le.Uint16(data[4:]); v != ReplayFormatVersion {
		return zero, replayErr("unsupported formatVersion %d", v)
	}
	body := data[:len(data)-4]
	if crc32.ChecksumIEEE(body) != le.Uint32(data[len(body):]) {
		return zero, replayErr("crc32 mismatch (corrupt)")
	}
	r := &replayReader{b: body[6:]}
	var out Replay

	n := r.u32()
	if n > MaxReplayDescriptorBytes {
		return zero, replayErr("descriptor too large")
	}
	raw := r.take(int(n))
	if r.err != nil {
		return zero, r.err
	}
	descriptor, err := ParseDescriptor(raw)
	if err != nil {
		return zero, replayErr("%v", err)
	}
	if canonical, err := descriptor.Encode(); err != nil || !bytes.Equal(canonical, raw) {
		return zero, replayErr("descriptor is not canonical")
	}
	out.Descriptor = descriptor

	n = r.u32()
	if n > MaxReplayMapBytes {
		return zero, replayErr("map too large")
	}
	if n > 0 {
		out.Map = bytes.Clone(r.take(int(n)))
		h := fnv.New32a()
		_, _ = h.Write(out.Map)
		if h.Sum32() != descriptor.Map.Hash {
			r.fail("embedded map does not match descriptor.map.hash")
		}
	}

	out.StartedAtUnixMs = r.u64()
	if out.StartedAtUnixMs > maxReplayStartedAt {
		r.fail("startedAtUnixMs above 2^53-1")
	}

	last := -1
	for i, count := 0, int(r.u8()); i < count && r.err == nil; i++ {
		slot := r.u8()
		if int(slot) <= last || int(slot) >= len(descriptor.Slots) {
			r.fail("name slots must be ascending descriptor slots")
		}
		last = int(slot)
		length := int(r.u8())
		if length < 1 || length > MaxReplayNameBytes {
			r.fail("name must be 1..%d bytes", MaxReplayNameBytes)
		}
		name := r.take(length)
		if !utf8.Valid(name) {
			r.fail("name is not valid UTF-8")
		}
		out.Names = append(out.Names, ReplayName{Slot: slot, Name: string(name)})
	}

	tick := int64(-1)
	for i, count := uint32(0), r.u32(); i < count && r.err == nil; i++ {
		tick = r.tick(tick)
		turn := Turn{Tick: uint32(tick)}
		commands := int(r.u8())
		if commands == 0 {
			r.fail("empty turn")
		}
		for k := 0; k < commands && r.err == nil; k++ {
			turn.Commands = append(turn.Commands, r.command())
		}
		out.Turns = append(out.Turns, turn)
	}

	tick = -1
	for i, count := uint32(0), r.u32(); i < count && r.err == nil; i++ {
		tick = r.tick(tick)
		out.Checkpoints = append(out.Checkpoints, ReplayCheckpoint{Tick: uint32(tick), Hash: r.u32()})
	}

	out.EndTick = r.u32()
	out.Result = r.u8()
	out.WinnerTeam = int8(r.u8())
	out.FinalHash = r.u32()
	if r.err != nil {
		return zero, r.err
	}

	switch {
	case len(r.b) != 0:
		return zero, replayErr("trailing bytes")
	case out.Result > ResultRelayShutdown:
		return zero, replayErr("unknown result %d", out.Result)
	case out.WinnerTeam < -1 || out.WinnerTeam > 7:
		return zero, replayErr("winnerTeam out of range")
	case len(out.Checkpoints) == 0 || out.Checkpoints[0].Tick != 0:
		return zero, replayErr("the tick 0 checkpoint is missing")
	case len(out.Turns) > 0 && out.Turns[len(out.Turns)-1].Tick >= out.EndTick:
		return zero, replayErr("turn at or after endTick")
	}
	final := out.Checkpoints[len(out.Checkpoints)-1]
	if final.Tick > out.EndTick {
		return zero, replayErr("checkpoint after endTick")
	}
	if final.Tick == out.EndTick && out.FinalHash != 0 && final.Hash != out.FinalHash {
		return zero, replayErr("finalHash contradicts checkpoint")
	}
	return out, nil
}
