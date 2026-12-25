package relay

import (
	"slices"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

// quietNotice is a QuietEvent and how long after the start of the match it came.
type quietNotice struct {
	at   time.Duration
	slot PlayerID
	left time.Duration
}

func quiet(evs []Event, at time.Duration) (out []quietNotice) {
	for _, e := range evs {
		if q, ok := e.(QuietEvent); ok {
			out = append(out, quietNotice{at, q.Player, q.TakeoverIn})
		}
	}
	return out
}

func takeovers(evs []Event) (out []TakeoverEvent) {
	for _, e := range evs {
		if v, ok := e.(TakeoverEvent); ok {
			out = append(out, v)
		}
	}
	return out
}

// listen ticks for d, hearing from the alive slots before every tick.
func listen(r *Room, clk *FakeClock, d time.Duration, alive ...PlayerID) (notices []quietNotice, evs []Event) {
	for end := clk.Now().Add(d); clk.Now().Before(end); {
		clk.Advance(r.Config().TickInterval)
		for _, id := range alive {
			r.Touch(id)
		}
		got := r.Tick()
		notices = append(notices, quiet(got, clk.Now().Sub(t0))...)
		evs = append(evs, got...)
	}
	return notices, evs
}

func TestQuietNoticesCountDownToTheTakeover(t *testing.T) {
	for _, closed := range []bool{false, true} {
		t.Run(map[bool]string{false: "socket open", true: "socket closed"}[closed], func(t *testing.T) {
			r, clk := newStartedRoom(t, 2, Config{})
			if closed {
				r.Disconnect(1)
			}
			got, _ := listen(r, clk, 2950*time.Millisecond, 0)
			if len(got) != 0 {
				t.Fatalf("notices before 3 s: %v", got)
			}
			got, evs := listen(r, clk, 12*time.Second, 0)
			var want []quietNotice
			for s := 3; s <= 10; s++ {
				want = append(want, quietNotice{time.Duration(s) * time.Second, 1, time.Duration(10-s) * time.Second})
			}
			if !slices.Equal(got, want) {
				t.Fatalf("notices = %v, want %v", got, want)
			}
			if to := takeovers(evs); len(to) != 1 || to[0].Player != 1 {
				t.Fatalf("takeovers = %v", to)
			}
		})
	}
}

// The takeover tick is far enough from the last notice that only the order within
// Tick keeps a second one back.
func TestQuietNoNoticeInTheTakeoverTick(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{})
	listen(r, clk, 8*time.Second, 0)
	clk.Advance(2500 * time.Millisecond)
	r.Touch(0)
	evs := r.Tick()
	if len(takeovers(evs)) != 1 || len(quiet(evs, 0)) != 0 {
		t.Fatalf("events = %v", evs)
	}
}

func TestQuietStopsWhenHeardFrom(t *testing.T) {
	r, clk := newStartedRoom(t, 2, Config{})
	got, _ := listen(r, clk, 9900*time.Millisecond, 0)
	if len(got) != 7 {
		t.Fatalf("notices = %v", got)
	}
	r.Touch(1)
	got, evs := listen(r, clk, 2900*time.Millisecond, 0)
	if len(got) != 0 || len(takeovers(evs)) != 0 {
		t.Fatalf("notices = %v, takeovers = %v", got, takeovers(evs))
	}
}

// A slot that a checkpoint judgement gives to the AI, or a match that it ends,
// gets no notice, although one was due in that very tick.
func TestQuietAfterTheCheckpoints(t *testing.T) {
	// The judging tick is the 60th after the last report: 3 s of silence.
	const window = 59
	for _, tc := range []struct {
		name     string
		players  int
		hashes   []uint32 // reports at tick 50, by slot; the others stay away
		silent   PlayerID
		takeover bool
	}{
		{"desync takeover", 4, []uint32{1, 1, 2}, 2, true},
		{"match ended", 3, []uint32{1, 2}, 2, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, clk := newStartedRoom(t, tc.players, Config{HashWindow: window})
			all := make([]PlayerID, tc.players)
			for i := range all {
				all[i] = PlayerID(i)
			}
			listen(r, clk, 50*r.Config().TickInterval, all...)
			for i := range all {
				r.Touch(PlayerID(i))
			}
			for i, h := range tc.hashes {
				if _, err := r.ReportHash(PlayerID(i), protocol.Hash{Tick: 50, StateHash: h}); err != nil {
					t.Fatal(err)
				}
			}
			alive := slices.DeleteFunc(all, func(id PlayerID) bool { return id == tc.silent })
			got, evs := listen(r, clk, 59*r.Config().TickInterval, alive...)
			if len(got) != 0 || len(takeovers(evs)) != 0 {
				t.Fatalf("before the judgement: %v %v", got, takeovers(evs))
			}
			got, evs = listen(r, clk, r.Config().TickInterval, alive...)
			if to := takeovers(evs); tc.takeover && (len(to) != 1 || to[0].Player != tc.silent || to[0].Reason != "desync") {
				t.Fatalf("takeovers = %v", to)
			}
			if !tc.takeover && r.Phase() != PhaseEnded {
				t.Fatalf("phase = %v", r.Phase())
			}
			later, _ := listen(r, clk, 3*time.Second, alive...)
			if got = append(got, later...); len(got) != 0 {
				t.Fatalf("notices = %v", got)
			}
		})
	}
}

// One late tick must not judge a slot that resumed just before it.
func TestQuietResumeBeforeALateTick(t *testing.T) {
	clk := NewFakeClock(t0)
	r := NewRoom("m", Config{Players: 2}, clk)
	mustJoin(t, r)
	w := mustJoin(t, r)
	openGate(t, r)
	r.Disconnect(1)
	clk.Advance(11 * time.Second)
	h := hello()
	h.Resume, h.ResumeToken = true, w.ResumeToken
	if _, err := r.Rejoin(h, 0); err != nil {
		t.Fatal(err)
	}
	r.Touch(0)
	evs := r.Tick()
	if len(quiet(evs, 0)) != 0 || len(takeovers(evs)) != 0 {
		t.Fatalf("events = %v", evs)
	}
}

func TestQuietOnlyForSilentHumansOfARunningMatch(t *testing.T) {
	t.Run("not started", func(t *testing.T) {
		clk := NewFakeClock(t0)
		r := NewRoom("m", Config{Players: 2}, clk)
		mustJoin(t, r)
		mustJoin(t, r)
		got, _ := listen(r, clk, 9*time.Second)
		if len(got) != 0 {
			t.Fatalf("notices = %v", got)
		}
	})
	t.Run("bot slots and AI-held slots", func(t *testing.T) {
		r, clk, _ := coopRoom(t, Config{})
		got, _ := listen(r, clk, 20*time.Second, 0) // slot 1 goes to the AI at 10 s
		if len(got) != 8 || slices.ContainsFunc(got, func(n quietNotice) bool { return n.slot != 1 || n.at > 10*time.Second }) {
			t.Fatalf("notices = %v, want 8 for slot 1", got)
		}
	})
	t.Run("two silent players", func(t *testing.T) {
		r, clk := newStartedRoom(t, 3, Config{})
		got, _ := listen(r, clk, 4*time.Second, 0)
		want := []quietNotice{{3 * time.Second, 1, 7 * time.Second}, {3 * time.Second, 2, 7 * time.Second},
			{4 * time.Second, 1, 6 * time.Second}, {4 * time.Second, 2, 6 * time.Second}}
		if !slices.Equal(got, want) {
			t.Fatalf("notices = %v, want %v", got, want)
		}
	})
}
