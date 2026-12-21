package api

import (
	"encoding/json"
	"maps"
	"os"
	"regexp"
	"slices"
	"strconv"
	"testing"
)

func TestShippedMapsMatchIndex(t *testing.T) {
	raw, err := os.ReadFile("../../../maps/index.json")
	if err != nil {
		t.Fatal(err)
	}
	var index struct {
		Maps []struct {
			ID      string `json:"id"`
			Players int    `json:"players"`
			Hash    string `json:"hash"`
		} `json:"maps"`
	}
	if err := json.Unmarshal(raw, &index); err != nil {
		t.Fatal(err)
	}
	want := map[string]shippedMap{}
	for _, m := range index.Maps {
		h, err := strconv.ParseUint(m.Hash, 16, 32)
		if err != nil {
			t.Fatal(err)
		}
		want[m.ID] = shippedMap{hash: uint32(h), players: m.Players}
	}
	if !maps.Equal(want, shippedMaps) {
		t.Fatalf("shippedMaps = %v, maps/index.json says %v", shippedMaps, want)
	}
}

func TestLeaderIDsMatchContent(t *testing.T) {
	raw, err := os.ReadFile("../../../packages/content/src/leaders.ts")
	if err != nil {
		t.Fatal(err)
	}
	// Leaders, unlike powers, have a faction.
	var want []string
	for _, m := range regexp.MustCompile(`id: "([a-z]+)",\s+name: "[^"]*",\s+title: "[^"]*",\s+faction:`).FindAllSubmatch(raw, -1) {
		want = append(want, string(m[1]))
	}
	slices.Sort(want)
	if got := slices.Sorted(maps.Keys(leaderIDs)); !slices.Equal(got, want) {
		t.Fatalf("leaderIDs = %v, content has %v", got, want)
	}
}
