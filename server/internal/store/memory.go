package store

import (
	"context"
	"slices"
	"sync"
	"time"
)

// Options configures a store. Zero values take defaults.
type Options struct {
	// QuotaBytes bounds blob storage.
	QuotaBytes int64
	// Now is the clock used to date blobs.
	Now func() time.Time
	// MatchRetention bounds how many recent matches Get and RecordResult can
	// see. Older records stay in the file but leave the in-memory index.
	MatchRetention int
}

// DefaultMatchRetention is far more than the matches that can be live at once.
const DefaultMatchRetention = 10_000

func (o Options) withDefaults(quota int64) Options {
	if o.QuotaBytes <= 0 {
		o.QuotaBytes = quota
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.MatchRetention <= 0 {
		o.MatchRetention = DefaultMatchRetention
	}
	return o
}

// MemoryBlobStore keeps blobs in memory, for development without a data dir.
type MemoryBlobStore struct {
	mu    sync.Mutex
	now   func() time.Time
	index *quotaIndex
	blobs map[Kind]map[string]Blob
}

// NewMemoryBlobStore returns an empty store.
func NewMemoryBlobStore(o Options) *MemoryBlobStore {
	o = o.withDefaults(DefaultMemoryQuotaBytes)
	blobs := make(map[Kind]map[string]Blob, len(kinds))
	for _, k := range kinds {
		blobs[k] = map[string]Blob{}
	}
	return &MemoryBlobStore{now: o.Now, index: newQuotaIndex(o.QuotaBytes), blobs: blobs}
}

// Create implements BlobStore.
func (s *MemoryBlobStore) Create(_ context.Context, kind Kind, id string, b Blob) error {
	return s.write(kind, id, b, true)
}

// Put implements BlobStore.
func (s *MemoryBlobStore) Put(_ context.Context, kind Kind, id string, b Blob) error {
	return s.write(kind, id, b, false)
}

func (s *MemoryBlobStore) write(kind Kind, id string, b Blob, exclusive bool) error {
	if err := validKey(kind, id); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if exclusive && s.index.has(kind, id) {
		return ErrExists
	}
	charge := int64(len(b.Data)+len(b.ContentType)) + BlobOverhead
	err := s.index.reserve(kind, id, charge, func(k Kind, victim string) error {
		delete(s.blobs[k], victim)
		return nil
	})
	if err != nil {
		return err
	}
	s.blobs[kind][id] = Blob{Data: append([]byte(nil), b.Data...), ContentType: b.ContentType}
	s.index.add(kind, blobMeta{id: id, charge: charge, modNano: s.now().UnixNano()})
	return nil
}

// Get implements BlobStore.
func (s *MemoryBlobStore) Get(_ context.Context, kind Kind, id string) (Blob, error) {
	if err := validKey(kind, id); err != nil {
		return Blob{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.blobs[kind][id]
	if !ok {
		return Blob{}, ErrNotFound
	}
	b.Data = append([]byte(nil), b.Data...)
	return b, nil
}

// Count implements BlobStore.
func (s *MemoryBlobStore) Count(_ context.Context, kind Kind) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.index.count(kind), nil
}

// Newest implements BlobStore.
func (s *MemoryBlobStore) Newest(_ context.Context, kind Kind, n int) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.index.newest(kind, n), nil
}

// MemoryMatchStore keeps the most recent matches in memory.
type MemoryMatchStore struct {
	mu        sync.Mutex
	retention int
	matches   map[string]Match
	order     []string // oldest first
}

// NewMemoryMatchStore returns an empty store.
func NewMemoryMatchStore(o Options) *MemoryMatchStore {
	o = o.withDefaults(DefaultMemoryQuotaBytes)
	return &MemoryMatchStore{retention: o.MatchRetention, matches: make(map[string]Match)}
}

// Create implements MatchStore.
func (s *MemoryMatchStore) Create(_ context.Context, m Match) error {
	if !ValidID(m.ID) {
		return ErrInvalidID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.matches[m.ID]; ok {
		return ErrExists
	}
	m.Result = nil
	m.Descriptor = slices.Clone(m.Descriptor)
	s.matches[m.ID] = m
	s.order = append(s.order, m.ID)
	if len(s.order) > s.retention {
		delete(s.matches, s.order[0])
		s.order = s.order[1:]
	}
	return nil
}

// Get implements MatchStore.
func (s *MemoryMatchStore) Get(_ context.Context, id string) (Match, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.matches[id]
	if !ok {
		return Match{}, ErrNotFound
	}
	m.Descriptor = slices.Clone(m.Descriptor)
	if m.Result != nil {
		r := m.Result.clone()
		m.Result = &r
	}
	return m, nil
}

// RecordResult implements MatchStore.
func (s *MemoryMatchStore) RecordResult(_ context.Context, id string, r Result) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.matches[id]
	if !ok {
		return ErrNotFound
	}
	if m.Result != nil {
		return ErrExists
	}
	r = r.clone()
	m.Result = &r
	s.matches[id] = m
	return nil
}
