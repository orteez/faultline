package protocol

// MatchDescriptor v1 (ADR-0026). Mirrors packages/protocol/src/descriptor.ts.

import (
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"math"
	"regexp"
	"slices"
)

// Match modes.
const (
	Mode1v1  = "1v1"
	Mode2v2  = "2v2"
	Mode3v3  = "3v3"
	ModeCoop = "coop"
)

// Slot controllers.
const (
	ControllerHuman = "human"
	ControllerBot   = "bot"
)

// Descriptor limits.
const (
	MaxSlots          = 8
	MaxStartingSupply = 1_000_000
)

// ErrInvalidDescriptor is wrapped by every descriptor validation failure.
var ErrInvalidDescriptor = errors.New("protocol: invalid match descriptor")

// DescriptorIDPattern bounds every descriptor string. The charset needs no
// JSON escaping, so Go and TypeScript encode identical bytes.
var DescriptorIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,64}$`)

// Struct fields below are declared in sorted key order: encoding/json keeps
// declaration order, which makes json.Marshal the canonical encoding.

// MatchMap identifies the map; Hash is FNV-1a 32 of the FMAP bytes.
type MatchMap struct {
	Hash uint32 `json:"hash"`
	ID   string `json:"id"`
}

// MatchRules holds the rule flags.
type MatchRules struct {
	AllowUnitlessTerraform bool   `json:"allowUnitlessTerraform"`
	Disasters              string `json:"disasters"`
	Fog                    bool   `json:"fog"`
	StartingSupply         uint32 `json:"startingSupply"`
}

// MatchSlot is one player slot. Bot is set if and only if Controller is "bot".
type MatchSlot struct {
	Bot        string `json:"bot,omitempty"`
	Controller string `json:"controller"`
	Leader     string `json:"leader"`
	Slot       uint8  `json:"slot"`
	Team       uint8  `json:"team"`
}

// MatchVersions is the version triple inside a descriptor.
type MatchVersions struct {
	Content  uint32 `json:"content"`
	Protocol uint32 `json:"protocol"`
	Sim      uint32 `json:"sim"`
}

// MatchDescriptor is the one authoritative setup of a match.
type MatchDescriptor struct {
	Map      MatchMap      `json:"map"`
	MatchID  string        `json:"matchId"`
	Mode     string        `json:"mode"`
	Rules    MatchRules    `json:"rules"`
	Seed     uint32        `json:"seed"`
	Slots    []MatchSlot   `json:"slots"`
	V        int           `json:"v"`
	Versions MatchVersions `json:"versions"`
}

// Encode validates d and returns its canonical bytes.
func (d MatchDescriptor) Encode() ([]byte, error) {
	b, err := json.Marshal(d)
	if err != nil {
		return nil, err
	}
	if _, err := ParseDescriptor(b); err != nil {
		return nil, err
	}
	return b, nil
}

// Hash is FNV-1a 32 of the canonical encoding.
func (d MatchDescriptor) Hash() (uint32, error) {
	b, err := d.Encode()
	if err != nil {
		return 0, err
	}
	h := fnv.New32a()
	_, _ = h.Write(b)
	return h.Sum32(), nil
}

// fields reads an untrusted JSON object, keeping the first error.
type fields struct{ err error }

func (f *fields) fail(format string, args ...any) {
	if f.err == nil {
		f.err = fmt.Errorf("%w: "+format, append([]any{ErrInvalidDescriptor}, args...)...)
	}
}

func (f *fields) object(v any, path string, keys []string, optional ...string) map[string]any {
	o, ok := v.(map[string]any)
	if !ok {
		f.fail("%s must be an object", path)
		return map[string]any{}
	}
	for k := range o {
		if !slices.Contains(keys, k) && !slices.Contains(optional, k) {
			f.fail("%s has unknown key %q", path, k)
		}
	}
	for _, k := range keys {
		if _, ok := o[k]; !ok {
			f.fail("%s.%s is missing", path, k)
		}
	}
	return o
}

func (f *fields) integer(v any, path string, lo, hi float64) int64 {
	n, ok := v.(float64)
	if !ok || n != math.Trunc(n) || n < lo || n > hi {
		f.fail("%s must be an integer %.0f..%.0f", path, lo, hi)
		return 0
	}
	return int64(n)
}

func (f *fields) u32(v any, path string) uint32 {
	return uint32(f.integer(v, path, 0, math.MaxUint32))
}

func (f *fields) id(v any, path string) string {
	s, ok := v.(string)
	if !ok || !DescriptorIDPattern.MatchString(s) {
		f.fail("%s is not a valid id", path)
	}
	return s
}

func (f *fields) oneOf(v any, path string, values ...string) string {
	s, ok := v.(string)
	if !ok || !slices.Contains(values, s) {
		f.fail("%s must be one of %v", path, values)
	}
	return s
}

// ParseDescriptor strictly validates untrusted JSON. Unknown keys are rejected.
func ParseDescriptor(data []byte) (MatchDescriptor, error) {
	var raw any
	if err := json.Unmarshal(data, &raw); err != nil {
		return MatchDescriptor{}, fmt.Errorf("%w: %v", ErrInvalidDescriptor, err)
	}
	f := &fields{}
	o := f.object(raw, "$", []string{"v", "matchId", "versions", "seed", "mode", "map", "slots", "rules"})
	versions := f.object(o["versions"], "versions", []string{"sim", "protocol", "content"})
	mp := f.object(o["map"], "map", []string{"id", "hash"})
	rules := f.object(o["rules"], "rules", []string{"disasters", "startingSupply", "allowUnitlessTerraform", "fog"})
	d := MatchDescriptor{
		V:       int(f.integer(o["v"], "v", 1, 1)),
		MatchID: f.id(o["matchId"], "matchId"),
		Versions: MatchVersions{
			Sim:      f.u32(versions["sim"], "versions.sim"),
			Protocol: f.u32(versions["protocol"], "versions.protocol"),
			Content:  f.u32(versions["content"], "versions.content"),
		},
		Seed: f.u32(o["seed"], "seed"),
		Mode: f.oneOf(o["mode"], "mode", Mode1v1, Mode2v2, Mode3v3, ModeCoop),
		Map:  MatchMap{ID: f.id(mp["id"], "map.id"), Hash: f.u32(mp["hash"], "map.hash")},
		Rules: MatchRules{
			Disasters:      f.oneOf(rules["disasters"], "rules.disasters", "off", "light", "chaos"),
			StartingSupply: uint32(f.integer(rules["startingSupply"], "rules.startingSupply", 0, MaxStartingSupply)),
		},
	}
	allow, ok := rules["allowUnitlessTerraform"].(bool)
	if !ok {
		f.fail("rules.allowUnitlessTerraform must be a boolean")
	}
	d.Rules.AllowUnitlessTerraform = allow
	fog, ok := rules["fog"].(bool)
	if !ok {
		f.fail("rules.fog must be a boolean")
	}
	d.Rules.Fog = fog

	slots, ok := o["slots"].([]any)
	if !ok || len(slots) < 1 || len(slots) > MaxSlots {
		f.fail("slots must have 1..%d entries", MaxSlots)
		return MatchDescriptor{}, f.err
	}
	var teams [MaxSlots]int
	for i, v := range slots {
		path := fmt.Sprintf("slots[%d]", i)
		s := f.object(v, path, []string{"slot", "team", "leader", "controller"}, "bot")
		slot := MatchSlot{
			Slot:       uint8(f.integer(s["slot"], path+".slot", float64(i), float64(i))),
			Team:       uint8(f.integer(s["team"], path+".team", 0, MaxSlots-1)),
			Leader:     f.id(s["leader"], path+".leader"),
			Controller: f.oneOf(s["controller"], path+".controller", ControllerHuman, ControllerBot),
		}
		bot, hasBot := s["bot"]
		if hasBot != (slot.Controller == ControllerBot) {
			f.fail("%s.bot is for bot slots only", path)
		} else if hasBot {
			slot.Bot = f.id(bot, path+".bot")
		}
		teams[slot.Team%MaxSlots]++
		d.Slots = append(d.Slots, slot)
	}
	if size := map[string]int{Mode1v1: 2, Mode2v2: 4, Mode3v3: 6}[d.Mode]; size != 0 &&
		(len(d.Slots) != size || teams[0] != size/2 || teams[1] != size/2) {
		f.fail("%s needs %d slots split evenly between teams 0 and 1", d.Mode, size)
	}
	if f.err != nil {
		return MatchDescriptor{}, f.err
	}
	return d, nil
}
