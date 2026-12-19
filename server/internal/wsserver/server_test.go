package wsserver

import (
	"bytes"
	"context"
	"encoding/base64"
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

func sendJSONMsg(t *testing.T, ctx context.Context, ws *websocket.Conn, v any) {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	if err := ws.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatal(err)
	}
}

func TestQuickPingBroadcast(t *testing.T) {
	srv := New(Options{
		Room:             relay.Config{Players: 2, TickInterval: 10 * time.Millisecond},
		EmptyGracePeriod: -1,
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer srv.Close()
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m-qp"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	a, b := dial(t, ctx, url), dial(t, ctx, url)
	defer a.CloseNow()
	defer b.CloseNow()
	sendJSONMsg(t, ctx, a, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-qp"})
	_ = readJSON(t, ctx, a) // welcome
	sendJSONMsg(t, ctx, b, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-qp"})
	_ = readJSON(t, ctx, b) // welcome
	_ = readJSON(t, ctx, a) // start
	_ = readJSON(t, ctx, b) // start

	// Invalid kind must be dropped; valid ping must overwrite playerId and tick.
	sendJSONMsg(t, ctx, b, protocol.QuickPing{Type: "quickPing", PlayerID: 99, Kind: "bogus", X: 1, Y: 2})
	sendJSONMsg(t, ctx, b, protocol.QuickPing{Type: "quickPing", PlayerID: 99, Kind: "attack", X: 12.5, Y: 34.0})

	for _, ws := range []*websocket.Conn{a, b} {
		for {
			m := readJSON(t, ctx, ws)
			if m["type"] != "quickPing" {
				continue
			}
			if m["kind"] != "attack" {
				t.Fatalf("unexpected quickPing kind: %v", m)
			}
			if m["playerId"].(float64) != 1 {
				t.Fatalf("playerId not overwritten: %v", m)
			}
			if m["x"].(float64) != 12.5 || m["y"].(float64) != 34.0 {
				t.Fatalf("coords mismatch: %v", m)
			}
			break
		}
	}
}

func TestTokenVerifier(t *testing.T) {
	srv := New(Options{
		Room:             relay.Config{Players: 2, TickInterval: 10 * time.Millisecond},
		EmptyGracePeriod: -1,
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		TokenVerifier: func(token, matchID string) (int, bool) {
			if matchID != "m-tok" {
				return -1, false
			}
			switch token {
			case "tok-p0":
				return 0, true
			case "tok-p1":
				return 1, true
			default:
				return -1, false
			}
		},
	})
	defer srv.Close()
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m-tok"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Bad token rejected with close code 4004.
	bad := dial(t, ctx, url)
	defer bad.CloseNow()
	sendJSONMsg(t, ctx, bad, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-tok", Token: "nope"})
	if m := readJSON(t, ctx, bad); m["reason"] != string(protocol.RejectBadToken) {
		t.Fatalf("reject = %v", m)
	}
	if _, _, err := bad.Read(ctx); websocket.CloseStatus(err) != websocket.StatusCode(protocol.CloseCode(protocol.RejectBadToken)) {
		t.Fatalf("close status %v", err)
	}

	// Valid tokens accepted.
	a, b := dial(t, ctx, url), dial(t, ctx, url)
	defer a.CloseNow()
	defer b.CloseNow()
	sendJSONMsg(t, ctx, a, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-tok", Token: "tok-p0"})
	if m := readJSON(t, ctx, a); m["type"] != "welcome" {
		t.Fatalf("welcome a = %v", m)
	}
	sendJSONMsg(t, ctx, b, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-tok", Token: "tok-p1"})
	if m := readJSON(t, ctx, b); m["type"] != "welcome" {
		t.Fatalf("welcome b = %v", m)
	}

	// Resume claiming another player's slot is rejected with RejectBadToken.
	spoof := dial(t, ctx, url)
	defer spoof.CloseNow()
	sendJSONMsg(t, ctx, spoof, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-tok", Token: "tok-p0", Resume: true, PlayerID: 1})
	if m := readJSON(t, ctx, spoof); m["reason"] != string(protocol.RejectBadToken) {
		t.Fatalf("spoof resume reject = %v", m)
	}
}

func TestResumeWithSnapshotAndCaughtUp(t *testing.T) {
	srv := New(Options{
		Room: relay.Config{
			Players:          2,
			TickInterval:     10 * time.Millisecond,
			SilenceTimeout:   150 * time.Millisecond,
			SnapshotInterval: 3,
		},
		EmptyGracePeriod: 200 * time.Millisecond,
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer srv.Close()
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m-res"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	a, b := dial(t, ctx, url), dial(t, ctx, url)
	defer a.CloseNow()
	sendJSONMsg(t, ctx, a, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-res"})
	if m := readJSON(t, ctx, a); m["type"] != "welcome" {
		t.Fatalf("welcome a = %v", m)
	}
	sendJSONMsg(t, ctx, b, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-res"})
	if m := readJSON(t, ctx, b); m["type"] != "welcome" {
		t.Fatalf("welcome b = %v", m)
	}

	// Only player 0 (round-robin first) should receive snapshotRequest for tick 3.
	// Because SnapshotRequestEvent is dispatched before TurnEvent in the same Tick,
	// seeing TURN 3 on player 1 proves player 1 did not receive snapshotRequest{tick: 3}.
	doneA := make(chan uint32, 1)
	errA := make(chan error, 1)
	go func() {
		for {
			typ, data, err := a.Read(ctx)
			if err != nil {
				errA <- err
				return
			}
			if typ != websocket.MessageText {
				continue
			}
			var m map[string]any
			if json.Unmarshal(data, &m) == nil && m["type"] == "snapshotRequest" {
				doneA <- uint32(m["tick"].(float64))
				return
			}
		}
	}()
	for {
		typ, data, err := b.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ == websocket.MessageText {
			var m map[string]any
			if json.Unmarshal(data, &m) == nil && m["type"] == "snapshotRequest" && uint32(m["tick"].(float64)) == 3 {
				t.Fatalf("player 1 must not receive snapshotRequest for tick 3: %v", m)
			}
			continue
		}
		msg, err := protocol.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		if tr, ok := msg.(protocol.Turn); ok && tr.Tick >= 3 {
			break
		}
	}
	var snapTick uint32
	select {
	case snapTick = <-doneA:
	case err := <-errA:
		t.Fatal(err)
	}
	if snapTick != 3 {
		t.Fatalf("first snapshotRequest tick = %d, want 3", snapTick)
	}
	snapPayload := []byte("snapshot-payload-v03")
	snapHash := uint32(0x55AA1234)
	// TURN 3 was already received by player 1, so nextTurn > 3 is guaranteed.
	sendJSONMsg(t, ctx, a, protocol.SnapshotUpload{
		Type:       "snapshotUpload",
		Tick:       snapTick,
		Hash:       snapHash,
		DataBase64: base64.StdEncoding.EncodeToString(snapPayload),
	})
	_ = b.CloseNow()

	// Wait on player a for the in-TURN ControlAI takeover of player 1 and verify NO legacy JSON takeover is emitted.
	var sawControlAI bool
	pingTick := time.NewTicker(20 * time.Millisecond)
	defer pingTick.Stop()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-pingTick.C:
				_ = a.Write(ctx, websocket.MessageBinary, protocol.Ping{Nonce: 1}.Encode())
			}
		}
	}()
	for !sawControlAI {
		typ, data, err := a.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ == websocket.MessageText {
			var m map[string]any
			if json.Unmarshal(data, &m) == nil && m["type"] == "takeover" {
				t.Fatalf("legacy JSON takeover must not be sent: %v", m)
			}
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
		for _, c := range tr.Commands {
			if c.Kind == protocol.KindPlayerControl && c.Player == protocol.SystemPlayer &&
				bytes.Equal(c.Body, []byte{1, protocol.ControlAI}) {
				sawControlAI = true
			}
		}
	}

	// Player 1 resumes and must receive welcome, resumeSnapshot, and contiguous turns starting at snapTick.
	b2 := dial(t, ctx, url)
	defer b2.CloseNow()
	sendJSONMsg(t, ctx, b2, protocol.Hello{
		Type:            "hello",
		ProtocolVersion: protocol.ProtocolVersion,
		SimVersion:      1,
		ContentVersion:  7,
		MatchID:         "m-res",
		Resume:          true,
		PlayerID:        1,
	})
	w := readJSON(t, ctx, b2)
	if w["type"] != "welcome" || uint32(w["startTick"].(float64)) != snapTick {
		t.Fatalf("resume welcome = %v, want startTick=%d", w, snapTick)
	}
	rs := readJSON(t, ctx, b2)
	if rs["type"] != "resumeSnapshot" || uint32(rs["tick"].(float64)) != snapTick || uint32(rs["hash"].(float64)) != snapHash {
		t.Fatalf("resumeSnapshot = %v", rs)
	}
	gotBytes, err := base64.StdEncoding.DecodeString(rs["dataBase64"].(string))
	if err != nil || !bytes.Equal(gotBytes, snapPayload) {
		t.Fatalf("snapshot bytes = %q, err=%v", gotBytes, err)
	}
	currentTurn := uint32(rs["currentTurn"].(float64))
	wantTick := snapTick
	for wantTick <= currentTurn+2 {
		typ, data, err := b2.Read(ctx)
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
		if tr.Tick != wantTick {
			t.Fatalf("turn gap/dup on resume: got %d, want %d", tr.Tick, wantTick)
		}
		wantTick++
	}

	// Send caughtUp and confirm ControlHuman arrives in-TURN.
	sendJSONMsg(t, ctx, b2, protocol.CaughtUp{Type: "caughtUp", Tick: wantTick, Hash: 0})
	var sawControlHuman bool
	for !sawControlHuman {
		typ, data, err := b2.Read(ctx)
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
		for _, c := range tr.Commands {
			if c.Kind == protocol.KindPlayerControl && c.Player == protocol.SystemPlayer &&
				bytes.Equal(c.Body, []byte{1, protocol.ControlHuman}) {
				sawControlHuman = true
			}
		}
		if tr.Tick > wantTick+100 {
			t.Fatal("ControlHuman never arrived after caughtUp")
		}
	}
}

func TestEmptyGracePeriodAndNotFound(t *testing.T) {
	srv := New(Options{
		Room:             relay.Config{Players: 2, TickInterval: 10 * time.Millisecond},
		EmptyGracePeriod: 60 * time.Millisecond,
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer srv.Close()
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m-grace"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	a, b := dial(t, ctx, url), dial(t, ctx, url)
	sendJSONMsg(t, ctx, a, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-grace"})
	_ = readJSON(t, ctx, a)
	sendJSONMsg(t, ctx, b, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-grace"})
	_ = readJSON(t, ctx, b)

	_ = a.CloseNow()
	_ = b.CloseNow()
	time.Sleep(15 * time.Millisecond)
	if srv.MatchCount() != 1 {
		t.Fatalf("match evicted before grace period elapsed: count=%d", srv.MatchCount())
	}

	deadline := time.Now().Add(2 * time.Second)
	for srv.MatchCount() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if srv.MatchCount() != 0 {
		t.Fatalf("match not removed after grace period: count=%d", srv.MatchCount())
	}

	late := dial(t, ctx, url)
	defer late.CloseNow()
	sendJSONMsg(t, ctx, late, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-grace", Resume: true, PlayerID: 0})
	if m := readJSON(t, ctx, late); m["reason"] != string(protocol.RejectMatchNotFound) {
		t.Fatalf("late resume reject = %v", m)
	}
}
