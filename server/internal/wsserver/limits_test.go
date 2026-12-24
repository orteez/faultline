package wsserver

import (
	"bytes"
	"context"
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

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) count(sub string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.Count(s.b.String(), sub)
}

// A flooding client is throttled: it cannot fill others' queues or the log.
func TestInboundFloodIsLimited(t *testing.T) {
	logs := &syncBuffer{}
	srv := New(Options{
		Room:   relay.Config{Players: 2, TickInterval: 10 * time.Millisecond},
		Logger: slog.New(slog.NewTextHandler(logs, nil)),
	})
	defer srv.Close()
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m1"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	a, b := dial(t, ctx, url), dial(t, ctx, url)
	defer a.CloseNow()
	defer b.CloseNow()
	for _, ws := range []*websocket.Conn{a, b} {
		sendHello(t, ctx, ws, protocol.ProtocolVersion)
		_ = readJSON(t, ctx, ws)
	}
	gate(t, ctx, a, b)
	_ = readJSON(t, ctx, b) // start
	go func() {             // drain the flooder
		for {
			if _, _, err := a.Read(ctx); err != nil {
				return
			}
		}
	}()

	for range 2000 {
		sendJSONMsg(t, ctx, a, protocol.QuickPing{Type: "quickPing", Kind: "attack"})
		if err := a.Write(ctx, websocket.MessageBinary, protocol.Hash{Tick: 7}.Encode()); err != nil {
			t.Fatal(err)
		}
	}
	// A marker after the flood, on the flooder's own socket.
	marker, err := protocol.Submit{Commands: []protocol.Command{{Kind: protocol.KindStop, Body: []byte{1, 1, 0}}}}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Write(ctx, websocket.MessageBinary, marker); err != nil {
		t.Fatal(err)
	}
	pings := 0
	for {
		typ, data, err := b.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ == websocket.MessageText {
			if strings.Contains(string(data), "quickPing") {
				pings++
			}
			continue
		}
		if msg, err := protocol.Decode(data); err == nil {
			if turn, ok := msg.(protocol.Turn); ok && len(turn.Commands) > 0 {
				break
			}
		}
	}
	if pings == 0 || pings > 20 {
		t.Fatalf("quickPings delivered = %d", pings)
	}
	if n := logs.count("hash rejected"); n == 0 || n > 10 {
		t.Fatalf("hash warnings = %d", n)
	}
}

// A filling queue drops pings and keeps the socket.
func TestDroppableFramesNeverCloseTheSocket(t *testing.T) {
	s := New(Options{SendQueue: 8, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	c := s.newConn(nil, func() {}, 0)
	for range 100 {
		c.sendDroppable(outFrame{}) // c.ws is nil: closing would panic
	}
	if n := len(c.queue); n != 4 {
		t.Fatalf("queued = %d, want half the queue", n)
	}
}
