package wsserver

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/api"
	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

func apiPostJSON(t *testing.T, baseURL, path, bearer string, body any, wantStatus int) map[string]any {
	t.Helper()
	var payload []byte
	if body != nil {
		var err error
		payload, err = json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+path, bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != wantStatus {
		t.Fatalf("POST %s status %d, want %d: %s", path, res.StatusCode, wantStatus, string(raw))
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode %s: %v (%s)", path, err, string(raw))
	}
	return out
}

func waitForPlayerControlTurn(t *testing.T, ctx context.Context, ws *websocket.Conn, wantSlot, wantMode uint8) protocol.Turn {
	t.Helper()
	for {
		typ, data, err := ws.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for playerControl(slot=%d, mode=%d): %v", wantSlot, wantMode, err)
		}
		if typ != websocket.MessageBinary {
			continue
		}
		msg, err := protocol.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		turn, ok := msg.(protocol.Turn)
		if !ok {
			continue
		}
		for _, c := range turn.Commands {
			if c.Kind == protocol.KindPlayerControl && c.Player == protocol.SystemPlayer {
				decoded, derr := protocol.DecodeBody(c)
				if derr != nil {
					t.Fatal(derr)
				}
				if pc, ok := decoded.(protocol.PlayerControl); ok && pc.Slot == wantSlot && pc.Mode == wantMode {
					return turn
				}
			}
		}
	}
}

func TestAPIRelayReconnectTakeoverAndHandback(t *testing.T) {
	secret := []byte("integration-test-shared-secret-32b!")
	signer := auth.NewSigner(secret)

	relaySrv := New(Options{
		Room: relay.Config{
			Players:        2,
			TickInterval:   15 * time.Millisecond,
			SilenceTimeout: 250 * time.Millisecond,
			HashInterval:   10,
		},
		EmptyGracePeriod: 2 * time.Second,
		TokenVerifier: func(token, matchID string) (int, bool) {
			claims, err := signer.VerifyMatchTicket(token, matchID)
			if err != nil {
				return -1, false
			}
			return claims.Slot, true
		},
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer relaySrv.Close()
	relayHS := httptest.NewServer(relaySrv)
	defer relayHS.Close()
	relayWSURL := "ws" + strings.TrimPrefix(relayHS.URL, "http") + "/ws"

	apiSrv, err := api.New(api.Config{
		Secret:   secret,
		RelayURL: relayWSURL,
	})
	if err != nil {
		t.Fatal(err)
	}
	apiHS := httptest.NewServer(apiSrv)
	defer apiHS.Close()

	// 1. Both clients obtain guest tokens.
	guestA := apiPostJSON(t, apiHS.URL, "/v1/guests", "", map[string]any{"displayName": "Alice"}, http.StatusCreated)
	guestB := apiPostJSON(t, apiHS.URL, "/v1/guests", "", map[string]any{"displayName": "Bob"}, http.StatusCreated)
	guestTokA := guestA["token"].(string)
	guestTokB := guestB["token"].(string)

	// 2. Alice creates a private lobby; Bob joins via joinCode.
	versions := map[string]any{"sim": 5, "protocol": protocol.ProtocolVersion, "content": 12345}
	created := apiPostJSON(t, apiHS.URL, "/v1/matches", guestTokA, map[string]any{
		"mapId":    "sunlit-canyon",
		"mode":     "1v1",
		"versions": versions,
	}, http.StatusCreated)
	matchID := created["matchId"].(string)
	joinCode := created["joinCode"].(string)
	ticketA := created["ticket"].(string)

	joined := apiPostJSON(t, apiHS.URL, "/v1/matches/"+joinCode+"/join", guestTokB, map[string]any{
		"versions": versions,
	}, http.StatusOK)
	ticketB := joined["ticket"].(string)

	// 3. Connect both clients to the relay using their signed match tickets.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wsURL := relayWSURL + "?match=" + matchID
	a := dial(t, ctx, wsURL)
	defer a.CloseNow()
	b := dial(t, ctx, wsURL)

	helloA, _ := json.Marshal(protocol.Hello{
		Type:            "hello",
		ProtocolVersion: protocol.ProtocolVersion,
		SimVersion:      5,
		ContentVersion:  12345,
		MatchID:         matchID,
		Token:           ticketA,
		ClientBuild:     "test",
	})
	helloB, _ := json.Marshal(protocol.Hello{
		Type:            "hello",
		ProtocolVersion: protocol.ProtocolVersion,
		SimVersion:      5,
		ContentVersion:  12345,
		MatchID:         matchID,
		Token:           ticketB,
		ClientBuild:     "test",
	})
	if err := a.Write(ctx, websocket.MessageText, helloA); err != nil {
		t.Fatal(err)
	}
	if w := readJSON(t, ctx, a); w["type"] != "welcome" || w["playerId"].(float64) != 0 {
		t.Fatalf("unexpected welcome A: %v", w)
	}
	if err := b.Write(ctx, websocket.MessageText, helloB); err != nil {
		t.Fatal(err)
	}
	if w := readJSON(t, ctx, b); w["type"] != "welcome" || w["playerId"].(float64) != 1 {
		t.Fatalf("unexpected welcome B: %v", w)
	}
	if s := readJSON(t, ctx, a); s["type"] != "start" {
		t.Fatalf("expected start for A, got %v", s)
	}
	if s := readJSON(t, ctx, b); s["type"] != "start" {
		t.Fatalf("expected start for B, got %v", s)
	}

	// Wait for at least 2 turns to advance.
	var lastTick uint32
	for lastTick < 2 {
		typ, data, err := a.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ == websocket.MessageBinary {
			if msg, derr := protocol.Decode(data); derr == nil {
				if turn, ok := msg.(protocol.Turn); ok {
					lastTick = turn.Tick
				}
			}
		}
	}

	// 4. Client A uploads a snapshot for tick 1.
	snapPayload := []byte("FLS1-reconnect-e2e-payload")
	upload, _ := json.Marshal(protocol.SnapshotUpload{
		Type:       "snapshotUpload",
		Tick:       1,
		Hash:       0xDEADBEEF,
		DataBase64: base64.StdEncoding.EncodeToString(snapPayload),
	})
	if err := a.Write(ctx, websocket.MessageText, upload); err != nil {
		t.Fatal(err)
	}

	// 5. Client B disconnects and remains silent past SilenceTimeout.
	_ = b.Close(websocket.StatusNormalClosure, "drop")

	// 6. Client A must receive an in-TURN relay-authored PlayerControl(slot=1, mode=AI).
	waitForPlayerControlTurn(t, ctx, a, 1, protocol.ControlAI)

	// 7. Client B reconnects with resume=true and receives welcome + resumeSnapshot + buffered turns.
	b2 := dial(t, ctx, wsURL)
	defer b2.CloseNow()
	resumeHello, _ := json.Marshal(protocol.Hello{
		Type:            "hello",
		ProtocolVersion: protocol.ProtocolVersion,
		SimVersion:      5,
		ContentVersion:  12345,
		MatchID:         matchID,
		Token:           ticketB,
		ClientBuild:     "test",
		Resume:          true,
		PlayerID:        1,
	})
	if err := b2.Write(ctx, websocket.MessageText, resumeHello); err != nil {
		t.Fatal(err)
	}
	if w := readJSON(t, ctx, b2); w["type"] != "welcome" || w["playerId"].(float64) != 1 {
		t.Fatalf("unexpected resume welcome B2: %v", w)
	}
	rs := readJSON(t, ctx, b2)
	if rs["type"] != "resumeSnapshot" || uint32(rs["tick"].(float64)) != 1 {
		t.Fatalf("expected resumeSnapshot at tick 1, got %v", rs)
	}
	decodedSnap, err := base64.StdEncoding.DecodeString(rs["dataBase64"].(string))
	if err != nil || !bytes.Equal(decodedSnap, snapPayload) {
		t.Fatalf("snapshot payload mismatch: got %q err=%v", decodedSnap, err)
	}

	// Consume at least one buffered turn, then report caughtUp.
	var caughtTick uint32
	for caughtTick == 0 {
		typ, data, err := b2.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ == websocket.MessageBinary {
			if msg, derr := protocol.Decode(data); derr == nil {
				if turn, ok := msg.(protocol.Turn); ok {
					caughtTick = turn.Tick
				}
			}
		}
	}
	caught, _ := json.Marshal(protocol.CaughtUp{Type: "caughtUp", Tick: caughtTick, Hash: 0xDEADBEEF})
	if err := b2.Write(ctx, websocket.MessageText, caught); err != nil {
		t.Fatal(err)
	}

	// 8. Both clients receive in-TURN PlayerControl(slot=1, mode=Human).
	waitForPlayerControlTurn(t, ctx, a, 1, protocol.ControlHuman)
	waitForPlayerControlTurn(t, ctx, b2, 1, protocol.ControlHuman)

	// Confirm B2 can submit commands again after returning to human control.
	stopCmd, err := protocol.NewCommand(1, protocol.Stop{Units: []uint16{1}})
	if err != nil {
		t.Fatal(err)
	}
	sub, err := (protocol.Submit{TargetTick: caughtTick + 5, Commands: []protocol.Command{stopCmd}}).Encode()
	if err != nil {
		t.Fatal(err)
	}
	if err := b2.Write(ctx, websocket.MessageBinary, sub); err != nil {
		t.Fatal(err)
	}
}
