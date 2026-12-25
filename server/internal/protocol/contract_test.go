package protocol

import (
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// descriptor.json and control.json are shared with packages/protocol tests.

type descriptorVector struct {
	Name      string `json:"name"`
	Canonical string `json:"canonical"`
	Hash      uint32 `json:"hash"`
}

type jsonVector struct {
	Name string `json:"name"`
	JSON string `json:"json"`
}

type descriptorFile struct {
	ProtocolVersion int                `json:"protocolVersion"`
	Valid           []descriptorVector `json:"valid"`
	Invalid         []jsonVector       `json:"invalid"`
}

type controlFile struct {
	ProtocolVersion int          `json:"protocolVersion"`
	Valid           []jsonVector `json:"valid"`
	Invalid         []jsonVector `json:"invalid"`
}

func sampleDescriptor(mode string, n int) MatchDescriptor {
	d := MatchDescriptor{
		V:        1,
		MatchID:  "m_01-AB.c:9",
		Versions: MatchVersions{Sim: 6, Protocol: ProtocolVersion, Content: 0x89ABCDEF},
		Seed:     0xFFFFFFFF,
		Mode:     mode,
		Map:      MatchMap{ID: "sunlit-canyon", Hash: 0x811C9DC5},
		Rules:    MatchRules{Disasters: "light", StartingSupply: 600},
	}
	for i := range n {
		d.Slots = append(d.Slots, MatchSlot{Slot: uint8(i), Team: uint8(i * 2 / n), Leader: "terra", Controller: ControllerHuman})
	}
	return d
}

func buildDescriptorFile(t *testing.T) descriptorFile {
	t.Helper()
	coop := sampleDescriptor(ModeCoop, 4)
	coop.Slots[2].Controller, coop.Slots[2].Bot = ControllerBot, "hard"
	coop.Slots[3].Controller, coop.Slots[3].Bot = ControllerBot, "brutal"
	coop.Rules.AllowUnitlessTerraform = true
	coop.Rules.Fog = true
	f := descriptorFile{ProtocolVersion: ProtocolVersion}
	for _, v := range []struct {
		name string
		d    MatchDescriptor
	}{{"1v1", sampleDescriptor(Mode1v1, 2)}, {"3v3", sampleDescriptor(Mode3v3, 6)}, {"coop_bots", coop}} {
		b, err := v.d.Encode()
		if err != nil {
			t.Fatal(err)
		}
		h, err := v.d.Hash()
		if err != nil {
			t.Fatal(err)
		}
		f.Valid = append(f.Valid, descriptorVector{v.name, string(b), h})
	}
	base := f.Valid[0].Canonical
	for _, m := range []struct{ name, old, new string }{
		{"unknown_key", `"v":1,`, `"v":1,"x":0,`},
		{"missing_seed", `"seed":4294967295,`, ``},
		{"wrong_version", `"v":1,`, `"v":2,`},
		{"seed_too_big", `"seed":4294967295`, `"seed":4294967296`},
		{"seed_fraction", `"seed":4294967295`, `"seed":1.5`},
		{"seed_string", `"seed":4294967295`, `"seed":"1"`},
		{"bad_mode", `"mode":"1v1"`, `"mode":"4v4"`},
		{"mode_slot_count", `"mode":"1v1"`, `"mode":"2v2"`},
		{"one_team", `"slot":1,"team":1`, `"slot":1,"team":0`},
		{"slot_order", `"slot":1,`, `"slot":0,`},
		{"human_with_bot", `"controller":"human"`, `"bot":"easy","controller":"human"`},
		{"bot_without_name", `"controller":"human"`, `"controller":"bot"`},
		{"id_needs_escaping", `"leader":"terra"`, `"leader":"a<b"`},
		{"key_case", `"matchId"`, `"matchID"`},
		{"null_slot", `"slots":[`, `"slots":[null,`},
		{"supply_too_big", `"startingSupply":600`, `"startingSupply":1000001`},
		{"flag_not_bool", `"allowUnitlessTerraform":false`, `"allowUnitlessTerraform":0`},
		{"fog_not_bool", `"fog":false`, `"fog":0`},
		{"fog_null", `"fog":false`, `"fog":null`},
		{"fog_missing", `"fog":false,`, ``},
	} {
		s := strings.Replace(base, m.old, m.new, 1)
		if s == base {
			t.Fatalf("%s: mutation did not apply", m.name)
		}
		f.Invalid = append(f.Invalid, jsonVector{m.name, s})
	}
	return f
}

func buildControlFile(t *testing.T) controlFile {
	t.Helper()
	f := controlFile{ProtocolVersion: ProtocolVersion}
	for _, v := range []struct {
		name string
		msg  any
	}{
		{"resume_state_empty", ResumeState{Type: "resumeState", CurrentTurn: 7}},
		{"resume_state", ResumeState{Type: "resumeState", Tick: 1200, Hash: 0xDEADBEEF, Data: []byte("FLS1\x00\x01"), CurrentTurn: 1300}},
		{"snapshot_rejected", SnapshotRejected{Type: "snapshotRejected", Tick: 1200, Hash: 1}},
		{"caught_up", CaughtUp{Type: "caughtUp", Tick: 1300, Hash: 0xFFFFFFFF}},
		{"match_result_draw", MatchResult{Type: "matchResult", Tick: 72000, WinnerTeam: -1, Reason: "timeout", Hash: 5}},
		{"match_end", MatchEnd{Type: "matchEnd", Reason: EndDesync, WinnerTeam: -1, Tick: 50}},
		{"bot_host", BotHost{Type: "botHost", Slot: 3, Bot: "hard"}},
		{"bot_host_end", BotHostEnd{Type: "botHostEnd", Slot: 3}},
		{"player_quiet", PlayerQuiet{Type: "playerQuiet", Slot: 1, TakeoverInMs: 6980}},
		{"player_quiet_zero", PlayerQuiet{Type: "playerQuiet", Slot: 7}},
	} {
		b, err := json.Marshal(v.msg)
		if err != nil {
			t.Fatal(err)
		}
		f.Valid = append(f.Valid, jsonVector{v.name, string(b)})
	}
	for _, v := range []jsonVector{
		{"not_object", `[]`},
		{"unknown_type", `{"type":"nope"}`},
		{"missing_data", `{"type":"resumeState","tick":0,"hash":0,"currentTurn":0}`},
		{"null_data_with_tick", `{"type":"resumeState","tick":50,"hash":0,"data":null,"currentTurn":60}`},
		{"data_not_base64", `{"type":"resumeState","tick":50,"hash":1,"data":"a b=","currentTurn":60}`},
		{"data_empty", `{"type":"resumeState","tick":50,"hash":1,"data":"","currentTurn":60}`},
		{"negative_tick", `{"type":"caughtUp","tick":-1,"hash":0}`},
		{"hash_too_big", `{"type":"snapshotRejected","tick":1,"hash":4294967296}`},
		{"bad_team", `{"type":"matchResult","tick":1,"winnerTeam":8,"reason":"control","hash":1}`},
		{"bad_result_reason", `{"type":"matchResult","tick":1,"winnerTeam":0,"reason":"desync","hash":1}`},
		{"bad_end_reason", `{"type":"matchEnd","reason":"timeout","winnerTeam":0,"tick":1}`},
		{"key_case", `{"type":"caughtUp","Tick":1,"hash":0}`},
		{"bot_host_bad_slot", `{"type":"botHost","slot":8,"bot":"hard"}`},
		{"bot_host_no_bot", `{"type":"botHost","slot":1}`},
		{"bot_host_end_no_slot", `{"type":"botHostEnd"}`},
		{"player_quiet_bad_slot", `{"type":"playerQuiet","slot":8,"takeoverInMs":1}`},
		{"player_quiet_negative_ms", `{"type":"playerQuiet","slot":1,"takeoverInMs":-1}`},
		{"player_quiet_fraction_ms", `{"type":"playerQuiet","slot":1,"takeoverInMs":1.5}`},
		{"player_quiet_no_ms", `{"type":"playerQuiet","slot":1}`},
	} {
		f.Invalid = append(f.Invalid, v)
	}
	return f
}

// checkVectorFile rewrites (with -update) or compares a shared vector file.
func checkVectorFile[T any](t *testing.T, name string, want T) {
	t.Helper()
	path := filepath.Join("testdata", name)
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
	var got T
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s drifted; if the wire change is intended bump ProtocolVersion and rerun with -update", name)
	}
}

func TestDescriptorVectors(t *testing.T) {
	f := buildDescriptorFile(t)
	checkVectorFile(t, "descriptor.json", f)
	for _, v := range f.Valid {
		d, err := ParseDescriptor([]byte(v.Canonical))
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		// Canonical means sorted keys: a map re-marshal must not move anything.
		var m map[string]any
		if err := json.Unmarshal([]byte(v.Canonical), &m); err != nil {
			t.Fatal(err)
		}
		sorted, _ := json.Marshal(m)
		enc, err := d.Encode()
		if err != nil || string(enc) != v.Canonical || string(sorted) != v.Canonical {
			t.Fatalf("%s: not canonical: %s / %s (%v)", v.Name, enc, sorted, err)
		}
	}
	for _, v := range f.Invalid {
		if _, err := ParseDescriptor([]byte(v.JSON)); !errors.Is(err, ErrInvalidDescriptor) {
			t.Errorf("%s: got %v", v.Name, err)
		}
	}
}

// The vectors are built from the structs, so a field added to an existing message
// changes one and fails. An omitted zero field would not (ADR-0038 §4).
func TestControlStructsNeverOmitFields(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "control.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	fields := 0
	ast.Inspect(file, func(n ast.Node) bool {
		f, ok := n.(*ast.Field)
		if !ok || f.Tag == nil {
			return true
		}
		fields++
		if strings.Contains(f.Tag.Value, ",omit") {
			t.Errorf("control.go: field %s is tagged %s; control messages write every field", f.Names, f.Tag.Value)
		}
		return true
	})
	if fields == 0 {
		t.Fatal("found no tagged field in control.go")
	}
}

func TestControlVectors(t *testing.T) {
	f := buildControlFile(t)
	checkVectorFile(t, "control.json", f)
	for _, v := range f.Valid {
		msg, err := ParseControl([]byte(v.JSON))
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		if b, _ := json.Marshal(msg); string(b) != v.JSON {
			t.Fatalf("%s: round-trip %s != %s", v.Name, b, v.JSON)
		}
	}
	for _, v := range f.Invalid {
		if _, err := ParseControl([]byte(v.JSON)); !errors.Is(err, ErrInvalidControl) {
			t.Errorf("%s: got %v", v.Name, err)
		}
	}
}

func FuzzDescriptor(f *testing.F) {
	for _, d := range []MatchDescriptor{sampleDescriptor(Mode1v1, 2), sampleDescriptor(ModeCoop, 8)} {
		b, err := d.Encode()
		if err != nil {
			f.Fatal(err)
		}
		f.Add(b)
	}
	f.Add([]byte(`null`))
	f.Fuzz(func(t *testing.T, data []byte) {
		d, err := ParseDescriptor(data)
		if err != nil {
			if !errors.Is(err, ErrInvalidDescriptor) {
				t.Fatalf("untyped error %v", err)
			}
			return
		}
		enc, err := d.Encode()
		if err != nil {
			t.Fatalf("re-encode: %v", err)
		}
		again, err := ParseDescriptor(enc)
		if err != nil || !reflect.DeepEqual(again, d) {
			t.Fatalf("round-trip: %+v != %+v (%v)", again, d, err)
		}
	})
}

func FuzzControl(f *testing.F) {
	f.Add([]byte(`{"type":"resumeState","tick":0,"hash":0,"data":null,"currentTurn":1}`))
	f.Add([]byte(`{"type":"matchResult","tick":1,"winnerTeam":-1,"reason":"control","hash":1}`))
	f.Add([]byte(`{"type":"caughtUp","tick":1,"hash":2}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		msg, err := ParseControl(data)
		if err != nil {
			if !errors.Is(err, ErrInvalidControl) {
				t.Fatalf("untyped error %v", err)
			}
			return
		}
		b, err := json.Marshal(msg)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := ParseControl(b); err != nil {
			t.Fatalf("re-parse %s: %v", b, err)
		}
	})
}
