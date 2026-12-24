package wsserver

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/orteez/faultline/server/internal/protocol"
)

// A hello that arrives late, as after several lost packets, still joins.
func TestLateHelloJoins(t *testing.T) {
	t.Parallel()
	srv := New(Options{OriginPatterns: []string{"*"}})
	hs := httptest.NewServer(srv)
	defer hs.Close()
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	ws := dial(t, ctx, "ws"+strings.TrimPrefix(hs.URL, "http")+"/ws?match=m1")
	defer ws.CloseNow()
	time.Sleep(6 * time.Second)
	sendHello(t, ctx, ws, protocol.ProtocolVersion)
	if msg := readJSON(t, ctx, ws); msg["type"] != "welcome" {
		t.Fatalf("got %v, want welcome", msg)
	}
}
