// Package protocol is the Go mirror of the Faultline wire format defined in
// packages/protocol/WIRE.md (the single source of truth). Any change to the
// byte layouts here must bump ProtocolVersion in both Go and TypeScript.
//
// All integers are little-endian; there are no floats on the wire.
package protocol

import (
	"encoding/binary"
	"errors"
	"fmt"
)

// ProtocolVersion is the wire format version. Mirrors PROTOCOL_VERSION in
// @faultline/protocol.
const ProtocolVersion = 4

// MsgType is the first byte of every binary frame.
type MsgType uint8

// Binary message types (WIRE.md section 3).
const (
	MsgTurn   MsgType = 1 // server -> client
	MsgSubmit MsgType = 2 // client -> server
	MsgHash   MsgType = 3 // client -> server
	MsgPing   MsgType = 4 // either
	MsgPong   MsgType = 5 // either

	// MsgExperimentalMin is the first non-versioned debug message type.
	MsgExperimentalMin MsgType = 128
)

// CommandHeaderSize is the fixed header in front of each command body.
const CommandHeaderSize = 4

// MaxBodyLen is the largest command body the relay accepts.
const MaxBodyLen = 512

// Errors returned by decoders.
var (
	ErrShortBuffer    = errors.New("protocol: short buffer")
	ErrTrailingBytes  = errors.New("protocol: trailing bytes")
	ErrUnknownMsgType = errors.New("protocol: unknown message type")
	ErrBodyTooLong    = errors.New("protocol: command body too long")
	ErrEmptyFrame     = errors.New("protocol: empty frame")
)

var le = binary.LittleEndian

// Command is a raw command as carried in SUBMIT and TURN frames. The relay
// never interprets Body; see body.go for typed encoders.
type Command struct {
	Kind   uint8
	Player uint8
	Body   []byte
}

// Size returns the encoded size in bytes (header + body).
func (c Command) Size() int { return CommandHeaderSize + len(c.Body) }

// AppendCommand appends the encoded command to dst.
func AppendCommand(dst []byte, c Command) ([]byte, error) {
	if len(c.Body) > MaxBodyLen {
		return dst, ErrBodyTooLong
	}
	dst = append(dst, c.Kind, c.Player)
	dst = le.AppendUint16(dst, uint16(len(c.Body)))
	return append(dst, c.Body...), nil
}

// decodeCommands parses count commands from b and returns the remainder.
// Bodies alias b; callers that retain them beyond the frame must copy.
func decodeCommands(b []byte, count int) ([]Command, []byte, error) {
	// count comes from the peer: check it against the bytes present before allocating for it.
	if len(b) < count*CommandHeaderSize {
		return nil, nil, fmt.Errorf("%d commands: %w", count, ErrShortBuffer)
	}
	cmds := make([]Command, 0, count)
	for i := 0; i < count; i++ {
		if len(b) < CommandHeaderSize {
			return nil, nil, fmt.Errorf("command %d header: %w", i, ErrShortBuffer)
		}
		n := int(le.Uint16(b[2:4]))
		if n > MaxBodyLen {
			return nil, nil, fmt.Errorf("command %d: %w (%d)", i, ErrBodyTooLong, n)
		}
		if len(b) < CommandHeaderSize+n {
			return nil, nil, fmt.Errorf("command %d body: %w", i, ErrShortBuffer)
		}
		cmds = append(cmds, Command{Kind: b[0], Player: b[1], Body: b[CommandHeaderSize : CommandHeaderSize+n]})
		b = b[CommandHeaderSize+n:]
	}
	return cmds, b, nil
}

// Turn is a server-ordered bundle of all commands for one sim tick.
type Turn struct {
	Tick     uint32
	Commands []Command
}

// Submit is a client's batch of commands requested for TargetTick.
type Submit struct {
	TargetTick uint32
	Commands   []Command
}

// Hash is a client's state-hash report for a checkpoint tick.
type Hash struct {
	Tick      uint32
	StateHash uint32
}

// Ping carries a nonce that the peer echoes in a Pong.
type Ping struct{ Nonce uint32 }

// Pong echoes a Ping nonce.
type Pong struct{ Nonce uint32 }

func appendTickCommands(dst []byte, t MsgType, tick uint32, cmds []Command) ([]byte, error) {
	if len(cmds) > 0xFFFF {
		return dst, fmt.Errorf("protocol: too many commands (%d)", len(cmds))
	}
	dst = append(dst, byte(t))
	dst = le.AppendUint32(dst, tick)
	dst = le.AppendUint16(dst, uint16(len(cmds)))
	var err error
	for _, c := range cmds {
		if dst, err = AppendCommand(dst, c); err != nil {
			return dst, err
		}
	}
	return dst, nil
}

// Encode returns the binary frame for a TURN.
func (t Turn) Encode() ([]byte, error) {
	size := 7
	for _, c := range t.Commands {
		size += c.Size()
	}
	return appendTickCommands(make([]byte, 0, size), MsgTurn, t.Tick, t.Commands)
}

// Encode returns the binary frame for a SUBMIT.
func (s Submit) Encode() ([]byte, error) {
	size := 7
	for _, c := range s.Commands {
		size += c.Size()
	}
	return appendTickCommands(make([]byte, 0, size), MsgSubmit, s.TargetTick, s.Commands)
}

// Encode returns the binary frame for a HASH.
func (h Hash) Encode() []byte {
	b := make([]byte, 0, 9)
	b = append(b, byte(MsgHash))
	b = le.AppendUint32(b, h.Tick)
	return le.AppendUint32(b, h.StateHash)
}

// Encode returns the binary frame for a PING.
func (p Ping) Encode() []byte { return le.AppendUint32([]byte{byte(MsgPing)}, p.Nonce) }

// Encode returns the binary frame for a PONG.
func (p Pong) Encode() []byte { return le.AppendUint32([]byte{byte(MsgPong)}, p.Nonce) }

// Decode parses one binary frame into Turn, Submit, Hash, Ping or Pong.
// Command bodies alias frame.
func Decode(frame []byte) (any, error) {
	if len(frame) == 0 {
		return nil, ErrEmptyFrame
	}
	t, b := MsgType(frame[0]), frame[1:]
	switch t {
	case MsgTurn, MsgSubmit:
		if len(b) < 6 {
			return nil, ErrShortBuffer
		}
		tick, count := le.Uint32(b), int(le.Uint16(b[4:]))
		cmds, rest, err := decodeCommands(b[6:], count)
		if err != nil {
			return nil, err
		}
		if len(rest) != 0 {
			return nil, ErrTrailingBytes
		}
		if t == MsgTurn {
			return Turn{Tick: tick, Commands: cmds}, nil
		}
		return Submit{TargetTick: tick, Commands: cmds}, nil
	case MsgHash:
		if len(b) != 8 {
			return nil, sizeErr(len(b), 8)
		}
		return Hash{Tick: le.Uint32(b), StateHash: le.Uint32(b[4:])}, nil
	case MsgPing, MsgPong:
		if len(b) != 4 {
			return nil, sizeErr(len(b), 4)
		}
		if t == MsgPing {
			return Ping{Nonce: le.Uint32(b)}, nil
		}
		return Pong{Nonce: le.Uint32(b)}, nil
	default:
		return nil, fmt.Errorf("%w: %d", ErrUnknownMsgType, t)
	}
}

func sizeErr(got, want int) error {
	if got < want {
		return ErrShortBuffer
	}
	return ErrTrailingBytes
}
