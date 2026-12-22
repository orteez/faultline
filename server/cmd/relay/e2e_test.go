package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/api"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/replay"
	"github.com/orteez/faultline/server/internal/store"
)

// TestAPIRelayEndToEnd runs the real api and relay handlers together: lobby,
// tickets, two clients, turns, matchResult, then the stored result and replay.
func TestAPIRelayEndToEnd(t *testing.T) {
	const serviceToken = "e2e-service-token"
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	quiet := slog.New(slog.NewTextHandler(io.Discard, nil))
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}

	// The relay's address is needed by the api, and the api's by the relay.
	relayHTTP := httptest.NewUnstartedServer(nil)
	matches := store.NewMemoryMatchStore(store.Options{})
	apiHandler, err := api.New(api.Config{
		Secret: []byte("e2e-secret"), TicketKey: priv, ServiceToken: serviceToken,
		RelayURL: "ws://" + relayHTTP.Listener.Addr().String() + "/ws",
		Matches:  matches, Logger: quiet,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer apiHandler.Close()
	apiHTTP := httptest.NewServer(apiHandler)
	defer apiHTTP.Close()

	for k, v := range map[string]string{
		"RELAY_TICKET_PUBLIC_KEYS": base64.StdEncoding.EncodeToString(pub),
		"RELAY_API_URL":            apiHTTP.URL,
		"FAULTLINE_SERVICE_TOKEN":  serviceToken,
		"RELAY_SPOOL_DIR":          t.TempDir(),
		"RELAY_HASH_INTERVAL":      "10",
		"FAULTLINE_DEV_INSECURE":   "",
	} {
		t.Setenv(k, v)
	}
	rs, err := configure(quiet)
	if err != nil {
		t.Fatal(err)
	}
	go rs.spool.Run(ctx)
	relayHTTP.Config.Handler = rs.handler()
	relayHTTP.Start()
	defer relayHTTP.Close()
	defer rs.ws.Close()

	call := func(method, path, token string, body any, status int) map[string]any {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, method, apiHTTP.URL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out := map[string]any{}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || resp.StatusCode != status {
			t.Fatalf("%s %s = %d %v (%v), want %d", method, path, resp.StatusCode, out, err, status)
		}
		return out
	}

	versions := map[string]any{"sim": 7, "protocol": protocol.ProtocolVersion, "content": 42}
	host := call("POST", "/v1/guests", "", map[string]any{"displayName": "Host"}, 201)["token"].(string)
	joiner := call("POST", "/v1/guests", "", map[string]any{"displayName": "Join"}, 201)["token"].(string)
	lobby := call("POST", "/v1/matches", host, map[string]any{"versions": versions, "leader": "terra"}, 201)
	path := "/v1/matches/" + lobby["joinCode"].(string)
	call("POST", path+"/join", joiner, map[string]any{"versions": versions, "leader": "mara"}, 200)
	call("POST", path+"/ready", host, nil, 200)
	call("POST", path+"/ready", joiner, nil, 200)
	grants := []map[string]any{
		call("POST", path+"/launch", host, nil, 200),
		call("GET", path, joiner, nil, 200),
	}
	matchID := grants[0]["matchId"].(string)

	send := func(ws *websocket.Conn, typ websocket.MessageType, data []byte) {
		t.Helper()
		if err := ws.Write(ctx, typ, data); err != nil {
			t.Fatal(err)
		}
	}
	sendJSON := func(ws *websocket.Conn, v any) {
		t.Helper()
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		send(ws, websocket.MessageText, raw)
	}

	var sockets []*websocket.Conn
	for slot, g := range grants {
		ws, _, err := websocket.Dial(ctx, g["relayUrl"].(string)+"?match="+matchID, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer ws.CloseNow()
		sendJSON(ws, protocol.Hello{
			Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 7, ContentVersion: 42,
			MatchID: matchID, Token: g["ticket"].(string),
		})
		_, data, err := ws.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var welcome protocol.Welcome
		if err := json.Unmarshal(data, &welcome); err != nil || welcome.Type != "welcome" || int(welcome.PlayerID) != slot {
			t.Fatalf("welcome %d = %s", slot, data)
		}
		sockets = append(sockets, ws)
	}

	// Both clients play in step: hash every checkpoint, one command from slot 1,
	// then the same result at tick 30.
	const endTick = 30
	hashAt := func(tick uint32) uint32 { return 1000 + tick }
	for _, ws := range sockets {
		send(ws, websocket.MessageBinary, protocol.Hash{Tick: 0, StateHash: hashAt(0)}.Encode())
	}
	stop, err := protocol.NewCommand(1, protocol.Stop{Units: []uint16{4}})
	if err != nil {
		t.Fatal(err)
	}
	submit, err := protocol.Submit{TargetTick: 5, Commands: []protocol.Command{stop}}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, len(sockets))
	for slot, ws := range sockets {
		go func() {
			done <- func() error {
				for {
					typ, data, err := ws.Read(ctx)
					if err != nil {
						return err
					}
					if typ == websocket.MessageText {
						var msg map[string]any
						if err := json.Unmarshal(data, &msg); err != nil {
							return err
						}
						if msg["type"] == "matchEnd" {
							if msg["reason"] != protocol.EndResult || msg["winnerTeam"] != float64(1) {
								t.Errorf("matchEnd = %v", msg)
							}
							return nil
						}
						continue
					}
					msg, err := protocol.Decode(data)
					if err != nil {
						return err
					}
					var reply []byte
					switch v := msg.(type) {
					case protocol.Ping:
						reply = protocol.Pong(v).Encode()
					case protocol.Turn:
						// Commands are refused until the match has started, which the first
						// TURN proves.
						if slot == 1 && v.Tick == 0 {
							if err := ws.Write(ctx, websocket.MessageBinary, submit); err != nil {
								return err
							}
						}
						tick := v.Tick + 1
						if tick%10 == 0 && tick <= endTick {
							reply = protocol.Hash{Tick: tick, StateHash: hashAt(tick)}.Encode()
						}
						if tick == endTick {
							raw, err := json.Marshal(protocol.MatchResult{
								Type: "matchResult", Tick: tick, WinnerTeam: 1, Reason: "elimination", Hash: hashAt(tick),
							})
							if err != nil {
								return err
							}
							if err := ws.Write(ctx, websocket.MessageText, raw); err != nil {
								return err
							}
						}
					}
					if reply != nil {
						if err := ws.Write(ctx, websocket.MessageBinary, reply); err != nil {
							return err
						}
					}
				}
			}()
		}()
	}
	for range sockets {
		if err := <-done; err != nil {
			t.Fatalf("client: %v", err)
		}
	}

	// The relay's spool delivers both, then forgets the match.
	for rs.spool.Depth() > 0 {
		select {
		case <-ctx.Done():
			t.Fatalf("spool not drained, %d failures", rs.spool.Failures())
		case <-time.After(20 * time.Millisecond):
		}
	}
	if rs.spool.Failures() != 0 {
		t.Fatalf("upload failures = %d", rs.spool.Failures())
	}
	m, err := matches.Get(ctx, matchID)
	if err != nil || m.Result == nil || m.Result.WinnerTeam != 1 || m.Result.Reason != protocol.EndResult ||
		m.Result.Tick != endTick || m.Result.Hash != hashAt(endTick) {
		t.Fatalf("stored match = %+v, %v", m, err)
	}

	resp, err := http.Get(apiHTTP.URL + "/v1/replays/" + matchID)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != replay.ContentType {
		t.Fatalf("GET replay = %d %v", resp.StatusCode, resp.Header)
	}
	zr, err := gzip.NewReader(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	rep, err := protocol.DecodeReplay(raw)
	if err != nil {
		t.Fatal(err)
	}
	commands := 0
	for _, turn := range rep.Turns {
		commands += len(turn.Commands)
	}
	if rep.Descriptor.MatchID != matchID || rep.Descriptor.Slots[1].Leader != "mara" || rep.FinalHash != hashAt(endTick) ||
		rep.Checkpoints[0].Hash != hashAt(0) || commands != 1 {
		t.Fatalf("replay = %+v", rep)
	}
}
