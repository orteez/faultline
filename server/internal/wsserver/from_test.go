package wsserver

// ADR-0036 §1: the from URL parameter.

import (
	"fmt"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

const fromSpectatorDelay = 20

// stepped is a started 1v1 whose ticks the test drives.
type stepped struct {
	h     *harness
	d     protocol.MatchDescriptor
	m     *match
	token string
}

func newStepped(t *testing.T) *stepped {
	t.Helper()
	h := newHarness(t, func(o *Options) {
		o.Room = relay.Config{TickInterval: time.Hour, SilenceTimeout: time.Hour}
		o.SpectatorDelayTicks = fromSpectatorDelay
	})
	s := &stepped{h: h, d: descriptor("m-from")}
	// A first join has no sim to keep, whatever the URL says.
	a, _ := h.connect(s.d.MatchID+"&from=7", h.play(s.d, 0))
	b, wb := h.connect(s.d.MatchID+"&from=7", h.play(s.d, 1))
	s.token = wb["resumeToken"].(string)
	receive(h.ctx, a)
	gate(t, h.ctx, a, b)
	h.srv.mu.Lock()
	s.m = h.srv.matches[s.d.MatchID]
	h.srv.mu.Unlock()
	for !s.m.room.Started() {
		time.Sleep(time.Millisecond)
	}
	s.tick(40)
	for tr := range turnsOf(t, h, b) {
		if tr.Tick != 0 {
			t.Fatalf("first join: the first turn is %d", tr.Tick)
		}
		break
	}
	return s
}

func (s *stepped) tick(n int) {
	for range n {
		s.m.dispatchMu.Lock()
		s.m.dispatch(s.m.room.Tick())
		s.m.dispatchMu.Unlock()
	}
}

// turnsOf yields the turns ws receives.
func turnsOf(t *testing.T, h *harness, ws *websocket.Conn) func(func(protocol.Turn) bool) {
	return func(yield func(protocol.Turn) bool) {
		t.Helper()
		for {
			typ, data, err := ws.Read(h.ctx)
			if err != nil {
				t.Fatal(err)
			}
			if typ != websocket.MessageBinary {
				continue
			}
			if msg, err := protocol.Decode(data); err == nil {
				if tr, ok := msg.(protocol.Turn); ok && !yield(tr) {
					return
				}
			}
		}
	}
}

// expect reads the turns first .. last, each once and in order.
func (s *stepped) expect(t *testing.T, label string, ws *websocket.Conn, first, last uint32) {
	t.Helper()
	next := first
	for tr := range turnsOf(t, s.h, ws) {
		if tr.Tick != next {
			t.Fatalf("%s: got turn %d, want %d", label, tr.Tick, next)
		}
		if next++; next > last {
			return
		}
	}
}

// resume reconnects player 1 with the given query suffix and returns the socket
// and the announced currentTurn.
func (s *stepped) resume(t *testing.T, query string) (*websocket.Conn, uint32) {
	t.Helper()
	msg := hello(s.d.MatchID)
	msg.Resume, msg.ResumeToken = true, s.token
	ws, w := s.h.connect(s.d.MatchID+query, msg)
	s.token = w["resumeToken"].(string)
	rs := readJSON(t, s.h.ctx, ws)
	if rs["type"] != "resumeState" {
		t.Fatalf("%q: %v", query, rs)
	}
	return ws, uint32(rs["currentTurn"].(float64))
}

func TestResumeFromServesTheMissedTurns(t *testing.T) {
	s := newStepped(t)
	for _, tc := range []struct {
		query string
		first func(n uint32) uint32
	}{
		{"&from=1", func(uint32) uint32 { return 1 }},
		{"&from=%d", func(n uint32) uint32 { return n - 1 }},
		{"&from=%d", func(n uint32) uint32 { return n }},
		{"", nil},
		{"&from=0", nil},
		{"&from=%d", nil}, // n+1
		{"&from=4294967296", nil},
		{"&from=-1", nil},
		{"&from=%%2B5", nil},
		{"&from=1e3", nil},
		{"&from=", nil},
		{"&from=5&from=5", nil},
	} {
		n := s.m.room.NextTurn()
		var want uint32
		if tc.first != nil {
			want = tc.first(n)
		}
		query := tc.query
		switch {
		case query == "&from=%d" && tc.first != nil:
			query = fmt.Sprintf(query, want)
		case query == "&from=%d":
			query = fmt.Sprintf(query, n+1)
		case query == "&from=%%2B5":
			query = "&from=%2B5"
		}
		ws, current := s.resume(t, query)
		if current != n {
			t.Fatalf("%q: currentTurn %d, want %d", query, current, n)
		}
		s.tick(2) // the live turns follow the history without a gap
		s.expect(t, query, ws, want, n+1)
	}

	spectate, _, err := s.h.signer.SignSpectate("acct", s.d)
	if err != nil {
		t.Fatal(err)
	}
	cutoff := s.m.room.NextTurn() - fromSpectatorDelay
	for from, first := range map[uint32]uint32{cutoff - 3: cutoff - 3, cutoff + 1: 0} {
		msg := hello(s.d.MatchID)
		msg.Role, msg.Token = "spectator", spectate
		ws, _ := s.h.connect(fmt.Sprintf("%s&from=%d", s.d.MatchID, from), msg)
		readJSON(t, s.h.ctx, ws)
		s.expect(t, fmt.Sprintf("spectator from %d", from), ws, first, cutoff-1)
	}
}

// Turns released while the resume is being queued arrive once.
func TestResumeFromWhileTurnsAreReleased(t *testing.T) {
	s := newStepped(t)
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			case <-time.After(100 * time.Microsecond):
				s.tick(1)
			}
		}
	}()
	defer func() { close(stop); <-done }()
	for i := range 40 {
		from := s.m.room.NextTurn() - uint32(i%8)
		ws, current := s.resume(t, fmt.Sprintf("&from=%d", from))
		s.expect(t, fmt.Sprintf("resume %d", i), ws, from, current+20)
		_ = ws.CloseNow()
	}
}
