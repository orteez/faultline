package wsserver

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

// heard sends a PING and waits for the PONG: the relay has read a message.
func heard(t *testing.T, ctx context.Context, ws *websocket.Conn) {
	t.Helper()
	if err := ws.Write(ctx, websocket.MessageBinary, protocol.Ping{Nonce: 41}.Encode()); err != nil {
		t.Fatal(err)
	}
	for {
		typ, data, err := ws.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ != websocket.MessageBinary {
			continue
		}
		if msg, err := protocol.Decode(data); err == nil {
			if pong, ok := msg.(protocol.Pong); ok && pong.Nonce == 41 {
				return
			}
		}
	}
}

// closedAs reads until the socket closes and returns the close status.
func closedAs(ctx context.Context, ws *websocket.Conn) websocket.StatusCode {
	for {
		if _, _, err := ws.Read(ctx); err != nil {
			return websocket.CloseStatus(err)
		}
	}
}

func (h *harness) welcomed(matchID string, msg protocol.Hello) (*websocket.Conn, string) {
	h.t.Helper()
	ws, w := h.connect(matchID, msg)
	if w["type"] != "welcome" {
		h.t.Fatalf("got %v, want welcome", w)
	}
	return ws, w["resumeToken"].(string)
}

func (h *harness) match(id string) *match {
	h.t.Helper()
	h.srv.mu.Lock()
	defer h.srv.mu.Unlock()
	m := h.srv.matches[id]
	if m == nil {
		h.t.Fatalf("no match %s", id)
	}
	return m
}

func TestSilentSeatIsClaimedAgain(t *testing.T) {
	for _, closed := range []bool{true, false} {
		t.Run(fmt.Sprintf("first socket closed %v", closed), func(t *testing.T) {
			h := newHarness(t, nil)
			d := descriptor("m-again")
			lost, _ := h.welcomed(d.MatchID, h.play(d, 1))
			if closed {
				_ = lost.CloseNow()
			}
			guest, _ := h.welcomed(d.MatchID, h.play(d, 1))
			if !closed {
				if got := closedAs(h.ctx, lost); got != websocket.StatusGoingAway {
					t.Fatalf("old socket closed with %v", got)
				}
			}
			host, _ := h.welcomed(d.MatchID, h.play(d, 0))
			gate(t, h.ctx, guest, host)
			// The turn clock runs only if both are heard, and the old socket's
			// end did not disconnect the new one.
			player(h.ctx, host, nil)
			for msg := range player(h.ctx, guest, nil) {
				if turn, ok := msg.(protocol.Turn); ok && turn.Tick == 20 {
					break
				}
				if err, ok := msg.(error); ok {
					t.Fatal(err)
				}
			}
			m := h.match(d.MatchID)
			m.mu.Lock()
			n := len(m.conns)
			m.mu.Unlock()
			if n != 2 {
				t.Fatalf("%d connections", n)
			}
		})
	}
}

func TestLateHelloOfAnAbandonedAttempt(t *testing.T) {
	h := newHarness(t, nil)
	d := descriptor("m-late")
	h.welcomed(d.MatchID, h.play(d, 0))
	second, token := h.welcomed(d.MatchID, h.play(d, 0))
	h.welcomed(d.MatchID, h.play(d, 0)) // attempt 1's hello, arriving late
	if got := closedAs(h.ctx, second); got != websocket.StatusGoingAway {
		t.Fatalf("closed with %v", got)
	}
	resume := hello(d.MatchID)
	resume.Resume, resume.ResumeToken = true, token
	_, w := h.connect(d.MatchID, resume)
	if w["type"] != "welcome" || w["playerId"].(float64) != 0 {
		t.Fatalf("resume = %v", w)
	}
}

// A message on the old socket races a new claim: either the claim is refused,
// or the message is ignored and the slot stays unconfirmed.
func TestOldSocketRacesANewClaim(t *testing.T) {
	// Each round is a match of its own, more than the harness keeps records of.
	h := newHarness(t, func(o *Options) { o.OnMatchEnd = nil })
	won := 0
	const rounds = 100
	for i := range rounds {
		d := descriptor(fmt.Sprintf("m-race-%d", i))
		old, _ := h.welcomed(d.MatchID, h.play(d, 0))
		msg := h.play(d, 0)
		next := dial(t, h.ctx, h.url+d.MatchID)
		sent := make(chan struct{})
		go func() {
			defer close(sent)
			// The claim may already have closed this socket.
			_ = old.Write(h.ctx, websocket.MessageBinary, protocol.Ping{Nonce: 1}.Encode())
		}()
		sendJSONMsg(t, h.ctx, next, msg)
		reply := readJSON(t, h.ctx, next)
		<-sent
		switch {
		case reply["type"] == "welcome":
			won++
			third, _ := h.welcomed(d.MatchID, h.play(d, 0))
			_ = third.CloseNow()
		case reply["reason"] != string(protocol.RejectSlotClaimed):
			t.Fatalf("round %d: %v", i, reply)
		}
		_ = old.CloseNow()
		_ = next.CloseNow()
	}
	t.Logf("the claim won %d of %d rounds", won, rounds)
}

func TestReplacedConnectionCannotConfirm(t *testing.T) {
	h := newHarness(t, nil)
	d := descriptor("m-stale")
	h.welcomed(d.MatchID, h.play(d, 0))
	m := h.match(d.MatchID)
	m.mu.Lock()
	old := m.conns[relay.PlayerID(0)]
	m.mu.Unlock()
	h.welcomed(d.MatchID, h.play(d, 0))
	if m.confirm(old) {
		t.Fatal("a replaced connection is current")
	}
	ws, _ := h.welcomed(d.MatchID, h.play(d, 0))
	// The current one does confirm.
	heard(t, h.ctx, ws)
	h.rejected(d.MatchID, h.play(d, 0), protocol.RejectSlotClaimed)
}

func TestManyClaimsLeaveNoGoroutines(t *testing.T) {
	h := newHarness(t, nil)
	d := descriptor("m-leak")
	first, _ := h.welcomed(d.MatchID, h.play(d, 0))
	before := runtime.NumGoroutine()
	last := first
	for range 50 {
		ws, _ := h.welcomed(d.MatchID, h.play(d, 0))
		var closeErr websocket.CloseError
		for {
			if _, _, err := last.Read(h.ctx); err != nil {
				if !errors.As(err, &closeErr) {
					t.Fatal(err)
				}
				break
			}
		}
		_ = last.CloseNow()
		last = ws
	}
	deadline := time.Now().Add(10 * time.Second)
	for runtime.NumGoroutine() > before {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<20)
			t.Fatalf("goroutines %d, were %d\n%s", runtime.NumGoroutine(), before, buf[:runtime.Stack(buf, true)])
		}
		time.Sleep(10 * time.Millisecond)
	}
}
