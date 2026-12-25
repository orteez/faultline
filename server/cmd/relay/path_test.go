package main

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
)

// A client retries on `/ws/<n>`, which must seat and resume a player as `/ws` does (ADR-0039 §3).
func TestNewPathSeatsAndResumes(t *testing.T) {
	t.Setenv("FAULTLINE_DEV_INSECURE", "1")
	rs, err := configure(slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	defer rs.ws.Close()
	hs := httptest.NewServer(rs.handler())
	defer hs.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	hello := protocol.Hello{
		Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-path",
	}
	// join returns the welcome and, for a resume, the type of the frame behind it.
	join := func(path string, h protocol.Hello) (*websocket.Conn, protocol.Welcome, string) {
		t.Helper()
		ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(hs.URL, "http")+path+"?match=m-path", nil)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		raw, err := json.Marshal(h)
		if err != nil {
			t.Fatal(err)
		}
		if err := ws.Write(ctx, websocket.MessageText, raw); err != nil {
			t.Fatal(err)
		}
		read := func(into any) {
			t.Helper()
			_, data, err := ws.Read(ctx)
			if err != nil {
				t.Fatalf("%s: %v", path, err)
			}
			if err := json.Unmarshal(data, into); err != nil {
				t.Fatalf("%s: %q", path, data)
			}
		}
		var welcome protocol.Welcome
		read(&welcome)
		if welcome.Type != "welcome" {
			t.Fatalf("%s: got %q", path, welcome.Type)
		}
		if !h.Resume {
			return ws, welcome, ""
		}
		var next struct{ Type string }
		for next.Type == "" || next.Type == "ping" {
			typ, data, err := ws.Read(ctx)
			if err != nil {
				t.Fatalf("%s: %v", path, err)
			}
			if typ == websocket.MessageText {
				if err := json.Unmarshal(data, &next); err != nil {
					t.Fatal(err)
				}
			}
		}
		return ws, welcome, next.Type
	}

	first, seated, _ := join("/ws/3", hello)
	defer first.CloseNow()

	hello.Resume = true
	hello.ResumeToken = seated.ResumeToken
	again, resumed, next := join("/ws/4", hello)
	defer again.CloseNow()
	if resumed.PlayerID != seated.PlayerID || next != "resumeState" {
		t.Fatalf("resume: player %d then %q, want %d then resumeState", resumed.PlayerID, next, seated.PlayerID)
	}
}
