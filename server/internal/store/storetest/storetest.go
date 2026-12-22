// Package storetest is the conformance suite every MatchStore and BlobStore
// implementation must pass (ADR-0031).
package storetest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/store"
)

// BlobFactory returns a fresh, empty store with the given options.
type BlobFactory func(t *testing.T, o store.Options) store.BlobStore

// MatchFactory returns a fresh, empty match store.
type MatchFactory func(t *testing.T) store.MatchStore

// clock returns a clock that advances one second per call.
func clock() func() time.Time {
	var mu sync.Mutex
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	return func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		now = now.Add(time.Second)
		return now
	}
}

// RunBlobStore runs the BlobStore conformance suite.
func RunBlobStore(t *testing.T, factory BlobFactory) {
	ctx := context.Background()
	open := func(t *testing.T, quota int64) store.BlobStore {
		return factory(t, store.Options{QuotaBytes: quota, Now: clock()})
	}
	blob := func(n int) store.Blob {
		return store.Blob{Data: bytes.Repeat([]byte{'x'}, n), ContentType: "a/b"}
	}
	// unit is the quota charge of blob(100).
	unit := 100 + 3 + store.BlobOverhead
	missing := func(t *testing.T, s store.BlobStore, kind store.Kind, id string) {
		t.Helper()
		if _, err := s.Get(ctx, kind, id); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("Get(%s, %s) err = %v, want ErrNotFound", kind, id, err)
		}
	}
	present := func(t *testing.T, s store.BlobStore, kind store.Kind, id string) store.Blob {
		t.Helper()
		b, err := s.Get(ctx, kind, id)
		if err != nil {
			t.Fatalf("Get(%s, %s): %v", kind, id, err)
		}
		return b
	}
	put := func(t *testing.T, s store.BlobStore, kind store.Kind, id string, b store.Blob) {
		t.Helper()
		if err := s.Put(ctx, kind, id, b); err != nil {
			t.Fatalf("Put(%s, %s): %v", kind, id, err)
		}
	}

	t.Run("round trip without aliasing", func(t *testing.T) {
		s := open(t, 0)
		in := store.Blob{Data: []byte("hello"), ContentType: "text/plain"}
		put(t, s, store.KindReplay, "a", in)
		in.Data[0] = 'X'
		out := present(t, s, store.KindReplay, "a")
		if string(out.Data) != "hello" || out.ContentType != "text/plain" {
			t.Fatalf("got %q %q", out.Data, out.ContentType)
		}
		out.Data[0] = 'Y'
		if got := present(t, s, store.KindReplay, "a"); string(got.Data) != "hello" {
			t.Fatalf("store aliases returned data: %q", got.Data)
		}
		missing(t, s, store.KindReplay, "nope")
		missing(t, s, store.KindDesync, "a") // kinds are separate namespaces
	})

	t.Run("create is write-once, put replaces", func(t *testing.T) {
		s := open(t, 0)
		if err := s.Create(ctx, store.KindReplay, "a", blob(1)); err != nil {
			t.Fatal(err)
		}
		if err := s.Create(ctx, store.KindReplay, "a", blob(2)); !errors.Is(err, store.ErrExists) {
			t.Fatalf("second Create err = %v, want ErrExists", err)
		}
		put(t, s, store.KindReplay, "a", blob(3))
		if got := present(t, s, store.KindReplay, "a"); len(got.Data) != 3 {
			t.Fatalf("len = %d, want 3", len(got.Data))
		}
		if n, err := s.Count(ctx, store.KindReplay); err != nil || n != 1 {
			t.Fatalf("Count = %d, %v", n, err)
		}
	})

	t.Run("invalid keys", func(t *testing.T) {
		s := open(t, 0)
		for _, id := range []string{"", ".", "..", "a/b", "a.b", string(bytes.Repeat([]byte{'a'}, 65))} {
			if err := s.Put(ctx, store.KindReplay, id, blob(1)); !errors.Is(err, store.ErrInvalidID) {
				t.Fatalf("Put(%q) err = %v, want ErrInvalidID", id, err)
			}
		}
		if err := s.Put(ctx, store.Kind("../x"), "a", blob(1)); !errors.Is(err, store.ErrInvalidID) {
			t.Fatalf("bad kind err = %v", err)
		}
	})

	t.Run("newest is oldest first", func(t *testing.T) {
		s := open(t, 0)
		for _, id := range []string{"c", "a", "b"} {
			put(t, s, store.KindDesync, id, blob(1))
		}
		got, err := s.Newest(ctx, store.KindDesync, 2)
		if err != nil || !slices.Equal(got, []string{"a", "b"}) {
			t.Fatalf("Newest = %v, %v", got, err)
		}
		if all, _ := s.Newest(ctx, store.KindDesync, 10); !slices.Equal(all, []string{"c", "a", "b"}) {
			t.Fatalf("Newest all = %v", all)
		}
	})

	t.Run("quota evicts oldest replay first", func(t *testing.T) {
		s := open(t, 4*unit)
		for i := range 5 {
			put(t, s, store.KindReplay, fmt.Sprintf("r%d", i), blob(100))
		}
		missing(t, s, store.KindReplay, "r0")
		missing(t, s, store.KindReplay, "r1")
		for _, id := range []string{"r2", "r3", "r4"} {
			present(t, s, store.KindReplay, id)
		}
		// Replacing an existing blob of the same size evicts nothing.
		put(t, s, store.KindReplay, "r2", blob(100))
		if n, _ := s.Count(ctx, store.KindReplay); n != 3 {
			t.Fatalf("Count = %d, want 3", n)
		}
		// The replaced blob is now the newest.
		put(t, s, store.KindReplay, "r5", blob(100))
		missing(t, s, store.KindReplay, "r3")
		present(t, s, store.KindReplay, "r2")
	})

	t.Run("replays are evicted before desync reports", func(t *testing.T) {
		s := open(t, 20*unit)
		put(t, s, store.KindDesync, "d0", blob(100)) // oldest blob overall
		for i := range 25 {
			put(t, s, store.KindReplay, fmt.Sprintf("r%d", i), blob(100))
		}
		present(t, s, store.KindDesync, "d0")
		if n, _ := s.Count(ctx, store.KindReplay); n != 18 {
			t.Fatalf("replays = %d, want 18", n)
		}
	})

	t.Run("player blobs are capped and evicted first", func(t *testing.T) {
		s := open(t, 40*unit)
		put(t, s, store.KindReplay, "old", blob(100))
		for i := range 5 {
			put(t, s, store.KindPlayer, fmt.Sprintf("p%d", i), blob(100))
			put(t, s, store.KindPlayerDesync, fmt.Sprintf("q%d", i), blob(100))
		}
		for _, kind := range []store.Kind{store.KindPlayer, store.KindPlayerDesync} {
			if n, _ := s.Count(ctx, kind); n != 2 {
				t.Fatalf("%s = %d, want 2", kind, n)
			}
		}
		// Fill both trusted shares: the player blobs make room.
		for i := range 4 {
			put(t, s, store.KindDesync, fmt.Sprintf("d%d", i), blob(100))
		}
		for i := range 35 {
			put(t, s, store.KindReplay, fmt.Sprintf("r%d", i), blob(100))
		}
		present(t, s, store.KindReplay, "old")
		present(t, s, store.KindDesync, "d0")
		if n, _ := s.Count(ctx, store.KindPlayer); n != 0 {
			t.Fatalf("player blobs = %d, want 0", n)
		}
		// And a player blob cannot evict any of it.
		if err := s.Put(ctx, store.KindPlayer, "late", blob(100)); !errors.Is(err, store.ErrNoSpace) {
			t.Fatalf("err = %v, want ErrNoSpace", err)
		}
	})

	t.Run("desync reports have their own share", func(t *testing.T) {
		s := open(t, 20*unit)
		put(t, s, store.KindReplay, "r0", blob(100))
		for i := range 10 {
			put(t, s, store.KindDesync, fmt.Sprintf("d%d", i), blob(100))
		}
		present(t, s, store.KindReplay, "r0")
		got, _ := s.Newest(ctx, store.KindDesync, 100)
		if !slices.Equal(got, []string{"d8", "d9"}) {
			t.Fatalf("desync reports = %v, want [d8 d9]", got)
		}
	})

	t.Run("oversized blob is refused and evicts nothing", func(t *testing.T) {
		s := open(t, 2*unit)
		put(t, s, store.KindReplay, "a", blob(100))
		if err := s.Put(ctx, store.KindReplay, "big", blob(int(2*unit))); !errors.Is(err, store.ErrNoSpace) {
			t.Fatalf("err = %v, want ErrNoSpace", err)
		}
		present(t, s, store.KindReplay, "a")
	})

	t.Run("concurrent writes", func(t *testing.T) {
		s := open(t, 9*unit)
		var wg sync.WaitGroup
		for w := range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range 20 {
					id := fmt.Sprintf("w%d_%d", w, i)
					if err := s.Put(ctx, store.KindReplay, id, blob(100)); err != nil {
						t.Errorf("Put: %v", err)
					}
					_, _ = s.Get(ctx, store.KindReplay, id)
				}
			}()
		}
		wg.Wait()
		if n, _ := s.Count(ctx, store.KindReplay); n != 8 {
			t.Fatalf("Count = %d, want 8", n)
		}
	})
}

// RunMatchStore runs the MatchStore conformance suite.
func RunMatchStore(t *testing.T, factory MatchFactory) {
	ctx := context.Background()
	match := store.Match{
		ID: "m_1", MapID: "sunlit-canyon", Mode: "1v1", MaxPlayers: 2,
		Versions: store.Versions{Sim: 1, Protocol: 2, Content: 4_000_000_000}, CreatedAt: 1_800_000_000,
		Descriptor: json.RawMessage(`{"matchId":"m_1","v":1}`),
	}
	result := store.Result{WinnerTeam: 1, Reason: "elimination", Tick: 900, Hash: 4_000_000_001, EndedAt: 1_800_000_045,
		WinReason: "control", Started: true, StartedAt: 1_800_000_000,
		Desyncs: json.RawMessage(`[{"tick":50,"slots":[1]}]`), LockedSlots: []int{1},
	}

	t.Run("create and get", func(t *testing.T) {
		s := factory(t)
		if _, err := s.Get(ctx, match.ID); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("Get missing err = %v", err)
		}
		in := match
		in.Result = &result // ignored by Create
		if err := s.Create(ctx, in); err != nil {
			t.Fatal(err)
		}
		got, err := s.Get(ctx, match.ID)
		if err != nil || !reflect.DeepEqual(got, match) {
			t.Fatalf("Get = %+v, %v", got, err)
		}
		if err := s.Create(ctx, match); !errors.Is(err, store.ErrExists) {
			t.Fatalf("second Create err = %v", err)
		}
		if err := s.Create(ctx, store.Match{ID: "../x"}); !errors.Is(err, store.ErrInvalidID) {
			t.Fatalf("bad id err = %v", err)
		}
	})

	t.Run("result is write-once", func(t *testing.T) {
		s := factory(t)
		if err := s.RecordResult(ctx, match.ID, result); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("unknown match err = %v", err)
		}
		if err := s.Create(ctx, match); err != nil {
			t.Fatal(err)
		}
		if err := s.RecordResult(ctx, match.ID, result); err != nil {
			t.Fatal(err)
		}
		if err := s.RecordResult(ctx, match.ID, store.Result{WinnerTeam: 2}); !errors.Is(err, store.ErrExists) {
			t.Fatalf("second result err = %v", err)
		}
		got, err := s.Get(ctx, match.ID)
		if err != nil || got.Result == nil || !reflect.DeepEqual(*got.Result, result) {
			t.Fatalf("Get = %+v, %v", got, err)
		}
	})
}
