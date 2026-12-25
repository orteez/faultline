package wsserver

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

// readQuiet returns the next TURN tick or playerQuiet message on ws.
func readQuiet(t *testing.T, ctx context.Context, ws *websocket.Conn) (tick uint32, q *protocol.PlayerQuiet) {
	t.Helper()
	for {
		typ, data, err := ws.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ == websocket.MessageBinary {
			if msg, err := protocol.Decode(data); err == nil {
				if tr, ok := msg.(protocol.Turn); ok {
					return tr.Tick, nil
				}
			}
			continue
		}
		var head struct{ Type string }
		if err := json.Unmarshal(data, &head); err != nil {
			t.Fatal(err)
		}
		if head.Type != "playerQuiet" {
			continue
		}
		msg, err := protocol.ParseControl(data)
		if err != nil {
			t.Fatalf("%s: %v", data, err)
		}
		n := msg.(protocol.PlayerQuiet)
		return 0, &n
	}
}

// Takes a little over 3 s: the relay's clock is the real one.
func TestPlayerQuietReachesPlayersAndNoSpectator(t *testing.T) {
	srv := New(Options{
		Room:                relay.Config{Players: 2, TickInterval: 10 * time.Millisecond},
		SpectatorDelayTicks: 4,
		EmptyGracePeriod:    -1,
		Logger:              slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer srv.Close()
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m-quiet"
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	join := func(role string) *websocket.Conn {
		ws := dial(t, ctx, url)
		t.Cleanup(func() { _ = ws.CloseNow() })
		ws.SetReadLimit(1 << 20)
		sendJSONMsg(t, ctx, ws, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-quiet", Role: role})
		if m := readJSON(t, ctx, ws); m["type"] != "welcome" {
			t.Fatalf("got %v", m)
		}
		return ws
	}

	a, b := join(""), join("")
	gate(t, ctx, a, b)
	spec := join("spectator")

	// a keeps talking. b neither sends nor reads until a has heard about it.
	var writing sync.WaitGroup
	stop := make(chan struct{})
	writing.Add(1)
	go func() {
		defer writing.Done()
		for {
			select {
			case <-stop:
				return
			case <-time.After(200 * time.Millisecond):
				_ = a.Write(ctx, websocket.MessageBinary, protocol.Ping{Nonce: 1}.Encode())
			}
		}
	}()
	defer writing.Wait()
	defer close(stop)

	var told, last uint32 // the turn a had when it was told
	for told == 0 {
		tick, q := readQuiet(t, ctx, a)
		if q == nil {
			last = tick
			continue
		}
		if q.Slot != 1 || q.TakeoverInMs > 7000 || q.TakeoverInMs < 6000 {
			t.Fatalf("notice = %+v", *q)
		}
		told = last
	}

	// The same notice waits for b, whose socket is still open.
	for {
		if _, q := readQuiet(t, ctx, b); q != nil {
			if q.Slot != 1 {
				t.Fatalf("notice = %+v", *q)
			}
			break
		}
	}
	if n := srv.Metrics().PlayersConnected; n != 2 {
		t.Fatalf("players connected = %d", n)
	}

	// The notice would have reached the spectator before the turns that followed it.
	for {
		tick, q := readQuiet(t, ctx, spec)
		if q != nil {
			t.Fatalf("spectator was told: %+v", *q)
		}
		if tick > told+1 {
			break
		}
	}
}

// Notices are droppable: a client that stops reading is not disconnected over them.
func TestPlayerQuietNeverClosesTheSocket(t *testing.T) {
	s := New(Options{SendQueue: 8, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	c := s.newConn(nil, func() {}, 0)
	m := &match{srv: s, log: s.log, conns: map[relay.PlayerID]*conn{0: c}}
	for range 100 {
		m.dispatch([]relay.Event{relay.QuietEvent{Player: 1, TakeoverIn: time.Second}}) // c.ws is nil: closing would panic
	}
	if n := len(c.queue); n != 4 {
		t.Fatalf("queued = %d, want half the queue", n)
	}
	if got := string(c.queue[0].frames[0].data); got != `{"type":"playerQuiet","slot":1,"takeoverInMs":1000}` {
		t.Fatalf("frame = %s", got)
	}
}
