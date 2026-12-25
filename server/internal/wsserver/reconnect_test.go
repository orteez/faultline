package wsserver

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
	"github.com/orteez/faultline/server/internal/replay"
)

type harness struct {
	t       *testing.T
	ctx     context.Context
	srv     *Server
	signer  *auth.TicketSigner
	url     string
	records chan replay.Record
}

// newHarness runs a verified relay with a 20x faster clock.
func newHarness(t *testing.T, mutate func(*Options)) *harness {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := auth.NewTicketSigner(priv)
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := auth.NewTicketVerifier([]ed25519.PublicKey{pub})
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, signer: signer, records: make(chan replay.Record, 8)}
	opts := Options{
		Room:                relay.Config{TickInterval: 5 * time.Millisecond, HashInterval: 10, SilenceTimeout: 2 * time.Second},
		Tickets:             verifier,
		SpectatorDelayTicks: -1,
		Logger:              slog.New(slog.NewTextHandler(io.Discard, nil)),
		OnMatchEnd:          func(r replay.Record) { h.records <- r },
	}
	if mutate != nil {
		mutate(&opts)
	}
	h.srv = New(opts)
	hs := httptest.NewServer(h.srv)
	var cancel context.CancelFunc
	h.ctx, cancel = context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(func() { cancel(); h.srv.Close(); hs.Close() })
	h.url = "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match="
	return h
}

func descriptor(matchID string) protocol.MatchDescriptor {
	return protocol.MatchDescriptor{
		V: 1, MatchID: matchID, Seed: 7, Mode: protocol.Mode1v1,
		Versions: protocol.MatchVersions{Sim: 1, Protocol: protocol.ProtocolVersion, Content: 7},
		Map:      protocol.MatchMap{ID: "sunlit-canyon", Hash: 1},
		Rules:    protocol.MatchRules{Disasters: "off", StartingSupply: 600},
		Slots: []protocol.MatchSlot{
			{Slot: 0, Team: 0, Leader: "terra", Controller: protocol.ControllerHuman},
			{Slot: 1, Team: 1, Leader: "mara", Controller: protocol.ControllerHuman},
		},
	}
}

func hello(matchID string) protocol.Hello {
	return protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: matchID}
}

func (h *harness) play(d protocol.MatchDescriptor, slot int) protocol.Hello {
	h.t.Helper()
	tok, _, err := h.signer.SignPlay("acct", slot, d)
	if err != nil {
		h.t.Fatal(err)
	}
	msg := hello(d.MatchID)
	msg.Token = tok
	return msg
}

func (h *harness) connect(matchID string, msg protocol.Hello) (*websocket.Conn, map[string]any) {
	h.t.Helper()
	ws := dial(h.t, h.ctx, h.url+matchID)
	ws.SetReadLimit(1 << 22)
	h.t.Cleanup(func() { _ = ws.CloseNow() })
	sendJSONMsg(h.t, h.ctx, ws, msg)
	return ws, readJSON(h.t, h.ctx, ws)
}

func (h *harness) rejected(matchID string, msg protocol.Hello, want protocol.RejectReason) {
	h.t.Helper()
	ws, m := h.connect(matchID, msg)
	if m["reason"] != string(want) {
		h.t.Fatalf("got %v, want %s", m, want)
	}
	if _, _, err := ws.Read(h.ctx); websocket.CloseStatus(err) != websocket.StatusCode(protocol.CloseCode(want)) {
		h.t.Fatalf("close status %v", err)
	}
}

// seat connects both players of a 1v1 and returns sockets and welcomes.
func (h *harness) seat(d protocol.MatchDescriptor) (a, b *websocket.Conn, wa, wb map[string]any) {
	h.t.Helper()
	a, wa = h.connect(d.MatchID, h.play(d, 0))
	b, wb = h.connect(d.MatchID, h.play(d, 1))
	if wa["type"] != "welcome" || wb["type"] != "welcome" {
		h.t.Fatalf("welcomes %v %v", wa, wb)
	}
	return a, b, wa, wb
}

// player keeps a socket honest: it echoes pings, reports hash(tick) after every
// checkpoint and hands each message to the returned channel.
func player(ctx context.Context, ws *websocket.Conn, hash func(uint32) uint32) <-chan any {
	out := make(chan any, 4096)
	go func() {
		defer close(out)
		for {
			typ, data, err := ws.Read(ctx)
			if err != nil {
				out <- err
				return
			}
			if typ == websocket.MessageText {
				var m map[string]any
				_ = json.Unmarshal(data, &m)
				out <- m
				continue
			}
			msg, err := protocol.Decode(data)
			if err != nil {
				continue
			}
			switch v := msg.(type) {
			case protocol.Ping:
				_ = ws.Write(ctx, websocket.MessageBinary, protocol.Pong(v).Encode())
				continue
			case protocol.Turn:
				if t := v.Tick + 1; t%10 == 0 && hash != nil {
					_ = ws.Write(ctx, websocket.MessageBinary, protocol.Hash{Tick: t, StateHash: hash(t)}.Encode())
				}
			}
			out <- msg
		}
	}()
	return out
}

func await[T any](t *testing.T, ch <-chan any, match func(T) bool) T {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case v, ok := <-ch:
			if !ok {
				t.Fatal("socket closed while waiting")
			}
			if x, is := v.(T); is && match(x) {
				return x
			}
		case <-deadline:
			t.Fatalf("timed out waiting for %T", *new(T))
		}
	}
}

func jsonType(name string) func(map[string]any) bool {
	return func(m map[string]any) bool { return m["type"] == name }
}

func controlTurn(slot, mode uint8) func(protocol.Turn) bool {
	return func(tr protocol.Turn) bool {
		for _, c := range tr.Commands {
			if c.Kind == protocol.KindPlayerControl && c.Body[0] == slot && c.Body[1] == mode {
				return true
			}
		}
		return false
	}
}

func same(t uint32) uint32 { return t * 31 }

func TestTicketAdmission(t *testing.T) {
	h := newHarness(t, nil)
	d := descriptor("m-adm")

	noTicket := hello("m-adm")
	h.rejected("m-adm", noTicket, protocol.RejectBadToken)
	noTicket.Token = "garbage.token"
	h.rejected("m-adm", noTicket, protocol.RejectBadToken)
	h.rejected("m-other", h.play(d, 0), protocol.RejectMatchNotFound)
	spectate, _, err := h.signer.SignSpectate("acct", d)
	if err != nil {
		t.Fatal(err)
	}
	asPlayer := hello("m-adm")
	asPlayer.Token = spectate
	h.rejected("m-adm", asPlayer, protocol.RejectBadToken)
	asSpectator := h.play(d, 0)
	asSpectator.Role = "spectator"
	h.rejected("m-adm", asSpectator, protocol.RejectBadToken)

	// The ticket names the slot, whatever the client says and whoever came first.
	first := h.play(d, 1)
	first.PlayerID = 0
	ws, w := h.connect("m-adm", first)
	if w["playerId"].(float64) != 1 || len(w["resumeToken"].(string)) != 32 ||
		w["descriptor"].(map[string]any)["seed"].(float64) != 7 {
		t.Fatalf("welcome = %v", w)
	}
	// Once the client has spoken, its ticket is spent.
	heard(t, h.ctx, ws)
	h.rejected("m-adm", first, protocol.RejectSlotClaimed)
	other := d
	other.Seed = 8
	h.rejected("m-adm", h.play(other, 0), protocol.RejectSetupMismatch)
	// A ticket holder cannot resume anyone without the resume token.
	steal := h.play(d, 0)
	steal.Resume, steal.PlayerID = true, 1
	h.rejected("m-adm", steal, protocol.RejectBadResumeToken)
}

func TestSetupMismatchSendsNoTurn(t *testing.T) {
	h := newHarness(t, nil)
	a, b, _, _ := h.seat(descriptor("m-setup"))
	for i, ws := range []*websocket.Conn{a, b} {
		if err := ws.Write(h.ctx, websocket.MessageBinary, protocol.Hash{StateHash: uint32(i)}.Encode()); err != nil {
			t.Fatal(err)
		}
	}
	for _, ws := range []*websocket.Conn{a, b} {
		typ, data, err := ws.Read(h.ctx)
		if err != nil || typ != websocket.MessageText || !strings.Contains(string(data), "setup_mismatch") {
			t.Fatalf("got %s %v", data, err)
		}
		if _, _, err := ws.Read(h.ctx); websocket.CloseStatus(err) != 4006 {
			t.Fatalf("close %v", err)
		}
	}
	if rec := <-h.records; rec.Started || rec.Reason != relay.ReasonSetupMismatch {
		t.Fatalf("record = %+v", rec)
	}
	// The released match cannot be re-created by a still-valid ticket.
	h.rejected("m-setup", h.play(descriptor("m-setup"), 0), protocol.RejectMatchEnded)
}

// ADR-0029 verification: zero-latency clients that disagree are caught at the
// first checkpoint.
func TestDesyncAtFirstCheckpoint(t *testing.T) {
	h := newHarness(t, nil)
	a, b, _, _ := h.seat(descriptor("m-desync"))
	gate(t, h.ctx, a, b)
	ca := player(h.ctx, a, same)
	player(h.ctx, b, func(tick uint32) uint32 { return tick })
	d := await(t, ca, jsonType("desync"))
	if d["tick"].(float64) != 10 {
		t.Fatalf("desync = %v", d)
	}
	if end := await(t, ca, jsonType("matchEnd")); end["reason"] != protocol.EndDesync {
		t.Fatalf("end = %v", end)
	}
}

func TestResumeRebuildAndHandBack(t *testing.T) {
	h := newHarness(t, nil)
	a, b, _, wb := h.seat(descriptor("m-res"))
	gate(t, h.ctx, a, b)
	ca := player(h.ctx, a, same)
	bctx, bcancel := context.WithCancel(h.ctx)
	player(bctx, b, same)

	await(t, ca, func(tr protocol.Turn) bool { return tr.Tick >= 40 })
	bcancel()
	_ = b.CloseNow()
	await(t, ca, controlTurn(1, protocol.ControlAI)) // silence takeover

	resume := hello("m-res")
	resume.Resume, resume.ResumeToken = true, wb["resumeToken"].(string)
	b2, w := h.connect("m-res", resume)
	if w["type"] != "welcome" || w["playerId"].(float64) != 1 || w["resumeToken"] == wb["resumeToken"] || w["startTick"].(float64) != 0 {
		t.Fatalf("welcome = %v", w)
	}
	rs := readJSON(t, h.ctx, b2)
	if rs["type"] != "resumeState" || rs["tick"].(float64) != 0 || rs["data"] != nil || rs["currentTurn"].(float64) < 40 {
		t.Fatalf("resumeState = %v", rs)
	}

	// The HASH reports of a caught-up client are enough to hand the slot back.
	cb := player(h.ctx, b2, same)
	await(t, cb, controlTurn(1, protocol.ControlHuman))
	await(t, ca, controlTurn(1, protocol.ControlHuman))
}

// ADR-0036 §2: a wrong caughtUp from an AI-held slot is answered on the live
// socket with a resync from tick 0.
func TestWrongCaughtUpResyncs(t *testing.T) {
	h := newHarness(t, nil)
	a, b, _, wb := h.seat(descriptor("m-wrong"))
	gate(t, h.ctx, a, b)
	ca := player(h.ctx, a, same)
	bctx, bcancel := context.WithCancel(h.ctx)
	player(bctx, b, same)
	await(t, ca, func(tr protocol.Turn) bool { return tr.Tick >= 20 })
	bcancel()
	_ = b.CloseNow()
	await(t, ca, controlTurn(1, protocol.ControlAI))

	resume := hello("m-wrong")
	resume.Resume, resume.ResumeToken = true, wb["resumeToken"].(string)
	b2, _ := h.connect("m-wrong", resume)
	rs := readJSON(t, h.ctx, b2)
	cb := player(h.ctx, b2, nil)
	level := await(t, cb, func(tr protocol.Turn) bool {
		return float64(tr.Tick) > rs["currentTurn"].(float64) && (tr.Tick+1)%10 == 0
	})
	sendJSONMsg(t, h.ctx, b2, protocol.CaughtUp{Type: "caughtUp", Tick: level.Tick + 1, Hash: 5})
	again := await(t, cb, jsonType("resumeState"))
	if again["currentTurn"].(float64) <= float64(level.Tick) {
		t.Fatalf("resumeState = %v", again)
	}
	await(t, cb, func(tr protocol.Turn) bool { return tr.Tick == 0 })
}

func TestMatchResultEndsAndSpools(t *testing.T) {
	// No checkpoint is judged after tick 0, so the claim cannot arrive too late.
	h := newHarness(t, func(o *Options) { o.EndLinger, o.Room.HashInterval = 200*time.Millisecond, 1000 })
	a, b, _, _ := h.seat(descriptor("m-end"))
	gate(t, h.ctx, a, b)
	ca, cb := player(h.ctx, a, same), player(h.ctx, b, same)
	await(t, ca, func(tr protocol.Turn) bool { return tr.Tick >= 5 })
	await(t, cb, func(tr protocol.Turn) bool { return tr.Tick >= 5 })
	for _, ws := range []*websocket.Conn{a, b} {
		sendJSONMsg(t, h.ctx, ws, protocol.MatchResult{Type: "matchResult", Tick: 5, WinnerTeam: 1, Reason: "control", Hash: 9})
	}
	for _, ch := range []<-chan any{ca, cb} {
		end := await(t, ch, jsonType("matchEnd"))
		if end["reason"] != protocol.EndResult || end["winnerTeam"].(float64) != 1 || end["tick"].(float64) != 5 {
			t.Fatalf("matchEnd = %v", end)
		}
		// Sockets close normally after the linger.
		if err := await(t, ch, func(error) bool { return true }); websocket.CloseStatus(err) != websocket.StatusNormalClosure {
			t.Fatalf("close = %v", err)
		}
	}
	if rec := <-h.records; rec.WinnerTeam != 1 || rec.FinalHash != 9 || !rec.Verified {
		t.Fatalf("record = %+v", rec)
	}
	if m := h.srv.Metrics(); m.MatchesActive != 0 || m.Endings[protocol.EndResult] != 1 {
		t.Fatalf("metrics = %+v", m)
	}
}

func TestDrain(t *testing.T) {
	h := newHarness(t, nil)
	a, b, _, _ := h.seat(descriptor("m-drain"))
	gate(t, h.ctx, a, b)
	ca := player(h.ctx, a, same)
	player(h.ctx, b, same)
	h.srv.StartDraining()
	h.rejected("m-new", h.play(descriptor("m-new"), 0), protocol.RejectServerDraining)
	await(t, ca, func(tr protocol.Turn) bool { return tr.Tick >= 5 }) // still running

	ctx, cancel := context.WithTimeout(h.ctx, 100*time.Millisecond)
	defer cancel()
	h.srv.Drain(ctx)
	select {
	case rec := <-h.records:
		if rec.Reason != protocol.EndRelayShutdown {
			t.Fatalf("record = %+v", rec)
		}
	default:
		t.Fatal("Drain returned before the record was handed over")
	}
	if end := await(t, ca, jsonType("matchEnd")); end["reason"] != protocol.EndRelayShutdown {
		t.Fatalf("end = %v", end)
	}
}

func TestDevRelayTakesFirstDescriptor(t *testing.T) {
	h := newHarness(t, func(o *Options) { o.Tickets = nil })
	d := descriptor("m-dev")
	msg := hello("m-dev")
	msg.Descriptor, _ = d.Encode()
	_, w := h.connect("m-dev", msg)
	if w["descriptor"].(map[string]any)["map"].(map[string]any)["id"] != "sunlit-canyon" {
		t.Fatalf("welcome = %v", w)
	}
	other := d
	other.Seed = 99
	second := hello("m-dev")
	second.Descriptor, _ = other.Encode()
	_, w = h.connect("m-dev", second)
	if w["descriptor"].(map[string]any)["seed"].(float64) != 7 {
		t.Fatalf("second welcome = %v", w)
	}
}
