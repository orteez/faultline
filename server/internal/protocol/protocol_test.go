package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"reflect"
	"runtime"
	"testing"
)

func TestDecodeErrors(t *testing.T) {
	cases := []struct {
		name  string
		frame []byte
		want  error
	}{
		{"empty", nil, ErrEmptyFrame},
		{"unknown", []byte{6}, ErrUnknownMsgType},
		{"turn short", []byte{1, 0, 0}, ErrShortBuffer},
		{"turn missing cmd", []byte{1, 0, 0, 0, 0, 1, 0}, ErrShortBuffer},
		{"turn body short", []byte{1, 0, 0, 0, 0, 1, 0, 5, 0, 8, 0, 1}, ErrShortBuffer},
		{"turn trailing", []byte{1, 0, 0, 0, 0, 0, 0, 9}, ErrTrailingBytes},
		{"body too long", []byte{2, 0, 0, 0, 0, 1, 0, 1, 0, 0x01, 0x02}, ErrBodyTooLong},
		{"hash short", []byte{3, 0, 0, 0, 0}, ErrShortBuffer},
		{"ping long", []byte{4, 0, 0, 0, 0, 0}, ErrTrailingBytes},
	}
	for _, c := range cases {
		if _, err := Decode(c.frame); !errors.Is(err, c.want) {
			t.Errorf("%s: got %v want %v", c.name, err, c.want)
		}
	}
}

// A frame can claim 65,535 commands and carry none; the claim alone must not cost memory.
func TestDecodeDoesNotAllocateForClaimedCommands(t *testing.T) {
	frame := []byte{byte(MsgSubmit), 0, 0, 0, 0, 0xFF, 0xFF}
	const rounds = 100
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for range rounds {
		if _, err := Decode(frame); !errors.Is(err, ErrShortBuffer) {
			t.Fatalf("got %v, want ErrShortBuffer", err)
		}
	}
	runtime.ReadMemStats(&after)
	if perFrame := (after.TotalAlloc - before.TotalAlloc) / rounds; perFrame > 4096 {
		t.Fatalf("decoding a %d-byte frame allocated %d bytes", len(frame), perFrame)
	}
}

func TestBodyRoundTrip(t *testing.T) {
	bodies := []Body{
		Move{Flags: 1, Units: []uint16{1, 2}, X: -1, Y: 1 << 30},
		Attack{Units: []uint16{3}, Target: 9},
		Build{Hub: 1, Socket: 2, BuildingType: 3},
		Train{Building: 4, UnitType: 5, Count: 6},
		Terraform{Unit: 7, Cx: 8, Cy: 9, Radius: 3, Delta: -2},
		CastPower{Slot: 2, Cx: 1, Cy: 1, Cx2: 1, Cy2: 1},
		Stop{Units: []uint16{65535}},
	}
	for _, b := range bodies {
		c, err := NewCommand(3, b)
		if err != nil {
			t.Fatal(err)
		}
		got, err := DecodeBody(c)
		if err != nil {
			t.Fatalf("kind %d: %v", b.Kind(), err)
		}
		if !reflect.DeepEqual(got, b) {
			t.Fatalf("kind %d: got %+v want %+v", b.Kind(), got, b)
		}
	}
}

func TestBodyValidation(t *testing.T) {
	bad := []Body{
		Move{Units: nil},
		Move{Flags: 4, Units: []uint16{1}},
		Attack{Units: make([]uint16, 256)},
		CastPower{Slot: 4},
		Stop{},
	}
	for _, b := range bad {
		if _, err := NewCommand(0, b); !errors.Is(err, ErrInvalidBody) {
			t.Errorf("kind %d: expected ErrInvalidBody, got %v", b.Kind(), err)
		}
	}
	if _, err := DecodeBody(Command{Kind: 6, Body: []byte{0, 1, 0, 0, 0, 0, 0, 0, 0, 0}}); !errors.Is(err, ErrInvalidBody) {
		t.Errorf("castPower reserved byte must be 0: %v", err)
	}
	if _, err := DecodeBody(Command{Kind: 99}); !errors.Is(err, ErrInvalidBody) {
		t.Errorf("unknown kind: %v", err)
	}
}

func TestCheckVersions(t *testing.T) {
	ref := Versions{Protocol: ProtocolVersion, Sim: 3, Content: 0xABCD}
	cases := []struct {
		v    Versions
		ref  *Versions
		want RejectReason
	}{
		{Versions{Protocol: ProtocolVersion + 1}, nil, RejectProtocolMismatch},
		{Versions{Protocol: ProtocolVersion, Sim: 9}, nil, ""},
		{Versions{Protocol: ProtocolVersion, Sim: 4, Content: 0xABCD}, &ref, RejectSimMismatch},
		{Versions{Protocol: ProtocolVersion, Sim: 3, Content: 1}, &ref, RejectContentMismatch},
		{ref, &ref, ""},
	}
	for i, c := range cases {
		if got := CheckVersions(c.v, c.ref); got != c.want {
			t.Errorf("case %d: got %q want %q", i, got, c.want)
		}
	}
	if CloseCode(RejectProtocolMismatch) != 4000 || CloseCode(RejectMatchNotFound) != 4005 || CloseCode(RejectSetupMismatch) != 4006 || CloseCode(RejectServerDraining) != 4010 || CloseCode("x") != 4999 {
		t.Error("close codes")
	}
}

func FuzzDecode(f *testing.F) {
	f.Add([]byte{1, 0x2c, 1, 0, 0, 1, 0, 5, 1, 8, 0, 0xff, 0xff, 10, 0, 20, 0, 1, 1})
	f.Add([]byte{3, 0, 0, 0, 0, 0, 0, 0, 0})
	f.Fuzz(func(t *testing.T, b []byte) {
		msg, err := Decode(b)
		if err != nil {
			return
		}
		if tr, ok := msg.(Turn); ok {
			for _, c := range tr.Commands {
				_, _ = DecodeBody(c)
			}
		}
	})
}

func FuzzDecodeBody(f *testing.F) {
	seeds := []struct {
		player uint8
		body   Body
	}{
		{0, Move{Flags: FlagQueue, Units: []uint16{1, 2}, X: -1, Y: 1 << 16}},
		{1, Attack{Flags: 0, Units: []uint16{3}, Target: 9}},
		{2, Build{Hub: 1, Socket: 2, BuildingType: 3}},
		{3, Train{Building: 4, UnitType: 5, Count: 6}},
		{1, Terraform{Unit: NoUnit, Cx: 10, Cy: 20, Radius: 1, Delta: -1}},
		{0, CastPower{Slot: 2, Cx: 1, Cy: 2, Cx2: 3, Cy2: 4}},
		{4, Stop{Units: []uint16{65535}}},
	}
	for _, s := range seeds {
		if c, err := NewCommand(s.player, s.body); err == nil {
			f.Add(c.Kind, c.Player, c.Body)
		}
	}
	f.Add(uint8(6), uint8(0), []byte{0, 1, 0, 0, 0, 0, 0, 0, 0, 0})
	f.Add(uint8(1), uint8(0), []byte{0})
	f.Add(uint8(99), uint8(0), []byte{})
	f.Fuzz(func(t *testing.T, kind, player uint8, body []byte) {
		decoded, err := DecodeBody(Command{Kind: kind, Player: player, Body: body})
		if err != nil {
			return
		}
		re, err := NewCommand(player, decoded)
		if err != nil {
			t.Fatalf("round-trip NewCommand failed for kind %d: %v", kind, err)
		}
		if re.Kind != kind || re.Player != player || !bytes.Equal(re.Body, body) {
			t.Fatalf("round-trip mismatch for kind %d: got (%d,%d,%x) want (%d,%d,%x)", kind, re.Kind, re.Player, re.Body, kind, player, body)
		}
	})
}

func FuzzHandshake(f *testing.F) {
	f.Add([]byte(`{"type":"hello","protocolVersion":1,"simVersion":1,"contentVersion":123,"matchId":"m1","token":"","clientBuild":"dev"}`))
	f.Add([]byte(`{"type":"welcome","playerId":0,"descriptor":{},"resumeToken":"","tickHz":20,"inputDelayTicks":3,"hashIntervalTicks":50,"startTick":1}`))
	f.Add([]byte(`{"type":"reject","reason":"protocol_mismatch"}`))
	f.Add([]byte(`{}`))
	f.Add([]byte(`null`))
	ref := Versions{Protocol: ProtocolVersion, Sim: 1, Content: 123}
	f.Fuzz(func(t *testing.T, data []byte) {
		var h Hello
		if json.Unmarshal(data, &h) == nil {
			for _, reason := range []RejectReason{CheckVersions(h.Versions(), nil), CheckVersions(h.Versions(), &ref)} {
				if reason != "" && CloseCode(reason) == 4999 {
					t.Fatalf("CheckVersions returned unknown RejectReason %q", reason)
				}
			}
		}
		var w Welcome
		_ = json.Unmarshal(data, &w)
		var r Reject
		if json.Unmarshal(data, &r) == nil {
			code := CloseCode(r.Reason)
			if (code < 4000 || code > 4010) && code != 4999 {
				t.Fatalf("unexpected CloseCode %d for reason %q", code, r.Reason)
			}
		}
	})
}
