package wsserver

import (
	"context"
	"encoding/json"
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

func dial(t *testing.T, ctx context.Context, url string) *websocket.Conn {
	t.Helper()
	ws, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	return ws
}

func sendHello(t *testing.T, ctx context.Context, ws *websocket.Conn, proto int) {
	t.Helper()
	b, _ := json.Marshal(protocol.Hello{Type: "hello", ProtocolVersion: proto, SimVersion: 1, ContentVersion: 7, MatchID: "m1"})
	if err := ws.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatal(err)
	}
}

func readJSON(t *testing.T, ctx context.Context, ws *websocket.Conn) map[string]any {
	t.Helper()
	for {
		typ, data, err := ws.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ != websocket.MessageText {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(data, &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
}

func TestEndToEnd(t *testing.T) {
	srv := New(Options{
		Room:   relay.Config{Players: 2, TickInterval: 10 * time.Millisecond},
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer srv.Close()
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m1"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Version mismatch is rejected with close code 4000.
	bad := dial(t, ctx, url)
	sendHello(t, ctx, bad, protocol.ProtocolVersion+1)
	if m := readJSON(t, ctx, bad); m["reason"] != "protocol_mismatch" {
		t.Fatalf("reject = %v", m)
	}
	if _, _, err := bad.Read(ctx); websocket.CloseStatus(err) != 4000 {
		t.Fatalf("close status %v", err)
	}

	a, b := dial(t, ctx, url), dial(t, ctx, url)
	defer a.CloseNow()
	defer b.CloseNow()
	sendHello(t, ctx, a, protocol.ProtocolVersion)
	if m := readJSON(t, ctx, a); m["type"] != "welcome" || m["playerId"].(float64) != 0 {
		t.Fatalf("welcome a = %v", m)
	}
	sendHello(t, ctx, b, protocol.ProtocolVersion)
	if m := readJSON(t, ctx, b); m["type"] != "welcome" || m["playerId"].(float64) != 1 {
		t.Fatalf("welcome b = %v", m)
	}

	// Player b submits a stop command claiming to be player 9; a must see it
	// in a TURN stamped with player 1.
	c, _ := protocol.NewCommand(9, protocol.Stop{Units: []uint16{4}})
	frame, _ := protocol.Submit{TargetTick: 3, Commands: []protocol.Command{c}}.Encode()
	if err := b.Write(ctx, websocket.MessageBinary, frame); err != nil {
		t.Fatal(err)
	}
	var lastTick uint32
	for {
		typ, data, err := a.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ != websocket.MessageBinary {
			continue
		}
		msg, err := protocol.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		tr, ok := msg.(protocol.Turn)
		if !ok {
			continue
		}
		if tr.Tick != 0 && tr.Tick != lastTick+1 {
			t.Fatalf("turn gap: %d after %d", tr.Tick, lastTick)
		}
		lastTick = tr.Tick
		if len(tr.Commands) == 1 {
			if tr.Commands[0].Player != 1 || tr.Commands[0].Kind != protocol.KindStop {
				t.Fatalf("command %+v", tr.Commands[0])
			}
			break
		}
		if tr.Tick > 50 {
			t.Fatal("command never arrived")
		}
	}
}
