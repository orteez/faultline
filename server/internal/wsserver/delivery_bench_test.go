package wsserver

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

// longMatch is a 1v1 whose log was filled without waiting: the turn loop never
// runs, and the test ticks the room itself.
type longMatch struct {
	srv   *Server
	m     *match
	url   string
	token string // resume token of player 1, replaced by every resume
	other string // resume token of player 0
}

// newLongMatch logs turns turns, with a command of each player every every turns.
func newLongMatch(tb testing.TB, opts Options, turns, every int, cmd protocol.Command) *longMatch {
	tb.Helper()
	opts.Room.Players = 2
	if opts.Room.TickInterval == 0 {
		opts.Room.TickInterval = time.Hour
	}
	opts.Room.CommandsPerSecond, opts.Room.CommandBurst = 1e9, 1<<30
	opts.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := New(opts)
	hs := httptest.NewServer(srv)
	tb.Cleanup(func() { srv.Close(); hs.Close() })
	lm := &longMatch{srv: srv, url: "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m-long"}

	m, err := srv.acquire("m-long", nil, 2)
	if err != nil {
		tb.Fatal(err)
	}
	lm.m = m
	h := protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-long"}
	for range 2 {
		w, err := m.room.Join(h, relay.AnySlot)
		if err != nil {
			tb.Fatal(err)
		}
		lm.other, lm.token = lm.token, w.ResumeToken
	}
	srv.done(m)
	for id := range relay.PlayerID(2) {
		if _, err := m.room.ReportHash(id, protocol.Hash{StateHash: 1}); err != nil {
			tb.Fatal(err)
		}
	}
	lm.advance(tb, turns, every, cmd)
	return lm
}

// advance ticks the room n times without delivering anything.
func (lm *longMatch) advance(tb testing.TB, n, every int, cmd protocol.Command) {
	tb.Helper()
	for i := range n {
		if every > 0 && i%every == 0 {
			for id := range relay.PlayerID(2) {
				lm.m.room.Touch(id)
				if _, err := lm.m.room.Submit(id, protocol.Submit{Commands: []protocol.Command{cmd}}); err != nil {
					tb.Fatal(err)
				}
			}
		}
		lm.m.room.Tick()
	}
}

// resume dials url as player 1 and returns the socket after its hello.
func (lm *longMatch) resume(tb testing.TB, ctx context.Context, url string) *websocket.Conn {
	tb.Helper()
	ws, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		tb.Fatal(err)
	}
	ws.SetReadLimit(1 << 22)
	b, _ := json.Marshal(protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7,
		MatchID: "m-long", Resume: true, ResumeToken: lm.token})
	if err := ws.Write(ctx, websocket.MessageText, b); err != nil {
		tb.Fatal(err)
	}
	typ, data, err := ws.Read(ctx)
	if err != nil || typ != websocket.MessageText {
		tb.Fatal("no welcome", err)
	}
	var w protocol.Welcome
	if err := json.Unmarshal(data, &w); err != nil || w.Type != "welcome" {
		tb.Fatalf("welcome: %s", data)
	}
	lm.token = w.ResumeToken
	return ws
}

// BenchmarkResume is one resume over loopback: handshake to the last turn. The
// reader allocates almost nothing, so B/op is mostly the relay's.
func BenchmarkResume(b *testing.B) {
	move := protocol.Command{Kind: protocol.KindMove, Body: append([]byte{0, 4}, bytes.Repeat([]byte{1}, 16)...)}
	for _, turns := range []int{18000, 72000} {
		b.Run(fmt.Sprint(turns), func(b *testing.B) {
			lm := newLongMatch(b, Options{Room: relay.Config{MaxTicks: 200000}}, turns, 10, move)
			ctx := context.Background()
			buf := make([]byte, 4096)
			var wire int64
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				ws := lm.resume(b, ctx, lm.url)
				wire = 0
				for got := 0; got < turns; {
					typ, r, err := ws.Reader(ctx)
					if err != nil {
						b.Fatal(err)
					}
					n, err := io.CopyBuffer(io.Discard, r, buf)
					if err != nil {
						b.Fatal(err)
					}
					if typ == websocket.MessageBinary {
						got++
						wire += n
					}
				}
				_ = ws.CloseNow()
			}
			b.ReportMetric(float64(wire), "wire-B")
		})
	}
}
