package wsserver

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
)

// Receive buffers of linkedProxy: a link that soon pushes back, and one with
// deep queues.
const (
	shallow = 16 << 10
	deep    = 1 << 20
)

// linkedProxy forwards TCP to target and passes what the server sends at rate
// bytes per second (0: not at all), so that it backs up into the relay's socket.
func linkedProxy(t *testing.T, target string, rate, receive int) string {
	t.Helper()
	u, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	upstream := u.Host
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			client, err := ln.Accept()
			if err != nil {
				return
			}
			server, err := dialLink(upstream, receive)
			if err != nil {
				_ = client.Close()
				continue
			}
			stop := context.AfterFunc(ctx, func() { _ = client.Close(); _ = server.Close() })
			wg.Add(2)
			go func() {
				defer wg.Done()
				_, _ = io.Copy(server, client)
				_ = server.Close()
			}()
			go func() {
				defer wg.Done()
				defer stop()
				defer client.Close()
				if rate == 0 {
					<-ctx.Done()
					return
				}
				buf := make([]byte, 4<<10)
				start, sent := time.Now(), 0
				for {
					n, err := server.Read(buf)
					if n > 0 {
						if _, werr := client.Write(buf[:n]); werr != nil {
							return
						}
						sent += n
						time.Sleep(time.Until(start.Add(time.Duration(sent) * time.Second / time.Duration(rate))))
					}
					if err != nil {
						return
					}
				}
			}()
		}
	}()
	t.Cleanup(func() { cancel(); _ = ln.Close(); wg.Wait() })
	u.Host = ln.Addr().String()
	return u.String()
}

// reading is what one socket received, in order.
type reading struct {
	mu    sync.Mutex
	turns uint32    // turns 0 .. turns-1 arrived, each once
	maxAt time.Time // when the last turn arrived
	gap   time.Duration
	end   string // the matchEnd reason
	err   error  // the read that ended it
	bad   string
	done  chan struct{}
}

// follow reads ws until it fails, requiring turns 0, 1, 2, ... and, once
// matchEnd arrived, no turn after it.
func follow(ctx context.Context, ws *websocket.Conn) *reading {
	rd := &reading{done: make(chan struct{})}
	go func() {
		defer close(rd.done)
		for {
			typ, data, err := ws.Read(ctx)
			rd.mu.Lock()
			switch {
			case err != nil:
				rd.err = err
			case typ == websocket.MessageText:
				var m protocol.MatchEnd
				if json.Unmarshal(data, &m) == nil && m.Type == "matchEnd" {
					rd.end = m.Reason
				}
			default:
				msg, derr := protocol.Decode(data)
				if tr, ok := msg.(protocol.Turn); ok {
					if tr.Tick != rd.turns && rd.bad == "" {
						rd.bad = "turn out of order"
					}
					if rd.end != "" {
						rd.bad = "turn after matchEnd"
					}
					rd.turns++
					if !rd.maxAt.IsZero() {
						rd.gap = max(rd.gap, time.Since(rd.maxAt))
					}
					rd.maxAt = time.Now()
				} else if derr != nil {
					rd.bad = derr.Error()
				}
			}
			rd.mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	return rd
}

func (rd *reading) state() (turns uint32, gap time.Duration, bad string, err error) {
	rd.mu.Lock()
	defer rd.mu.Unlock()
	return rd.turns, rd.gap, rd.bad, rd.err
}

// reach waits until n turns arrived in order on a socket that is still open.
func (rd *reading) reach(t *testing.T, n uint32, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for {
		turns, _, bad, err := rd.state()
		if bad != "" || err != nil {
			t.Fatalf("after %d of %d turns: %s %v", turns, n, bad, err)
		}
		if turns >= n {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d of %d turns in %s", turns, n, within)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func moveCommand() protocol.Command {
	return protocol.Command{Kind: protocol.KindMove, Body: append([]byte{0, 4}, bytes.Repeat([]byte{1}, 16)...)}
}

func (lm *longMatch) resumeAs(t *testing.T, ctx context.Context, url, token string) *websocket.Conn {
	t.Helper()
	// resume leaves the new token of whoever it seated in lm.token.
	defer func(player1 string) {
		if token != player1 {
			lm.token = player1
		}
	}(lm.token)
	lm.token = token
	ws := lm.resume(t, ctx, url)
	t.Cleanup(func() { _ = ws.CloseNow() })
	return ws
}

func noLeaks(t *testing.T, before int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for runtime.NumGoroutine() > before {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<20)
			t.Fatalf("goroutines %d, were %d\n%s", runtime.NumGoroutine(), before, buf[:runtime.Stack(buf, true)])
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// ADR-0034 §7: a resume over 256 kbit/s finishes while the match goes on. The
// live turns meanwhile far outnumber the send queue, which drops nobody, and
// the other player's turns stay on time.
func TestSlowResumeFallsBehindAndCatchesUp(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	lm := newLongMatch(t, Options{
		Room:      relay.Config{TickInterval: 20 * time.Millisecond, MaxTicks: 1 << 20, SilenceTimeout: time.Minute},
		SendQueue: 16,
	}, 8000, 3, moveCommand()) // more than the socket buffers hold
	other := follow(ctx, lm.resumeAs(t, ctx, lm.url, lm.other))
	other.reach(t, 8000, 5*time.Second)

	start, at := lm.m.room.NextTurn(), time.Now()
	slow := follow(ctx, lm.resumeAs(t, ctx, linkedProxy(t, lm.url, 256_000/8, shallow), lm.token))
	// The whole backlog, then on past everything that was played meanwhile.
	slow.reach(t, start, 30*time.Second)
	took := time.Since(at)
	live := lm.m.room.NextTurn()
	if took < time.Second || live-start < 50 {
		t.Fatalf("not slow enough to prove anything: %s, %d live turns", took, live-start)
	}
	slow.reach(t, live+50, 20*time.Second)
	t.Logf("%d turns in %s, %d played meanwhile", start, took, live-start)

	_, gap, bad, err := other.state()
	if bad != "" || err != nil || gap > 500*time.Millisecond {
		t.Fatalf("other player: %s %v, longest gap %s", bad, err, gap)
	}
	if m := lm.srv.Metrics(); m.PlayersConnected != 2 {
		t.Fatalf("metrics = %+v", m)
	}
}

// A log with every budget spent arrives whole. The write timeout is far shorter
// than it takes to drain an operating system sized send buffer at this rate.
func TestSlowResumeOfAFullLog(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	// The budgets fill through Submit, and nothing here rate limits it.
	lm := newLongMatch(t, Options{
		Room:         relay.Config{MaxTicks: 1 << 20},
		WriteTimeout: 250 * time.Millisecond,
		MinWriteRate: 64 << 20,
	}, 0, 0, protocol.Command{})
	big := protocol.Command{Kind: protocol.KindStop, Body: append([]byte{255}, bytes.Repeat([]byte{1}, 510)...)}
	batch := slices.Repeat([]protocol.Command{big}, 16)
	logged := 0
	for id := range relay.PlayerID(2) {
		for {
			lm.m.room.Touch(id)
			if _, err := lm.m.room.Submit(id, protocol.Submit{TargetTick: lm.m.room.NextTurn(), Commands: batch}); err != nil {
				break
			}
			logged += len(batch) * big.Size()
			lm.m.room.Tick()
		}
	}
	if logged < 2*(4<<20)-2*16*big.Size() || logged > 2*(4<<20) {
		t.Fatalf("logged %d bytes of two 4 MiB budgets", logged)
	}
	lm.advance(t, 2000, 0, protocol.Command{})
	turns := lm.m.room.NextTurn()

	at := time.Now()
	slow := follow(ctx, lm.resumeAs(t, ctx, linkedProxy(t, lm.url, 2<<20, deep), lm.token))
	slow.reach(t, turns, 30*time.Second)
	t.Logf("%d bytes in %s", logged, time.Since(at))
}

// A match that ends while a client is still far behind sends it every turn,
// then matchEnd, then the close, although the room is released at once.
func TestMatchEndAndCloseWaitForASlowClient(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	lm := newLongMatch(t, Options{
		Room:      relay.Config{TickInterval: 10 * time.Millisecond, MaxTicks: 1 << 20},
		EndLinger: -1,
	}, 4000, 4, moveCommand())
	slow := follow(ctx, lm.resumeAs(t, ctx, linkedProxy(t, lm.url, 48<<10, shallow), lm.token))
	slow.reach(t, 100, 5*time.Second)

	lm.m.dispatchMu.Lock()
	lm.m.dispatch(lm.m.room.End(protocol.EndRelayShutdown))
	lm.m.dispatchMu.Unlock()
	end := lm.m.room.NextTurn()
	if got, _, _, _ := slow.state(); got > end/2 {
		t.Fatalf("already at turn %d of %d when the match ended", got, end)
	}
	deadline := time.Now().Add(time.Second)
	for lm.srv.MatchCount() != 0 {
		if time.Now().After(deadline) {
			t.Fatal("room not released")
		}
		time.Sleep(5 * time.Millisecond)
	}

	select {
	case <-slow.done:
	case <-ctx.Done():
		t.Fatal("not closed")
	}
	turns, _, bad, err := slow.state()
	if bad != "" || turns != end || slow.end != protocol.EndRelayShutdown {
		t.Fatalf("turns %d of %d, matchEnd %q, %s", turns, end, slow.end, bad)
	}
	if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("close = %v", err)
	}
}

// A spectator gets no turn past its delay until the match ends, and then every
// remaining one before matchEnd.
func TestSpectatorIsHeldBackUntilTheMatchEnds(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	lm := newLongMatch(t, Options{SpectatorDelayTicks: 100, Room: relay.Config{MaxTicks: 1 << 20}}, 1000, 7, moveCommand())
	ws := dial(t, ctx, lm.url)
	defer ws.CloseNow()
	sendJSONMsg(t, ctx, ws, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-long", Role: "spectator"})
	spec := follow(ctx, ws)
	spec.reach(t, 900, 5*time.Second)
	tick := func(n int) {
		for range n {
			lm.m.dispatchMu.Lock()
			lm.m.dispatch(lm.m.room.Tick())
			lm.m.dispatchMu.Unlock()
		}
	}
	tick(30)
	spec.reach(t, 930, 5*time.Second)
	time.Sleep(100 * time.Millisecond)
	if got, _, _, _ := spec.state(); got != 930 {
		t.Fatalf("spectator at %d of %d turns", got, lm.m.room.NextTurn())
	}
	lm.m.dispatchMu.Lock()
	lm.m.dispatch(lm.m.room.End(protocol.EndRelayShutdown))
	lm.m.dispatchMu.Unlock()
	spec.reach(t, 1030, 5*time.Second)
	deadline := time.Now().Add(time.Second)
	for {
		spec.mu.Lock()
		end, bad := spec.end, spec.bad
		spec.mu.Unlock()
		if end != "" && bad == "" {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("matchEnd %q %s", end, bad)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// The writer keeps every queued frame at its place among the turns, however far
// behind it is, including a resync that goes back to an earlier turn.
func TestWriterKeepsFramesInPlace(t *testing.T) {
	s := New(Options{Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	turns := func(dst []protocol.Turn, from, to uint32) []protocol.Turn {
		for t := from; t < to && len(dst) < cap(dst); t++ {
			dst = append(dst, protocol.Turn{Tick: t})
		}
		return dst
	}
	text := func(s string) outFrame { return outFrame{websocket.MessageText, []byte(s)} }
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		c := s.newConn(ws, func() {}, 0)
		// Everything is queued before the writer starts: it is maximally behind.
		c.send(text("welcome"))
		c.enqueue(outItem{replay: true, upTo: 300, frames: []outFrame{text("resumeState")}})
		c.release(302)
		c.send(text("botHost"))
		c.release(303)
		c.enqueue(outItem{replay: true, from: 200, upTo: 303, frames: []outFrame{text("resync")}})
		c.release(305)
		c.finish(websocket.StatusNormalClosure, "match ended", text("matchEnd"))
		c.release(400)
		go c.writer(r.Context(), turns)
		_, _, _ = ws.Read(r.Context())
	}))
	defer hs.Close()

	ws := dial(t, ctx, "ws"+strings.TrimPrefix(hs.URL, "http"))
	defer ws.CloseNow()
	var want, got []string
	add := func(from, to int) {
		for i := from; i < to; i++ {
			b, _ := protocol.Turn{Tick: uint32(i)}.Encode()
			want = append(want, string(b))
		}
	}
	want = append(want, "welcome", "resumeState")
	add(0, 302)
	want = append(want, "botHost")
	add(302, 303)
	want = append(want, "resync")
	add(200, 305)
	want = append(want, "matchEnd")
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
				t.Fatal(err)
			}
			break
		}
		got = append(got, string(data))
	}
	if !slices.Equal(got, want) {
		i := 0
		for i < len(got) && i < len(want) && got[i] == want[i] {
			i++
		}
		t.Fatalf("%d messages, want %d; first difference at %d", len(got), len(want), i)
	}
}

// A client that stops reading is dropped within the write timeout, and leaves
// no goroutine behind.
func TestStuckConnectionIsDropped(t *testing.T) {
	before := runtime.NumGoroutine()
	t.Run("run", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		lm := newLongMatch(t, Options{WriteTimeout: 500 * time.Millisecond, Room: relay.Config{MaxTicks: 1 << 20}}, 100000, 2, moveCommand())
		ws := lm.resume(t, ctx, lm.url) // reads the welcome and nothing more
		defer ws.CloseNow()
		if lm.srv.Metrics().PlayersConnected != 1 {
			t.Fatal("not connected")
		}
		at := time.Now()
		for lm.srv.Metrics().PlayersConnected != 0 {
			if time.Since(at) > 8*time.Second {
				t.Fatal("still connected")
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Logf("dropped after %s", time.Since(at))
	})
	noLeaks(t, before)
}

// Many resumes of one long match at once all arrive whole, the live player is
// not held up, and nothing is left running.
func TestManySimultaneousResumes(t *testing.T) {
	before := runtime.NumGoroutine()
	t.Run("run", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		lm := newLongMatch(t, Options{
			Room:                relay.Config{TickInterval: 20 * time.Millisecond, MaxTicks: 1 << 20, SilenceTimeout: time.Minute},
			SpectatorDelayTicks: -1,
		}, 8000, 5, moveCommand())
		live := follow(ctx, lm.resumeAs(t, ctx, lm.url, lm.other))
		live.reach(t, 8000, 10*time.Second)
		var readings []*reading
		for range 30 {
			ws := dial(t, ctx, lm.url)
			t.Cleanup(func() { _ = ws.CloseNow() })
			sendJSONMsg(t, ctx, ws, protocol.Hello{Type: "hello", ProtocolVersion: protocol.ProtocolVersion, SimVersion: 1, ContentVersion: 7, MatchID: "m-long", Role: "spectator"})
			readings = append(readings, follow(ctx, ws))
		}
		readings = append(readings, follow(ctx, lm.resumeAs(t, ctx, lm.url, lm.token)))
		target := lm.m.room.NextTurn() + 50
		for _, rd := range readings {
			rd.reach(t, target, 30*time.Second)
		}
		_, gap, bad, err := live.state()
		// Generous: the race detector slows thirty readers in this process too.
		if bad != "" || err != nil || gap > time.Second {
			t.Fatalf("live player: %s %v, longest gap %s", bad, err, gap)
		}
		t.Logf("live player's longest gap %s", gap)
	})
	noLeaks(t, before)
}
