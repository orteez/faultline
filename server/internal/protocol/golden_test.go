package protocol

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

var update = flag.Bool("update", false, "rewrite testdata/golden.json")

// goldenFile is shared with the TypeScript side (packages/protocol) so both
// implementations are checked against identical bytes.
type goldenFile struct {
	ProtocolVersion int            `json:"protocolVersion"`
	Note            string         `json:"note"`
	Vectors         []goldenVector `json:"vectors"`
}

type goldenVector struct {
	Name  string         `json:"name"`
	Hex   string         `json:"hex"`
	Value map[string]any `json:"value"`
}

func mustCmd(t *testing.T, player uint8, b Body) Command {
	t.Helper()
	c, err := NewCommand(player, b)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func units(u []uint16) []any {
	out := make([]any, len(u))
	for i, v := range u {
		out[i] = v
	}
	return out
}

// describeBody renders a body with WIRE.md field names (camelCase).
func describeBody(b Body) map[string]any {
	switch v := b.(type) {
	case Move:
		return map[string]any{"flags": v.Flags, "units": units(v.Units), "x": v.X, "y": v.Y}
	case Attack:
		return map[string]any{"flags": v.Flags, "units": units(v.Units), "target": v.Target}
	case Build:
		return map[string]any{"hub": v.Hub, "socket": v.Socket, "buildingType": v.BuildingType}
	case Train:
		return map[string]any{"building": v.Building, "unitType": v.UnitType, "count": v.Count}
	case Terraform:
		return map[string]any{"unit": v.Unit, "cx": v.Cx, "cy": v.Cy, "radius": v.Radius, "delta": v.Delta}
	case CastPower:
		return map[string]any{"slot": v.Slot, "cx": v.Cx, "cy": v.Cy, "cx2": v.Cx2, "cy2": v.Cy2}
	case Stop:
		return map[string]any{"units": units(v.Units)}
	case PlayerControl:
		return map[string]any{"slot": v.Slot, "mode": v.Mode}
	}
	panic("unknown body")
}

var kindNames = map[uint8]string{
	KindMove: "move", KindAttack: "attack", KindBuild: "build", KindTrain: "train",
	KindTerraform: "terraform", KindCastPower: "castPower", KindStop: "stop",
	KindPlayerControl: "playerControl",
}

func describeCmds(t *testing.T, cmds []Command) []any {
	out := make([]any, len(cmds))
	for i, c := range cmds {
		b, err := DecodeBody(c)
		if err != nil {
			t.Fatal(err)
		}
		out[i] = map[string]any{"kind": kindNames[c.Kind], "player": c.Player, "body": describeBody(b)}
	}
	return out
}

func buildVectors(t *testing.T) []goldenVector {
	t.Helper()
	enc := func(b []byte, err error) []byte {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	var vs []goldenVector
	add := func(name string, frame []byte, value map[string]any) {
		vs = append(vs, goldenVector{Name: name, Hex: hex.EncodeToString(frame), Value: value})
	}

	// Each command kind as a single-command TURN.
	bodies := []struct {
		name   string
		player uint8
		body   Body
	}{
		{"turn_move_4_units", 0, Move{Flags: FlagQueue, Units: []uint16{1, 2, 3, 500}, X: 10 << 16, Y: -(3<<16 + 1<<15)}},
		{"turn_attack_2_units", 1, Attack{Units: []uint16{7, 8}, Target: 42}},
		{"turn_build", 0, Build{Hub: 12, Socket: 3, BuildingType: 2}},
		{"turn_train", 2, Train{Building: 300, UnitType: 1, Count: 5}},
		{"turn_terraform_worked_example", 1, Terraform{Unit: NoUnit, Cx: 10, Cy: 20, Radius: 1, Delta: 1}},
		{"turn_terraform_lower", 3, Terraform{Unit: 77, Cx: 255, Cy: 1024, Radius: 2, Delta: -1}},
		{"turn_cast_power_line", 1, CastPower{Slot: 3, Cx: 1, Cy: 2, Cx2: 30, Cy2: 40}},
		{"turn_stop_2_units", 0, Stop{Units: []uint16{9, 65534}}},
		{"turn_player_control_ai", SystemPlayer, PlayerControl{Slot: 1, Mode: ControlAI}},
		{"turn_player_control_human", SystemPlayer, PlayerControl{Slot: 1, Mode: ControlHuman}},
	}
	for _, b := range bodies {
		c := mustCmd(t, b.player, b.body)
		tick := uint32(300)
		add(b.name, enc(Turn{Tick: tick, Commands: []Command{c}}.Encode()), map[string]any{
			"msg": "turn", "tick": tick, "commands": describeCmds(t, []Command{c}),
		})
	}

	empty := Turn{Tick: 0xDEADBEEF}
	add("turn_empty", enc(empty.Encode()), map[string]any{"msg": "turn", "tick": empty.Tick, "commands": []any{}})

	multi := []Command{
		mustCmd(t, 0, Move{Units: []uint16{1}, X: 0, Y: 65536}),
		mustCmd(t, 1, Terraform{Unit: 5, Cx: 3, Cy: 4, Radius: 1, Delta: -1}),
		mustCmd(t, 0, Stop{Units: []uint16{1}}),
	}
	add("turn_multi_player", enc(Turn{Tick: 1234, Commands: multi}.Encode()), map[string]any{
		"msg": "turn", "tick": 1234, "commands": describeCmds(t, multi),
	})

	sub := []Command{mustCmd(t, 0, Train{Building: 1, UnitType: 0, Count: 1})}
	add("submit_train", enc(Submit{TargetTick: 53, Commands: sub}.Encode()), map[string]any{
		"msg": "submit", "targetTick": 53, "commands": describeCmds(t, sub),
	})
	add("hash", Hash{Tick: 50, StateHash: 0x811C9DC5}.Encode(), map[string]any{"msg": "hash", "tick": 50, "stateHash": uint32(0x811C9DC5)})
	add("ping", Ping{Nonce: 1}.Encode(), map[string]any{"msg": "ping", "nonce": 1})
	add("pong", Pong{Nonce: 0xFFFFFFFF}.Encode(), map[string]any{"msg": "pong", "nonce": uint32(0xFFFFFFFF)})
	return vs
}

// normalize round-trips through JSON so int types compare equal to the file.
func normalize(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestGoldenVectors(t *testing.T) {
	path := filepath.Join("testdata", "golden.json")
	want := goldenFile{
		ProtocolVersion: ProtocolVersion,
		Note:            "Generated by server/internal/protocol (go test -run TestGoldenVectors -update). Shared with packages/protocol tests. Layout: packages/protocol/WIRE.md.",
		Vectors:         buildVectors(t),
	}
	if *update {
		b, err := json.MarshalIndent(want, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden (run with -update to create): %v", err)
	}
	var got goldenFile
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if got.ProtocolVersion != ProtocolVersion {
		t.Fatalf("golden protocolVersion %d != %d", got.ProtocolVersion, ProtocolVersion)
	}
	if !reflect.DeepEqual(normalize(t, got.Vectors), normalize(t, want.Vectors)) {
		t.Fatalf("golden vectors drifted; if the wire change is intended bump ProtocolVersion and rerun with -update")
	}
	// Every vector must decode and re-encode to identical bytes.
	for _, v := range got.Vectors {
		frame, err := hex.DecodeString(v.Hex)
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		msg, err := Decode(frame)
		if err != nil {
			t.Fatalf("%s: decode: %v", v.Name, err)
		}
		var re []byte
		switch m := msg.(type) {
		case Turn:
			re, err = m.Encode()
		case Submit:
			re, err = m.Encode()
		case Hash:
			re = m.Encode()
		case Ping:
			re = m.Encode()
		case Pong:
			re = m.Encode()
		}
		if err != nil || !bytes.Equal(re, frame) {
			t.Fatalf("%s: round-trip mismatch: %x vs %x (%v)", v.Name, re, frame, err)
		}
	}
}

// TestWorkedExample pins the byte-for-byte example from WIRE.md section 4.
func TestWorkedExample(t *testing.T) {
	want, _ := hex.DecodeString("01" + "2c010000" + "0100" + "05010800" + "ffff0a0014000101")
	c, err := NewCommand(1, Terraform{Unit: NoUnit, Cx: 10, Cy: 20, Radius: 1, Delta: 1})
	if err != nil {
		t.Fatal(err)
	}
	got, err := Turn{Tick: 300, Commands: []Command{c}}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("worked example:\n got %x\nwant %x", got, want)
	}
}

// TestTypicalSizes pins the sizes quoted in WIRE.md.
func TestTypicalSizes(t *testing.T) {
	cases := []struct {
		b    Body
		want int
	}{
		{Terraform{Unit: 1, Radius: 1, Delta: 1}, 12},
		{Move{Units: []uint16{1, 2, 3, 4}}, 22},
		{Build{}, 8},
		{Train{}, 8},
		{CastPower{}, 14},
		{Stop{Units: []uint16{1, 2}}, 9},
		{PlayerControl{Slot: 1, Mode: ControlAI}, 6},
	}
	for _, c := range cases {
		cmd, err := NewCommand(0, c.b)
		if err != nil {
			t.Fatal(err)
		}
		if cmd.Size() != c.want {
			t.Errorf("kind %d size %d, want %d", c.b.Kind(), cmd.Size(), c.want)
		}
	}
}
