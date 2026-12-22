package store_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/store"
	"github.com/orteez/faultline/server/internal/store/storetest"
)

func openBlobs(t *testing.T, dir string, o store.Options) *store.FileBlobStore {
	t.Helper()
	s, err := store.OpenFileBlobStore(dir, o)
	if err != nil {
		t.Fatalf("OpenFileBlobStore: %v", err)
	}
	return s
}

func openMatches(t *testing.T, dir string, o store.Options) *store.FileMatchStore {
	t.Helper()
	s, err := store.OpenFileMatchStore(dir, o)
	if err != nil {
		t.Fatalf("OpenFileMatchStore: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func TestMemoryBlobStore(t *testing.T) {
	storetest.RunBlobStore(t, func(_ *testing.T, o store.Options) store.BlobStore {
		return store.NewMemoryBlobStore(o)
	})
}

func TestFileBlobStore(t *testing.T) {
	storetest.RunBlobStore(t, func(t *testing.T, o store.Options) store.BlobStore {
		return openBlobs(t, t.TempDir(), o)
	})
}

func TestMemoryMatchStore(t *testing.T) {
	storetest.RunMatchStore(t, func(*testing.T) store.MatchStore {
		return store.NewMemoryMatchStore(store.Options{})
	})
}

func TestFileMatchStore(t *testing.T) {
	storetest.RunMatchStore(t, func(t *testing.T) store.MatchStore {
		return openMatches(t, t.TempDir(), store.Options{})
	})
}

func TestFileBlobStoreReopen(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	// A pre-ADR-0031 replay, plus leftovers of an interrupted write.
	write := func(name, content string, age time.Duration) {
		t.Helper()
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(-age)
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
	}
	write("old.bin", "old", 3*time.Hour)
	write("old.ct", "a/b", 3*time.Hour)
	write("mid.bin", "mid", 2*time.Hour)
	write("new.bin", "new", time.Hour)
	write("orphan.ct", "a/b", time.Hour)
	write(".tmp-replay-1", "partial", time.Hour)

	s := openBlobs(t, dir, store.Options{})
	if n, _ := s.Count(ctx, store.KindReplay); n != 3 {
		t.Fatalf("Count = %d, want 3", n)
	}
	b, err := s.Get(ctx, store.KindReplay, "mid")
	if err != nil || string(b.Data) != "mid" || b.ContentType != "application/octet-stream" {
		t.Fatalf("Get mid = %+v, %v", b, err)
	}
	for _, gone := range []string{"orphan.ct", ".tmp-replay-1"} {
		if _, err := os.Stat(filepath.Join(dir, gone)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s not cleaned up: %v", gone, err)
		}
	}

	// Reopening with a smaller quota drops the oldest replays.
	s = openBlobs(t, dir, store.Options{QuotaBytes: 2 * store.BlobOverhead})
	if ids, _ := s.Newest(ctx, store.KindReplay, 10); len(ids) != 1 || ids[0] != "new" {
		t.Fatalf("after shrink = %v, want [new]", ids)
	}
	if _, err := os.Stat(filepath.Join(dir, "old.bin")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old.bin still on disk: %v", err)
	}
}

// Player uploads stored beside official replays move to their own kind.
func TestFileBlobStoreMovesLegacyUploads(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	for _, name := range []string{"u_abc.bin", "u_abc.ct", "m_1.bin"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s := openBlobs(t, dir, store.Options{})
	if b, err := s.Get(ctx, store.KindPlayer, "u_abc"); err != nil || b.ContentType != "x" {
		t.Fatalf("Get = %+v, %v", b, err)
	}
	if n, _ := s.Count(ctx, store.KindReplay); n != 1 {
		t.Fatalf("replays = %d, want 1", n)
	}
}

func TestFileMatchStoreReopenAndRetention(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := openMatches(t, dir, store.Options{})
	for _, id := range []string{"a", "b", "c"} {
		if err := s.Create(ctx, store.Match{ID: id, Mode: "1v1"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.RecordResult(ctx, "c", store.Result{WinnerTeam: 1}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close()

	// A crash mid-append leaves a partial line.
	path := filepath.Join(dir, store.MatchLogName)
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"match":{"id":"tor`)
	_ = f.Close()

	s = openMatches(t, dir, store.Options{MatchRetention: 2})
	if _, err := s.Get(ctx, "a"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("Get a err = %v, want ErrNotFound past retention", err)
	}
	if m, err := s.Get(ctx, "c"); err != nil || m.Result == nil || m.Result.WinnerTeam != 1 {
		t.Fatalf("Get c = %+v, %v", m, err)
	}
	if err := s.Create(ctx, store.Match{ID: "d"}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close()
	s = openMatches(t, dir, store.Options{})
	for _, id := range []string{"a", "b", "c", "d"} {
		if _, err := s.Get(ctx, id); err != nil {
			t.Fatalf("Get %s after reopen: %v", id, err)
		}
	}
}

func TestLockDirIsExclusive(t *testing.T) {
	dir := t.TempDir()
	first, err := store.LockDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.LockDir(dir); !errors.Is(err, store.ErrLocked) {
		t.Fatalf("second lock err = %v, want ErrLocked", err)
	}
	_ = first.Close()
	again, err := store.LockDir(dir)
	if err != nil {
		t.Fatalf("lock after close: %v", err)
	}
	_ = again.Close()
}

func TestFileMatchStoreCompacts(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := openMatches(t, dir, store.Options{MatchRetention: 3})
	for i := range 100 {
		id := fmt.Sprintf("m%d", i)
		if err := s.Create(ctx, store.Match{ID: id}); err != nil {
			t.Fatal(err)
		}
		if err := s.RecordResult(ctx, id, store.Result{WinnerTeam: i}); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(filepath.Join(dir, store.MatchLogName))
	if err != nil {
		t.Fatal(err)
	}
	// At most the retained matches plus one retention's worth of stale ones.
	if n := bytes.Count(raw, []byte("\n")); n > 2*(2*3+1) {
		t.Fatalf("log holds %d lines", n)
	}
	check := func(s *store.FileMatchStore) {
		t.Helper()
		for i := 97; i < 100; i++ {
			m, err := s.Get(ctx, fmt.Sprintf("m%d", i))
			if err != nil || m.Result == nil || m.Result.WinnerTeam != i {
				t.Fatalf("Get m%d = %+v, %v", i, m, err)
			}
		}
	}
	check(s)
	_ = s.Close()
	check(openMatches(t, dir, store.Options{MatchRetention: 3}))
}
