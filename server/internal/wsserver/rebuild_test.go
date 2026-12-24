package wsserver

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

// inbox is every data frame one socket received, in order. It answers a
// snapshotRequest the way an older client does, so that a relay that still asked
// would also get, and could serve, an upload.
type inbox struct {
	mu     sync.Mutex
	frames []any // map[string]any for text frames, protocol.Turn
}

func receive(ctx context.Context, ws *websocket.Conn) *inbox {
	in := &inbox{}
	go func() {
		for {
			typ, data, err := ws.Read(ctx)
			if err != nil {
				return
			}
			var frame any
			if typ == websocket.MessageText {
				var m map[string]any
				_ = json.Unmarshal(data, &m)
				if m["type"] == "snapshotRequest" {
					tick := uint32(m["tick"].(float64))
					up, _ := json.Marshal(protocol.SnapshotUpload{Type: "snapshotUpload", Tick: tick, Hash: same(tick), DataBase64: "c25hcA=="})
					_ = ws.Write(ctx, websocket.MessageText, up)
				}
				frame = m
			} else if msg, err := protocol.Decode(data); err != nil {
				continue
			} else if tr, ok := msg.(protocol.Turn); ok {
				frame = tr
			} else {
				continue
			}
			in.mu.Lock()
			in.frames = append(in.frames, frame)
			in.mu.Unlock()
		}
	}()
	return in
}

// reach waits for the live turn for tick: everything the relay sent before it
// has then arrived, and any upload answering a request is on its way.
func (in *inbox) reach(t *testing.T, tick uint32) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(100 * time.Microsecond) {
		in.mu.Lock()
		found := false
		for i := len(in.frames) - 1; i >= 0; i-- {
			if tr, ok := in.frames[i].(protocol.Turn); ok {
				found = tr.Tick >= tick
				break
			}
		}
		in.mu.Unlock()
		if found {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("turn %d never arrived", tick)
		}
	}
}

// catchUp waits for the newest resumeState and the turns it announces, and
// checks that it carries no state and that the turns 0 .. currentTurn-1 follow.
func (in *inbox) catchUp(t *testing.T, label string) []protocol.Turn {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		in.mu.Lock()
		at := -1
		var rs map[string]any
		for i, f := range in.frames {
			if m, ok := f.(map[string]any); ok && m["type"] == "resumeState" {
				at, rs = i, m
			}
		}
		var turns []protocol.Turn
		want := -1
		if at >= 0 {
			want = int(rs["currentTurn"].(float64))
			for _, f := range in.frames[at+1:] {
				if tr, ok := f.(protocol.Turn); ok && len(turns) < want {
					turns = append(turns, tr)
				}
			}
		}
		in.mu.Unlock()
		if want >= 0 && len(turns) == want {
			if rs["data"] != nil || rs["tick"].(float64) != 0 || rs["hash"].(float64) != 0 {
				t.Fatalf("%s: resumeState carries state: tick %v hash %v data %v", label, rs["tick"], rs["hash"], rs["data"] != nil)
			}
			for i, tr := range turns {
				if tr.Tick != uint32(i) {
					t.Fatalf("%s: turn %d is for tick %d", label, i, tr.Tick)
				}
			}
			return turns
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: got %d of %d turns after resumeState", label, len(turns), want)
		}
	}
}

func (in *inbox) asked() (n int) {
	in.mu.Lock()
	defer in.mu.Unlock()
	for _, f := range in.frames {
		if m, ok := f.(map[string]any); ok && m["type"] == "snapshotRequest" {
			n++
		}
	}
	return n
}

// ADR-0034 §1: the relay asks for no snapshot, keeps none an old client sends,
// and every rejoin, resync and spectator catch-up is turns from tick 0.
func TestRelayHoldsNoStateAcrossALongMatch(t *testing.T) {
	const spectatorDelay = 600
	h := newHarness(t, func(o *Options) {
		// The test drives the ticks itself.
		o.Room = relay.Config{TickInterval: time.Hour, HashInterval: 50, SilenceTimeout: time.Second, CommandBurst: 1 << 20}
		o.SpectatorDelayTicks = spectatorDelay
	})
	d := descriptor("m-long")
	d.Mode = protocol.Mode2v2
	d.Slots = []protocol.MatchSlot{
		{Slot: 0, Team: 0, Leader: "terra", Controller: protocol.ControllerHuman},
		{Slot: 1, Team: 0, Leader: "mara", Controller: protocol.ControllerHuman},
		{Slot: 2, Team: 1, Leader: "terra", Controller: protocol.ControllerHuman},
		{Slot: 3, Team: 1, Leader: "mara", Controller: protocol.ControllerHuman},
	}
	var socks []*websocket.Conn
	var tokens []string
	var boxes []*inbox
	for slot := range 4 {
		ws, w := h.connect(d.MatchID, h.play(d, slot))
		socks, tokens = append(socks, ws), append(tokens, w["resumeToken"].(string))
		boxes = append(boxes, receive(h.ctx, ws))
	}
	gate(t, h.ctx, socks...)
	h.srv.mu.Lock()
	m := h.srv.matches[d.MatchID]
	h.srv.mu.Unlock()
	for !m.room.Started() {
		time.Sleep(time.Millisecond)
	}

	report := func(slot relay.PlayerID, tick, hash uint32) {
		t.Helper()
		m.dispatchMu.Lock()
		defer m.dispatchMu.Unlock()
		evs, err := m.room.ReportHash(slot, protocol.Hash{Tick: tick, StateHash: hash})
		if err != nil {
			t.Fatal(err)
		}
		m.dispatch(evs)
	}
	tick := func() {
		m.dispatchMu.Lock()
		defer m.dispatchMu.Unlock()
		m.dispatch(m.room.Tick())
	}
	play := func(ticks int, voters ...relay.PlayerID) {
		for range ticks {
			if next := m.room.NextTurn(); next%40 == 1 {
				stop, _ := protocol.NewCommand(uint8(voters[0]), protocol.Stop{Units: []uint16{uint16(next)}})
				if _, err := m.room.Submit(voters[0], protocol.Submit{TargetTick: next, Commands: []protocol.Command{stop}}); err != nil {
					t.Fatal(err)
				}
			}
			tick()
			if next := m.room.NextTurn(); next%50 == 0 {
				for _, v := range voters {
					boxes[v].reach(t, next-1)
					report(v, next, same(next))
				}
			}
		}
	}

	play(5000, 0, 1, 2, 3)
	for i, in := range boxes {
		if n := in.asked(); n != 0 {
			t.Fatalf("player %d was asked for %d snapshots", i, n)
		}
	}
	// An older client's messages: an upload of the usual size, one unasked and
	// small, and a rejection. None is stored, answered or fatal to the socket.
	large := base64.StdEncoding.EncodeToString(make([]byte, 300<<10))
	for _, msg := range []any{
		protocol.SnapshotUpload{Type: "snapshotUpload", Tick: 4800, Hash: same(4800), DataBase64: large},
		protocol.SnapshotUpload{Type: "snapshotUpload", Tick: 4800, Hash: same(4800), DataBase64: "c25hcA=="},
		protocol.SnapshotRejected{Type: "snapshotRejected", Tick: 4800, Hash: same(4800)},
	} {
		sendJSONMsg(t, h.ctx, socks[3], msg)
	}

	// Desync resync: player 3 is the outlier at the next checkpoint. Its socket
	// is still open after the messages above.
	for range 50 {
		tick()
	}
	resyncAt := m.room.NextTurn()
	for slot, hash := range []uint32{same(resyncAt), same(resyncAt), same(resyncAt), 1} {
		report(relay.PlayerID(slot), resyncAt, hash)
	}
	resynced := boxes[3].catchUp(t, "resync")
	if len(resynced) != int(resyncAt) {
		t.Fatalf("resync: %d turns, want %d", len(resynced), resyncAt)
	}

	spectate, _, err := h.signer.SignSpectate("acct", d)
	if err != nil {
		t.Fatal(err)
	}
	spec := dial(t, h.ctx, h.url+d.MatchID)
	t.Cleanup(func() { _ = spec.CloseNow() })
	msg := hello(d.MatchID)
	msg.Role, msg.Token = "spectator", spectate
	sendJSONMsg(t, h.ctx, spec, msg)
	if got := receive(h.ctx, spec).catchUp(t, "spectator"); len(got) != int(resyncAt)-spectatorDelay {
		t.Fatalf("spectator: %d turns, want %d", len(got), int(resyncAt)-spectatorDelay)
	}

	// One remaining voter: the others drop, and the AI takes their slots.
	for _, ws := range socks[1:] {
		_ = ws.CloseNow()
	}
	time.Sleep(1100 * time.Millisecond)
	m.room.Touch(0)
	play(2000, 0)

	back := hello(d.MatchID)
	back.Resume, back.ResumeToken = true, tokens[1]
	ws := dial(t, h.ctx, h.url+d.MatchID)
	t.Cleanup(func() { _ = ws.CloseNow() })
	sendJSONMsg(t, h.ctx, ws, back)
	rejoined := receive(h.ctx, ws).catchUp(t, "rejoin")
	if len(rejoined) != int(m.room.NextTurn()) || len(rejoined) < 7000 {
		t.Fatalf("rejoin: %d turns at %d", len(rejoined), m.room.NextTurn())
	}
	// The turns are the ones the match was played with.
	var live []string
	boxes[0].mu.Lock()
	for _, f := range boxes[0].frames {
		if tr, ok := f.(protocol.Turn); ok && len(live) < len(rejoined) {
			b, _ := tr.Encode()
			live = append(live, string(b))
		}
	}
	boxes[0].mu.Unlock()
	commands := 0
	for i, tr := range rejoined[:len(live)] {
		b, _ := tr.Encode()
		if string(b) != live[i] {
			t.Fatalf("turn %d differs from the live one: %s", i, strings.TrimSpace(string(b)))
		}
		commands += len(tr.Commands)
	}
	if commands < 100 || boxes[0].asked() != 0 {
		t.Fatalf("%d commands, %d requests", commands, boxes[0].asked())
	}
}
