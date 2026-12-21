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

	// Player 1 resumes and must receive welcome, resumeState, and contiguous turns starting at snapTick.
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
	if rs["type"] != "resumeState" || uint32(rs["tick"].(float64)) != snapTick || uint32(rs["hash"].(float64)) != snapHash {
		t.Fatalf("resumeState = %v", rs)
	}
	gotBytes, err := base64.StdEncoding.DecodeString(rs["data"].(string))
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

func TestSpectatorDelayedTurnsReadOnlyAndCap(t *testing.T) {
	srv := New(Options{
		Room:                relay.Config{Players: 2, TickInterval: 10 * time.Millisecond, SilenceTimeout: 5 * time.Second},
		SpectatorDelayTicks: 4,
		MaxSpectators:       1,
		EmptyGracePeriod:    -1,
		Logger:              slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer srv.Close()
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m-spec"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Joining as spectator before match exists is rejected.
	missing := dial(t, ctx, url)
	defer missing.CloseNow()
	sendJSONMsg(t, ctx, missing, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-spec", Role: "spectator"})
	if m := readJSON(t, ctx, missing); m["reason"] != string(protocol.RejectMatchNotFound) {
		t.Fatalf("missing match spectator reject = %v", m)
	}

	// Start match.
	a, b := dial(t, ctx, url), dial(t, ctx, url)
	defer a.CloseNow()
	defer b.CloseNow()
	sendJSONMsg(t, ctx, a, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-spec"})
	_ = readJSON(t, ctx, a) // welcome
	sendJSONMsg(t, ctx, b, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-spec"})
	_ = readJSON(t, ctx, b) // welcome
	_ = readJSON(t, ctx, a) // start
	_ = readJSON(t, ctx, b) // start

	// Wait until at least turn 6 has been emitted so cutoff >= 2.
	var liveTick uint32
	for liveTick < 6 {
		typ, data, err := a.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ != websocket.MessageBinary {
			continue
		}
		if msg, err := protocol.Decode(data); err == nil {
			if tr, ok := msg.(protocol.Turn); ok {
				liveTick = tr.Tick
			}
		}
	}

	// Attach spectator.
	spec := dial(t, ctx, url)
	defer spec.CloseNow()
	sendJSONMsg(t, ctx, spec, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-spec", Role: "spectator"})
	sw := readJSON(t, ctx, spec)
	if sw["type"] != "welcome" || uint8(sw["playerId"].(float64)) != relay.SpectatorPlayerID {
		t.Fatalf("spectator welcome = %v", sw)
	}

	// Second spectator exceeds MaxSpectators=1 -> RejectMatchFull.
	spec2 := dial(t, ctx, url)
	defer spec2.CloseNow()
	sendJSONMsg(t, ctx, spec2, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-spec", Role: "spectator"})
	if m := readJSON(t, ctx, spec2); m["reason"] != string(protocol.RejectMatchFull) {
		t.Fatalf("second spectator reject = %v", m)
	}

	// Metrics include 2 players and 1 spectator.
	ms := srv.Metrics()
	if ms.MatchesActive != 1 || ms.PlayersConnected != 2 || ms.SpectatorsConnected != 1 {
		t.Fatalf("metrics = %+v, want matches=1 players=2 specs=1", ms)
	}

	// Spectator attempts read-only violations: Submit, Hash, quickPing, snapshotUpload, caughtUp.
	specStop, _ := protocol.NewCommand(0, protocol.Stop{Units: []uint16{99}})
	specSubmit, _ := (protocol.Submit{TargetTick: liveTick + 2, Commands: []protocol.Command{specStop}}).Encode()
	_ = spec.Write(ctx, websocket.MessageBinary, specSubmit)
	_ = spec.Write(ctx, websocket.MessageBinary, protocol.Hash{Tick: 0, StateHash: 0xDEAD}.Encode())
	sendJSONMsg(t, ctx, spec, protocol.QuickPing{Type: "quickPing", Kind: "attack", X: 1, Y: 2})
	sendJSONMsg(t, ctx, spec, protocol.SnapshotUpload{Type: "snapshotUpload", Tick: 1, Hash: 1, DataBase64: base64.StdEncoding.EncodeToString([]byte("bad"))})
	sendJSONMsg(t, ctx, spec, protocol.CaughtUp{Type: "caughtUp", Tick: 1, Hash: 1})

	// Spectator receives contiguous turns starting at 0, and player a never sees spectator's Stop or QuickPing.
	var wantSpecTick uint32
	for wantSpecTick < 10 {
		typ, data, err := spec.Read(ctx)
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
		if tr.Tick != wantSpecTick {
			t.Fatalf("spectator turn gap/dup: got %d, want %d", tr.Tick, wantSpecTick)
		}
		if len(tr.Commands) != 0 {
			t.Fatalf("spectator command leaked into turn %d: %+v", tr.Tick, tr.Commands)
		}
		wantSpecTick++
	}

	// Drain player a briefly to confirm spectator's quickPing and Submit never reached players.
	pCtx, pCancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer pCancel()
	for {
		typ, data, err := a.Read(pCtx)
		if err != nil {
			break
		}
		if typ == websocket.MessageText {
			var m map[string]any
			if json.Unmarshal(data, &m) == nil && m["type"] == "quickPing" {
				t.Fatalf("spectator quickPing leaked to player: %v", m)
			}
			continue
		}
		if msg, err := protocol.Decode(data); err == nil {
			if tr, ok := msg.(protocol.Turn); ok && len(tr.Commands) > 0 {
				t.Fatalf("spectator Submit leaked into player turn %d: %+v", tr.Tick, tr.Commands)
			}
		}
	}
}

func TestPerMatchPlayersQueryParamAndMetricsAndReplayUpload(t *testing.T) {
	replayCh := make(chan struct {
		matchID string
		data    []byte
	}, 2)
	srv := New(Options{
		Room:                relay.Config{Players: 2, TickInterval: 10 * time.Millisecond, HashInterval: 20},
		SpectatorDelayTicks: -1,
		EmptyGracePeriod:    -1,
		Logger:              slog.New(slog.NewTextHandler(io.Discard, nil)),
		OnMatchEnd: func(matchID string, replayJSON []byte) {
			replayCh <- struct {
				matchID string
				data    []byte
			}{matchID: matchID, data: replayJSON}
		},
	})
	hs := httptest.NewServer(srv)
	defer hs.Close()
	url := "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match=m-2v2&players=4"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Connect 4 players into the 2v2 room created via ?players=4.
	conns := make([]*websocket.Conn, 4)
	for i := range 4 {
		c := dial(t, ctx, url)
		defer c.CloseNow()
		conns[i] = c
		sendJSONMsg(t, ctx, c, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 6, ContentVersion: 99, MatchID: "m-2v2"})
		w := readJSON(t, ctx, c)
		if w["type"] != "welcome" || int(w["playerId"].(float64)) != i || len(w["descriptor"].(map[string]any)["slots"].([]any)) != 4 {
			t.Fatalf("player %d welcome = %v", i, w)
		}
	}
	for i, c := range conns {
		if s := readJSON(t, ctx, c); s["type"] != "start" {
			t.Fatalf("player %d expected start, got %v", i, s)
		}
	}

	// Player 0 submits a Stop command so the replay TurnLog is non-empty.
	stopCmd, err := protocol.NewCommand(0, protocol.Stop{Units: []uint16{1, 2}})
	if err != nil {
		t.Fatal(err)
	}
	frame, err := (protocol.Submit{TargetTick: 1, Commands: []protocol.Command{stopCmd}}).Encode()
	if err != nil {
		t.Fatal(err)
	}
	if err := conns[0].Write(ctx, websocket.MessageBinary, frame); err != nil {
		t.Fatal(err)
	}

	// Wait until player 0 sees the Stop command echoed in a TURN.
	for {
		typ, data, err := conns[0].Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ != websocket.MessageBinary {
			continue
		}
		if msg, derr := protocol.Decode(data); derr == nil {
			if tr, ok := msg.(protocol.Turn); ok && len(tr.Commands) > 0 {
				break
			}
		}
	}

	ms := srv.Metrics()
	if ms.MatchesActive != 1 || ms.PlayersConnected != 4 || ms.TurnsBroadcast == 0 {
		t.Fatalf("metrics = %+v", ms)
	}

	// Closing the server triggers OnMatchEnd exactly once with faultline-golden@1 JSON.
	srv.Close()
	var got struct {
		matchID string
		data    []byte
	}
	select {
	case got = <-replayCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnMatchEnd replay upload")
	}
	if got.matchID != "m-2v2" {
		t.Fatalf("replay matchID = %q, want m-2v2", got.matchID)
	}

	var doc map[string]any
	if err := json.Unmarshal(got.data, &doc); err != nil {
		t.Fatalf("unmarshal replay json: %v (%s)", err, got.data)
	}
	if doc["format"] != "faultline-golden@1" || doc["name"] != "m-2v2" || doc["mode"] != "2v2" {
		t.Fatalf("unexpected replay header: %+v", doc)
	}
	vers := doc["versions"].(map[string]any)
	if int(vers["sim"].(float64)) != 6 || int(vers["protocol"].(float64)) != protocol.ProtocolVersion || uint32(vers["content"].(float64)) != 99 {
		t.Fatalf("unexpected replay versions: %+v", vers)
	}
	cfg := doc["config"].(map[string]any)
	if int(cfg["players"].(float64)) != 4 || int(doc["hashInterval"].(float64)) != 20 {
		t.Fatalf("unexpected replay config/hashInterval: %+v", doc)
	}
	cps, ok := doc["checkpoints"].([]any)
	if !ok || len(cps) != 0 {
		t.Fatalf("expected empty checkpoints array, got %#v", doc["checkpoints"])
	}
	cmds := doc["commands"].([]any)
	if len(cmds) != 1 {
		t.Fatalf("expected 1 non-empty turn, got %+v", cmds)
	}
	turn0 := cmds[0].(map[string]any)
	c0 := turn0["commands"].([]any)[0].(map[string]any)
	if int(c0["kind"].(float64)) != int(protocol.KindStop) || int(c0["player"].(float64)) != 0 {
		t.Fatalf("unexpected replay command: %+v", c0)
	}
	units := c0["units"].([]any)
	if len(units) != 2 || int(units[0].(float64)) != 1 || int(units[1].(float64)) != 2 {
		t.Fatalf("unexpected stop units: %+v", units)
	}
	select {
	case extra := <-replayCh:
		t.Fatalf("OnMatchEnd invoked more than once: %+v", extra.matchID)
	case <-time.After(100 * time.Millisecond):
	}
}
