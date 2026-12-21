package protocol

import (
	"errors"
	"fmt"
)

// Command kinds (WIRE.md section 4).
const (
	KindMove          uint8 = 1
	KindAttack        uint8 = 2
	KindBuild         uint8 = 3
	KindTrain         uint8 = 4
	KindTerraform     uint8 = 5
	KindCastPower     uint8 = 6
	KindStop          uint8 = 7
	KindPlayerControl uint8 = 8
)

// SystemPlayer is the header Player byte for relay-authored system commands.
const SystemPlayer uint8 = 0xFF

// Control modes for PlayerControl commands.
const (
	ControlHuman uint8 = 0
	ControlAI    uint8 = 1
)

// FlagQueue is bit 0 of move/attack flags (shift-click append).
const FlagQueue uint8 = 1

// FlagAttackMove is bit 1 of move flags: engage enemies on the way.
const FlagAttackMove uint8 = 2

// NoUnit marks a direct (debug/prototype) terraform edit.
const NoUnit uint16 = 0xFFFF

// ErrInvalidBody is returned for semantically invalid bodies.
var ErrInvalidBody = errors.New("protocol: invalid command body")

// Body is a typed command body that can encode itself.
type Body interface {
	Kind() uint8
	AppendBody(dst []byte) ([]byte, error)
}

// Move orders units to a Q16.16 world position.
type Move struct {
	Flags uint8
	Units []uint16
	X, Y  int32
}

// Attack orders units to attack a target entity.
type Attack struct {
	Flags  uint8
	Units  []uint16
	Target uint16
}

// Build places a building on a hub socket.
type Build struct {
	Hub          uint16
	Socket       uint8
	BuildingType uint8
}

// Train queues units at a building.
type Train struct {
	Building uint16
	UnitType uint8
	Count    uint8
}

// Terraform raises/lowers a Chebyshev square of cells.
type Terraform struct {
	Unit   uint16
	Cx, Cy uint16
	Radius uint8
	Delta  int8
}

// CastPower casts a leader power; point powers use Cx2==Cx, Cy2==Cy.
type CastPower struct {
	Slot             uint8
	Cx, Cy, Cx2, Cy2 uint16
}

// Stop halts units.
type Stop struct {
	Units []uint16
}

// PlayerControl is a relay-authored command switching a player slot between human and AI control.
type PlayerControl struct {
	Slot uint8
	Mode uint8
}

// Kind implementations.
func (Move) Kind() uint8          { return KindMove }
func (Attack) Kind() uint8        { return KindAttack }
func (Build) Kind() uint8         { return KindBuild }
func (Train) Kind() uint8         { return KindTrain }
func (Terraform) Kind() uint8     { return KindTerraform }
func (CastPower) Kind() uint8     { return KindCastPower }
func (Stop) Kind() uint8          { return KindStop }
func (PlayerControl) Kind() uint8 { return KindPlayerControl }

func checkUnits(u []uint16) error {
	if len(u) < 1 || len(u) > 255 {
		return fmt.Errorf("%w: unit count %d not in 1..255", ErrInvalidBody, len(u))
	}
	return nil
}

func checkFlags(f uint8) error {
	if f&^(FlagQueue|FlagAttackMove) != 0 {
		return fmt.Errorf("%w: reserved flag bits set (%#x)", ErrInvalidBody, f)
	}
	return nil
}

func appendUnits(dst []byte, u []uint16) []byte {
	for _, id := range u {
		dst = le.AppendUint16(dst, id)
	}
	return dst
}

// AppendBody implements Body.
func (m Move) AppendBody(dst []byte) ([]byte, error) {
	if err := checkFlags(m.Flags); err != nil {
		return dst, err
	}
	if err := checkUnits(m.Units); err != nil {
		return dst, err
	}
	dst = append(dst, m.Flags, uint8(len(m.Units)))
	dst = appendUnits(dst, m.Units)
	dst = le.AppendUint32(dst, uint32(m.X))
	return le.AppendUint32(dst, uint32(m.Y)), nil
}

// AppendBody implements Body.
func (a Attack) AppendBody(dst []byte) ([]byte, error) {
	if err := checkFlags(a.Flags); err != nil {
		return dst, err
	}
	if err := checkUnits(a.Units); err != nil {
		return dst, err
	}
	dst = append(dst, a.Flags, uint8(len(a.Units)))
	dst = appendUnits(dst, a.Units)
	return le.AppendUint16(dst, a.Target), nil
}

// AppendBody implements Body.
func (b Build) AppendBody(dst []byte) ([]byte, error) {
	dst = le.AppendUint16(dst, b.Hub)
	return append(dst, b.Socket, b.BuildingType), nil
}

// AppendBody implements Body.
func (t Train) AppendBody(dst []byte) ([]byte, error) {
	dst = le.AppendUint16(dst, t.Building)
	return append(dst, t.UnitType, t.Count), nil
}

// AppendBody implements Body.
func (t Terraform) AppendBody(dst []byte) ([]byte, error) {
	dst = le.AppendUint16(dst, t.Unit)
	dst = le.AppendUint16(dst, t.Cx)
	dst = le.AppendUint16(dst, t.Cy)
	return append(dst, t.Radius, uint8(t.Delta)), nil
}

// AppendBody implements Body.
func (c CastPower) AppendBody(dst []byte) ([]byte, error) {
	if c.Slot > 3 {
		return dst, fmt.Errorf("%w: power slot %d > 3", ErrInvalidBody, c.Slot)
	}
	dst = append(dst, c.Slot, 0)
	dst = le.AppendUint16(dst, c.Cx)
	dst = le.AppendUint16(dst, c.Cy)
	dst = le.AppendUint16(dst, c.Cx2)
	return le.AppendUint16(dst, c.Cy2), nil
}

// AppendBody implements Body.
func (s Stop) AppendBody(dst []byte) ([]byte, error) {
	if err := checkUnits(s.Units); err != nil {
		return dst, err
	}
	dst = append(dst, uint8(len(s.Units)))
	return appendUnits(dst, s.Units), nil
}

// AppendBody implements Body.
func (p PlayerControl) AppendBody(dst []byte) ([]byte, error) {
	if p.Mode > ControlAI {
		return dst, fmt.Errorf("%w: playerControl mode %d > %d", ErrInvalidBody, p.Mode, ControlAI)
	}
	return append(dst, p.Slot, p.Mode), nil
}

// NewCommand encodes a typed body into a raw Command for player.
func NewCommand(player uint8, b Body) (Command, error) {
	body, err := b.AppendBody(nil)
	if err != nil {
		return Command{}, err
	}
	return Command{Kind: b.Kind(), Player: player, Body: body}, nil
}

// DecodeBody parses a raw command body into its typed form. Unknown kinds
// return ErrInvalidBody (the relay itself never needs this).
func DecodeBody(c Command) (Body, error) {
	b := c.Body
	exact := func(n int) error {
		if len(b) != n {
			return fmt.Errorf("%w: kind %d body %d bytes, want %d", ErrInvalidBody, c.Kind, len(b), n)
		}
		return nil
	}
	units := func(off int) ([]uint16, error) {
		n := int(b[off])
		if n == 0 {
			return nil, fmt.Errorf("%w: zero units", ErrInvalidBody)
		}
		u := make([]uint16, n)
		for i := range u {
			u[i] = le.Uint16(b[off+1+2*i:])
		}
		return u, nil
	}
	switch c.Kind {
	case KindMove:
		if len(b) < 2 {
			return nil, ErrShortBuffer
		}
		n := int(b[1])
		if err := exact(10 + 2*n); err != nil {
			return nil, err
		}
		u, err := units(1)
		if err != nil {
			return nil, err
		}
		if err := checkFlags(b[0]); err != nil {
			return nil, err
		}
		p := 2 + 2*n
		return Move{Flags: b[0], Units: u, X: int32(le.Uint32(b[p:])), Y: int32(le.Uint32(b[p+4:]))}, nil
	case KindAttack:
		if len(b) < 2 {
			return nil, ErrShortBuffer
		}
		n := int(b[1])
		if err := exact(4 + 2*n); err != nil {
			return nil, err
		}
		u, err := units(1)
		if err != nil {
			return nil, err
		}
		if err := checkFlags(b[0]); err != nil {
			return nil, err
		}
		return Attack{Flags: b[0], Units: u, Target: le.Uint16(b[2+2*n:])}, nil
	case KindBuild:
		if err := exact(4); err != nil {
			return nil, err
		}
		return Build{Hub: le.Uint16(b), Socket: b[2], BuildingType: b[3]}, nil
	case KindTrain:
		if err := exact(4); err != nil {
			return nil, err
		}
		return Train{Building: le.Uint16(b), UnitType: b[2], Count: b[3]}, nil
	case KindTerraform:
		if err := exact(8); err != nil {
			return nil, err
		}
		return Terraform{Unit: le.Uint16(b), Cx: le.Uint16(b[2:]), Cy: le.Uint16(b[4:]), Radius: b[6], Delta: int8(b[7])}, nil
	case KindCastPower:
		if err := exact(10); err != nil {
			return nil, err
		}
		if b[0] > 3 || b[1] != 0 {
			return nil, fmt.Errorf("%w: castPower slot/reserved", ErrInvalidBody)
		}
		return CastPower{Slot: b[0], Cx: le.Uint16(b[2:]), Cy: le.Uint16(b[4:]), Cx2: le.Uint16(b[6:]), Cy2: le.Uint16(b[8:])}, nil
	case KindStop:
		if len(b) < 1 {
			return nil, ErrShortBuffer
		}
		if err := exact(1 + 2*int(b[0])); err != nil {
			return nil, err
		}
		u, err := units(0)
		if err != nil {
			return nil, err
		}
		return Stop{Units: u}, nil
	case KindPlayerControl:
		if err := exact(2); err != nil {
			return nil, err
		}
		if b[1] > ControlAI {
			return nil, fmt.Errorf("%w: playerControl mode %d > %d", ErrInvalidBody, b[1], ControlAI)
		}
		return PlayerControl{Slot: b[0], Mode: b[1]}, nil
	default:
		return nil, fmt.Errorf("%w: unknown kind %d", ErrInvalidBody, c.Kind)
	}
}
