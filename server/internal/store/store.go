// Package store holds the two persistence seams of the api (ADR-0031):
// MatchStore and BlobStore, with in-memory and data-directory implementations.
//
// Every implementation must pass the shared suite in package storetest, so the
// Postgres and object storage versions (v0.5) are tested by the same cases.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
)

var (
	// ErrNotFound means no record or blob exists under the id.
	ErrNotFound = errors.New("store: not found")
	// ErrExists means a write-once record or blob already exists.
	ErrExists = errors.New("store: already exists")
	// ErrNoSpace means the blob cannot fit in the quota even after eviction.
	ErrNoSpace = errors.New("store: quota exceeded")
	// ErrInvalidID means the id or kind is not usable as a storage key.
	ErrInvalidID = errors.New("store: invalid id")
)

// Kind is a blob namespace with its own share of the quota. KindReplay and
// KindDesync hold trusted data: replays from the relay, and desync reports a
// signed-in player filed for a known match. The player kinds hold whatever
// anyone else sends; they are the only blobs ever evicted to make room for
// another kind.
type Kind string

const (
	KindReplay       Kind = "replay"
	KindDesync       Kind = "desync"
	KindPlayer       Kind = "player"        // player replay uploads
	KindPlayerDesync Kind = "player-desync" // uncorroborated desync reports
)

// kinds lists every kind, the player ones first.
var kinds = []Kind{KindPlayer, KindPlayerDesync, KindReplay, KindDesync}

// playerKinds are evicted when the total quota is full.
var playerKinds = kinds[:2]

const (
	// DefaultQuotaBytes is the default disk quota (ADR-0031).
	DefaultQuotaBytes int64 = 10 << 30
	// DefaultMemoryQuotaBytes bounds the in-memory store used without a data dir.
	DefaultMemoryQuotaBytes int64 = 256 << 20

	// BlobOverhead is charged per blob on top of its payload, so that many tiny
	// blobs cannot use unbounded disk blocks and index memory.
	BlobOverhead int64 = 4096

	// desyncShare reserves quota/desyncShare for desync reports: replays get the
	// rest, so neither can push the other out.
	desyncShare = 10
	// playerShare caps each player kind at quota/playerShare.
	playerShare = 20

	maxIDLen = 64
)

// Blob is one stored object.
type Blob struct {
	Data        []byte
	ContentType string
}

// BlobStore stores replays and desync reports under a quota. Implementations
// are safe for concurrent use and never retain or return aliased slices.
type BlobStore interface {
	// Create stores a new blob, or returns ErrExists.
	Create(ctx context.Context, kind Kind, id string, b Blob) error
	// Put stores a blob, replacing any previous one under the same id.
	Put(ctx context.Context, kind Kind, id string, b Blob) error
	// Get returns a blob, or ErrNotFound.
	Get(ctx context.Context, kind Kind, id string) (Blob, error)
	// Count returns the number of stored blobs of a kind.
	Count(ctx context.Context, kind Kind) (int, error)
	// Newest returns the ids of up to n most recently written blobs of a kind,
	// oldest first.
	Newest(ctx context.Context, kind Kind, n int) ([]string, error)
}

// Versions is the (sim, protocol, content) triple of a match.
type Versions struct {
	Sim      int    `json:"sim"`
	Protocol int    `json:"protocol"`
	Content  uint32 `json:"content"`
}

// Result is the outcome of a match (ADR-0030).
type Result struct {
	WinnerTeam int    `json:"winnerTeam"`
	Reason     string `json:"reason"`
	Tick       int64  `json:"tick"`
	Hash       uint32 `json:"hash"`
	EndedAt    int64  `json:"endedAt"`
	// WinReason is the win condition when Reason is "result".
	WinReason   string          `json:"winReason,omitempty"`
	Started     bool            `json:"started"`
	StartedAt   int64           `json:"startedAt,omitempty"`
	Desyncs     json.RawMessage `json:"desyncs,omitempty"`
	LockedSlots []int           `json:"lockedSlots,omitempty"`
}

func (r Result) clone() Result {
	r.Desyncs = slices.Clone(r.Desyncs)
	r.LockedSlots = slices.Clone(r.LockedSlots)
	return r
}

// Match is the durable record of a launched match.
type Match struct {
	ID         string   `json:"id"`
	MapID      string   `json:"mapId"`
	Mode       string   `json:"mode"`
	MaxPlayers int      `json:"maxPlayers"`
	Versions   Versions `json:"versions"`
	CreatedAt  int64    `json:"createdAt"`
	// Descriptor is the canonical MatchDescriptor frozen at launch (ADR-0026).
	Descriptor json.RawMessage `json:"descriptor,omitempty"`
	Result     *Result         `json:"result,omitempty"`
}

// MatchStore is the append-only record of matches and their results.
type MatchStore interface {
	// Create records a match (Result is ignored), or returns ErrExists.
	Create(ctx context.Context, m Match) error
	// Get returns a match with its result if recorded, or ErrNotFound.
	Get(ctx context.Context, id string) (Match, error)
	// RecordResult records a result once. It returns ErrNotFound for an unknown
	// match and ErrExists for a second write.
	RecordResult(ctx context.Context, id string, r Result) error
}

// ValidID reports whether id is safe as a file name and object key.
func ValidID(id string) bool {
	if id == "" || len(id) > maxIDLen {
		return false
	}
	for i := range len(id) {
		c := id[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		if !isAlpha && !isDigit && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

func validKey(kind Kind, id string) error {
	if !slices.Contains(kinds, kind) || !ValidID(id) {
		return ErrInvalidID
	}
	return nil
}
