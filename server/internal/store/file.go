package store

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	blobExt   = ".bin"
	typeExt   = ".ct"
	tmpPrefix = ".tmp-"

	// legacyPlayerPrefix starts the ids of player uploads that older versions
	// stored beside the official replays.
	legacyPlayerPrefix = "u_"

	defaultContentType = "application/octet-stream"
)

// FileBlobStore keeps each blob as <id>.bin with its content type in <id>.ct.
// Official replays live in the data dir itself (the pre-ADR-0031 layout) and
// every other kind in <dir>/<kind>. A blob's age is its file modification time.
type FileBlobStore struct {
	mu    sync.Mutex
	dir   string
	now   func() time.Time
	index *quotaIndex
}

// OpenFileBlobStore indexes the blobs already in dir and applies the quota to
// them. The caller holds the data dir lock (LockDir).
func OpenFileBlobStore(dir string, o Options) (*FileBlobStore, error) {
	o = o.withDefaults(DefaultQuotaBytes)
	s := &FileBlobStore{dir: filepath.Clean(dir), now: o.Now, index: newQuotaIndex(o.QuotaBytes)}
	if err := s.moveLegacyUploads(); err != nil {
		return nil, err
	}
	for _, kind := range kinds {
		if err := s.scan(kind); err != nil {
			return nil, err
		}
	}
	// A lowered quota takes effect at start.
	for _, kind := range kinds {
		for s.index.used[kind] > s.index.kindLimit(kind) {
			if err := s.index.evictOldest(kind, "", "", s.drop); err != nil {
				return nil, err
			}
		}
	}
	for _, kind := range playerKinds {
		for s.index.total() > s.index.quota && s.index.count(kind) > 0 {
			if err := s.index.evictOldest(kind, "", "", s.drop); err != nil {
				return nil, err
			}
		}
	}
	return s, nil
}

func (s *FileBlobStore) kindDir(kind Kind) string {
	if kind == KindReplay {
		return s.dir
	}
	return filepath.Join(s.dir, string(kind))
}

func (s *FileBlobStore) moveLegacyUploads() error {
	old, err := filepath.Glob(filepath.Join(s.dir, legacyPlayerPrefix+"*"))
	if err != nil || len(old) == 0 {
		return err
	}
	dir := s.kindDir(KindPlayer)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("store: create %s dir: %w", KindPlayer, err)
	}
	for _, path := range old {
		if err := os.Rename(path, filepath.Join(dir, filepath.Base(path))); err != nil {
			return fmt.Errorf("store: move player upload: %w", err)
		}
	}
	return nil
}

func (s *FileBlobStore) path(kind Kind, id, ext string) string {
	return filepath.Join(s.kindDir(kind), id+ext)
}

// scan indexes one kind's directory and removes leftovers of interrupted writes.
func (s *FileBlobStore) scan(kind Kind) error {
	dir := s.kindDir(kind)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("store: create %s dir: %w", kind, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return fmt.Errorf("store: read %s dir: %w", kind, err)
	}
	sizes := make(map[string]int64) // content type files by id
	var blobs []blobMeta
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasPrefix(name, tmpPrefix) {
			_ = os.Remove(filepath.Join(dir, name))
			continue
		}
		ext := filepath.Ext(name)
		id := strings.TrimSuffix(name, ext)
		if (ext != blobExt && ext != typeExt) || !ValidID(id) {
			continue
		}
		info, err := e.Info()
		if err != nil {
			return fmt.Errorf("store: stat %s: %w", name, err)
		}
		if ext == typeExt {
			sizes[id] = info.Size()
			continue
		}
		blobs = append(blobs, blobMeta{id: id, charge: info.Size() + BlobOverhead, modNano: info.ModTime().UnixNano()})
	}
	sort.Slice(blobs, func(i, j int) bool {
		if blobs[i].modNano != blobs[j].modNano {
			return blobs[i].modNano < blobs[j].modNano
		}
		return blobs[i].id < blobs[j].id
	})
	for _, b := range blobs {
		b.charge += sizes[b.id]
		delete(sizes, b.id)
		s.index.add(kind, b)
	}
	for id := range sizes { // content type without data
		_ = os.Remove(s.path(kind, id, typeExt))
	}
	return nil
}

func (s *FileBlobStore) drop(kind Kind, id string) error {
	// Data first: a reader never sees a blob without its content type.
	for _, ext := range []string{blobExt, typeExt} {
		if err := os.Remove(s.path(kind, id, ext)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("store: evict %s: %w", kind, err)
		}
	}
	return nil
}

// Create implements BlobStore.
func (s *FileBlobStore) Create(_ context.Context, kind Kind, id string, b Blob) error {
	return s.write(kind, id, b, true)
}

// Put implements BlobStore.
func (s *FileBlobStore) Put(_ context.Context, kind Kind, id string, b Blob) error {
	return s.write(kind, id, b, false)
}

func (s *FileBlobStore) write(kind Kind, id string, b Blob, exclusive bool) error {
	if err := validKey(kind, id); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if exclusive && s.index.has(kind, id) {
		return ErrExists
	}
	charge := int64(len(b.Data)+len(b.ContentType)) + BlobOverhead
	if err := s.index.reserve(kind, id, charge, s.drop); err != nil {
		return err
	}
	now := s.now()
	dir := s.kindDir(kind)
	// Content type first, so readers that find .bin always see .ct.
	err := writeFileAtomic(dir, s.path(kind, id, typeExt), []byte(b.ContentType), now)
	if err == nil {
		err = writeFileAtomic(dir, s.path(kind, id, blobExt), b.Data, now)
	}
	if err != nil {
		// A replaced blob may now have a mismatched content type; drop both.
		_ = s.drop(kind, id)
		s.index.remove(kind, id)
		return fmt.Errorf("store: write %s: %w", kind, err)
	}
	s.index.add(kind, blobMeta{id: id, charge: charge, modNano: now.UnixNano()})
	return nil
}

// Get implements BlobStore.
func (s *FileBlobStore) Get(_ context.Context, kind Kind, id string) (Blob, error) {
	if err := validKey(kind, id); err != nil {
		return Blob{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.index.has(kind, id) {
		return Blob{}, ErrNotFound
	}
	data, err := os.ReadFile(s.path(kind, id, blobExt))
	if errors.Is(err, fs.ErrNotExist) {
		return Blob{}, ErrNotFound
	}
	if err != nil {
		return Blob{}, fmt.Errorf("store: read %s: %w", kind, err)
	}
	ct := defaultContentType
	if raw, err := os.ReadFile(s.path(kind, id, typeExt)); err == nil && len(raw) > 0 {
		ct = string(raw)
	}
	return Blob{Data: data, ContentType: ct}, nil
}

// Count implements BlobStore.
func (s *FileBlobStore) Count(_ context.Context, kind Kind) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.index.count(kind), nil
}

// Newest implements BlobStore.
func (s *FileBlobStore) Newest(_ context.Context, kind Kind, n int) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.index.newest(kind, n), nil
}

// writeFileAtomic writes and syncs a temp file, dates it and renames it over
// target.
func writeFileAtomic(dir, target string, data []byte, mod time.Time) (err error) {
	tmp, err := os.CreateTemp(dir, tmpPrefix+"*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(name)
		}
	}()
	if _, err = tmp.Write(data); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	if err = os.Chtimes(name, mod, mod); err != nil {
		return err
	}
	return os.Rename(name, target)
}
