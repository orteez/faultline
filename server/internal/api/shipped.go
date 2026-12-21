package api

// What a launched match may be built from. The data is owned by packages/content
// and maps/; shipped_test.go fails when these copies drift.

// shippedMap is a map that ships with the game (maps/index.json).
type shippedMap struct {
	hash    uint32 // FNV-1a 32 of the FMAP bytes
	players int    // spawn positions
}

var shippedMaps = map[string]shippedMap{
	"sunlit-canyon":  {hash: 0x3999d151, players: 2},
	"crystal-marsh":  {hash: 0xa60c4c8f, players: 2},
	"snow-ridge":     {hash: 0x37443d83, players: 4},
	"overgrown-city": {hash: 0x44a9ccb6, players: 6},
}

// leaderIDs mirrors packages/content/src/leaders.ts.
var leaderIDs = map[string]bool{
	"terra": true, "rook": true, "kade": true, "sylva": true, "mara": true, "vex": true,
}

const defaultLeader = "terra"

// Rules of every online match.
const (
	startingSupply         = 600
	allowUnitlessTerraform = true
)
