package wsserver

// The soak of ADR-0030 Verification: rooms and memory return to baseline after
// many matches.

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"weak"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/delivery"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
	"github.com/orteez/faultline/server/internal/replay"
)

// soakMatches is overridden by FAULTLINE_SOAK_MATCHES.
const soakMatches = 1000

const (
	soakParallel = 32
	soakHashes   = 10 // checkpoint interval
	soakClaim    = 15 // tick of an outcome: not a checkpoint
)

// Heap the whole soak may keep. The state that legitimately outlives a room is
// accounted for before measuring (see the tombstones below), so this covers the
// endings counters, the runtime's goroutine descriptors and noise: about 0.5 MiB
// at 1,000 matches.
const soakHeapSlack = 1 << 20

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type soak struct {
	ctx    context.Context
	srv    *Server
	url    string
	signer *auth.TicketSigner
	spool  *delivery.Spool

	mu    sync.Mutex
	rooms []weak.Pointer[relay.Room]
	conns []weak.Pointer[match]
}

// peer is one client socket. Its reader answers pings, reports checkpoints and,
// if claim is set, sends that result on the outcome tick.
type peer struct {
	ws    *websocket.Conn
	hash  func(tick uint32) uint32
	claim *protocol.MatchResult
	leave bool // drop the socket once told the match ended
	token string

	reached chan struct{} // closed on turn soakClaim-1
	done    chan struct{} // closed when the socket is
	end     string        // matchEnd or reject reason; read after done
	err     error         // the close; read after done
}

func (s *soak) dial(ctx context.Context, matchID string) (*websocket.Conn, error) {
	ws, _, err := websocket.Dial(ctx, s.url+matchID, nil)
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(1 << 22)
	return ws, nil
}

// connect says hello and waits for the welcome.
func (s *soak) connect(ctx context.Context, matchID string, msg protocol.Hello) (*peer, error) {
	ws, err := s.dial(ctx, matchID)
	if err != nil {
		return nil, err
	}
	b, err := json.Marshal(msg)
	if err == nil {
		err = ws.Write(ctx, websocket.MessageText, b)
	}
	var typ websocket.MessageType
	if err == nil {
		typ, b, err = ws.Read(ctx)
	}
	var w protocol.Welcome
	if err == nil && typ == websocket.MessageText {
		err = json.Unmarshal(b, &w)
	}
	if err != nil || w.Type != "welcome" {
		_ = ws.CloseNow()
		return nil, fmt.Errorf("no welcome: %s %v", b, err)
	}
	return &peer{ws: ws, token: w.ResumeToken, hash: same, reached: make(chan struct{}), done: make(chan struct{})}, nil
}

// read starts the reader. Set hash and claim before.
func (p *peer) read(ctx context.Context) {
	go func() {
		defer close(p.done)
		reached, claimed := false, false
		for {
			typ, data, err := p.ws.Read(ctx)
			if err != nil {
				p.err = err
				return
			}
			if typ == websocket.MessageText {
				var m struct{ Type, Reason string }
				if json.Unmarshal(data, &m) == nil && (m.Type == "matchEnd" || m.Type == "reject") {
					p.end = m.Reason
					if p.leave {
						_ = p.ws.CloseNow()
					}
				}
				continue
			}
			msg, err := protocol.Decode(data)
			if err != nil {
				continue
			}
			switch v := msg.(type) {
			case protocol.Ping:
				_ = p.ws.Write(ctx, websocket.MessageBinary, protocol.Pong(v).Encode())
			case protocol.Turn:
				tick := v.Tick + 1
				if tick%soakHashes == 0 && !claimed && p.hash != nil {
					_ = p.ws.Write(ctx, websocket.MessageBinary, protocol.Hash{Tick: tick, StateHash: p.hash(tick)}.Encode())
				}
				if tick < soakClaim || reached {
					continue
				}
				reached = true
				if p.claim != nil {
					claimed = true
					b, _ := json.Marshal(p.claim)
					_ = p.ws.Write(ctx, websocket.MessageText, b)
				}
				close(p.reached)
			}
		}
	}()
}

func wait(ctx context.Context, ch <-chan struct{}) error {
	select {
	case <-ch:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ended waits for the server's close and checks what the peer was told.
func (p *peer) ended(ctx context.Context, reason string) error {
	if err := wait(ctx, p.done); err != nil {
		return err
	}
	if p.end != reason {
		return fmt.Errorf("ended %q (%v), want %q", p.end, p.err, reason)
	}
	return nil
}

func (s *soak) ticket(matchID string, slot int) (protocol.Hello, error) {
	tok, _, err := s.signer.SignPlay("acct", slot, descriptor(matchID))
	msg := hello(matchID)
	msg.Token = tok
	return msg, err
}

// join seats one slot of a 1v1.
func (s *soak) join(ctx context.Context, matchID string, slot int) (*peer, error) {
	msg, err := s.ticket(matchID, slot)
	if err != nil {
		return nil, err
	}
	return s.connect(ctx, matchID, msg)
}

// seat joins both players, lets prepare change them and passes the tick-0 gate.
func (s *soak) seat(ctx context.Context, matchID string, prepare func(a, b *peer)) (a, b *peer, err error) {
	if a, err = s.join(ctx, matchID, 0); err != nil {
		return nil, nil, err
	}
	if b, err = s.join(ctx, matchID, 1); err != nil {
		_ = a.ws.CloseNow()
		return nil, nil, err
	}
	if prepare != nil {
		prepare(a, b)
	}
	for _, p := range []*peer{a, b} {
		if err = p.ws.Write(ctx, websocket.MessageBinary, protocol.Hash{StateHash: 1}.Encode()); err != nil {
			return a, b, err
		}
		p.read(ctx)
	}
	return a, b, nil
}

func claim(winner int8) *protocol.MatchResult {
	return &protocol.MatchResult{Type: "matchResult", Tick: soakClaim, WinnerTeam: winner, Reason: "control", Hash: 9}
}

func agree(a, b *peer) { a.claim, b.claim = claim(1), claim(1) }

// scenario is one way a match goes. config adjusts the rooms of its batch.
type scenario struct {
	name   string
	reason string // how its matches end
	config func(*relay.Config)
	run    func(s *soak, ctx context.Context, id, reason string) error
}

// finish waits for both players to be told and disconnected by the server.
func finish(ctx context.Context, reason string, peers ...*peer) error {
	for _, p := range peers {
		if err := p.ended(ctx, reason); err != nil {
			return err
		}
	}
	return nil
}

func closeAll(peers ...*peer) {
	for _, p := range peers {
		if p != nil {
			_ = p.ws.CloseNow()
		}
	}
}

// played runs a seated 1v1 that the server closes.
func played(prepare func(a, b *peer)) func(*soak, context.Context, string, string) error {
	return func(s *soak, ctx context.Context, id, reason string) error {
		a, b, err := s.seat(ctx, id, prepare)
		defer closeAll(a, b)
		if err != nil {
			return err
		}
		return finish(ctx, reason, a, b)
	}
}

var soakScenarios = []scenario{
	// The players stay for the whole linger.
	{name: "result", reason: protocol.EndResult, run: played(agree)},
	// The players leave as soon as they are told, which releases the room.
	{name: "result, both leave", reason: protocol.EndResult, run: played(func(a, b *peer) {
		agree(a, b)
		a.leave, b.leave = true, true
	})},
	{name: "spectator", reason: protocol.EndResult, run: func(s *soak, ctx context.Context, id, reason string) error {
		// Player b claims only once the spectator is in.
		a, b, err := s.seat(ctx, id, func(a, _ *peer) { a.claim = claim(1) })
		defer closeAll(a, b)
		if err != nil {
			return err
		}
		if err := wait(ctx, b.reached); err != nil {
			return err
		}
		msg := hello(id)
		msg.Role = "spectator"
		if msg.Token, _, err = s.signer.SignSpectate("viewer", descriptor(id)); err != nil {
			return err
		}
		spec, err := s.connect(ctx, id, msg)
		if err != nil {
			return err
		}
		defer closeAll(spec)
		spec.hash = nil
		spec.read(ctx)
		raw, err := json.Marshal(claim(1))
		if err != nil {
			return err
		}
		if err := b.ws.Write(ctx, websocket.MessageText, raw); err != nil {
			return err
		}
		return finish(ctx, reason, a, b, spec)
	}},
	{name: "resume", reason: protocol.EndResult, run: func(s *soak, ctx context.Context, id, reason string) error {
		a, b, err := s.seat(ctx, id, func(_, b *peer) { b.claim = claim(1) })
		defer closeAll(a, b)
		if err != nil {
			return err
		}
		// Only a running match: dropping sooner can lose the tick-0 report.
		if err := wait(ctx, a.reached); err != nil {
			return err
		}
		closeAll(a)
		msg := hello(id)
		msg.Resume, msg.ResumeToken = true, a.token
		again, err := s.connect(ctx, id, msg)
		if err != nil {
			return err
		}
		defer closeAll(again)
		again.claim = claim(1)
		again.read(ctx)
		return finish(ctx, reason, again, b)
	}},
	// One player vanishes, the AI takes over, and the other's claim decides.
	{name: "one vanishes", reason: protocol.EndResult,
		config: func(c *relay.Config) { c.SilenceTimeout = time.Second },
		run: func(s *soak, ctx context.Context, id, reason string) error {
			a, b, err := s.seat(ctx, id, func(_, b *peer) { b.claim = claim(1) })
			defer closeAll(a, b)
			if err != nil {
				return err
			}
			if err := wait(ctx, a.reached); err != nil {
				return err
			}
			closeAll(a)
			return finish(ctx, reason, b)
		}},
	{name: "both vanish", reason: protocol.EndAbandoned,
		config: func(c *relay.Config) { c.AbandonTimeout = 50 * time.Millisecond },
		run: func(s *soak, ctx context.Context, id, _ string) error {
			a, b, err := s.seat(ctx, id, nil)
			defer closeAll(a, b)
			if err != nil {
				return err
			}
			return wait(ctx, a.reached) // the deferred close drops both
		}},
	{name: "disagreement", reason: protocol.EndUnresolved,
		config: func(c *relay.Config) { c.ResultTimeout = 50 * time.Millisecond },
		run:    played(func(a, b *peer) { a.claim, b.claim = claim(0), claim(1) })},
	{name: "desync", reason: protocol.EndDesync,
		run: played(func(_, b *peer) { b.hash = func(t uint32) uint32 { return t } })},
	{name: "time limit", reason: protocol.EndTimeLimit,
		config: func(c *relay.Config) { c.MaxTicks = 25 },
		run:    played(nil)},
	{name: "setup mismatch", reason: relay.ReasonSetupMismatch, run: func(s *soak, ctx context.Context, id, reason string) error {
		a, err := s.join(ctx, id, 0)
		if err != nil {
			return err
		}
		defer closeAll(a)
		b, err := s.join(ctx, id, 1)
		if err != nil {
			return err
		}
		defer closeAll(b)
		for i, p := range []*peer{a, b} {
			if err := p.ws.Write(ctx, websocket.MessageBinary, protocol.Hash{StateHash: uint32(i)}.Encode()); err != nil {
				return err
			}
			p.read(ctx)
		}
		return finish(ctx, string(protocol.RejectSetupMismatch), a, b)
	}},
	// A forming room whose one player waits, and sockets that never get a room.
	{name: "never starts", reason: protocol.EndAbandoned,
		config: func(c *relay.Config) { c.FormingTimeout = 100 * time.Millisecond },
		run: func(s *soak, ctx context.Context, id, reason string) error {
			silent, err := s.dial(ctx, id)
			if err != nil {
				return err
			}
			_ = silent.CloseNow() // gone before its hello
			bad := hello(id)
			bad.Token = "not a ticket"
			if p, err := s.connect(ctx, id, bad); err == nil {
				closeAll(p)
				return fmt.Errorf("a bad ticket was welcomed")
			}
			a, err := s.join(ctx, id, 0)
			if err != nil {
				return err
			}
			defer closeAll(a)
			a.read(ctx)
			return finish(ctx, reason, a)
		}},
	{name: "forming, player leaves", reason: protocol.EndAbandoned,
		config: func(c *relay.Config) { c.AbandonTimeout = 50 * time.Millisecond },
		run: func(s *soak, ctx context.Context, id, _ string) error {
			a, err := s.join(ctx, id, 0)
			if err != nil {
				return err
			}
			closeAll(a)
			return nil
		}},
}

// batch runs n matches of one scenario and waits until their rooms are gone.
func (s *soak) batch(t *testing.T, sc scenario, base relay.Config, from, n int) {
	t.Helper()
	cfg := base
	if sc.config != nil {
		sc.config(&cfg)
	}
	s.srv.mu.Lock()
	s.srv.opts.Room = cfg // only acquire reads it, under this lock
	s.srv.mu.Unlock()

	var wg sync.WaitGroup
	var failed atomic.Bool
	slots := make(chan struct{}, soakParallel)
	for i := from; i < from+n; i++ {
		slots <- struct{}{}
		if failed.Load() {
			break
		}
		wg.Add(1)
		go func() {
			defer func() { <-slots; wg.Done() }()
			ctx, cancel := context.WithTimeout(s.ctx, 20*time.Second)
			defer cancel()
			if err := sc.run(s, ctx, fmt.Sprintf("soak-%d", i), sc.reason); err != nil && failed.CompareAndSwap(false, true) {
				t.Errorf("%s, match %d: %v", sc.name, i, err)
			}
		}()
	}
	wg.Wait()
	if failed.Load() {
		t.FailNow()
	}
	s.released(t, sc.name)
}

func (s *soak) released(t *testing.T, what string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for s.srv.MatchCount() != 0 || s.spool.Depth() != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("%s: %d rooms not released, %d records not delivered: %+v", what, s.srv.MatchCount(), s.spool.Depth(), s.srv.Metrics())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// drain ends running matches as a deploy does. It must be the last batch.
func (s *soak) drain(t *testing.T, base relay.Config, from, n int) {
	t.Helper()
	s.srv.mu.Lock()
	s.srv.opts.Room = base
	s.srv.mu.Unlock()
	ctx, cancel := context.WithTimeout(s.ctx, time.Minute)
	defer cancel()
	var peers []*peer
	defer func() { closeAll(peers...) }()
	for i := from; i < from+n; i++ {
		a, b, err := s.seat(ctx, fmt.Sprintf("soak-%d", i), nil)
		if err != nil {
			t.Fatal(err)
		}
		peers = append(peers, a, b)
	}
	for _, p := range peers {
		if err := wait(ctx, p.reached); err != nil {
			t.Fatal(err)
		}
	}
	now, stop := context.WithCancel(ctx)
	stop()
	s.srv.Drain(now)
	if err := finish(ctx, protocol.EndRelayShutdown, peers...); err != nil {
		t.Fatal(err)
	}
	s.released(t, "relay shutdown")
}

// usage is the goroutine count and live heap once both stopped falling.
func usage() (goroutines int, heap uint64) {
	for still := 0; still < 5; {
		time.Sleep(10 * time.Millisecond)
		if n := runtime.NumGoroutine(); n != goroutines {
			goroutines, still = n, 0
		} else {
			still++
		}
	}
	runtime.GC()
	runtime.GC() // empties sync.Pool victim caches
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return goroutines, m.HeapAlloc
}

func TestSoakReturnsToBaseline(t *testing.T) {
	if testing.Short() {
		t.Skip("soak")
	}
	total := soakMatches
	if v := os.Getenv("FAULTLINE_SOAK_MATCHES"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			t.Fatalf("FAULTLINE_SOAK_MATCHES=%q", v)
		}
		total = n
	}
	// One batch per scenario, then the drain of one full set of running matches.
	per := max((total-soakParallel)/len(soakScenarios), 1)
	draining := max(total-per*len(soakScenarios), 1)
	warmup := len(soakScenarios) * 4
	total = per*len(soakScenarios) + draining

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
	quiet := slog.New(slog.NewTextHandler(io.Discard, nil))
	// The api accepts every upload, without sockets of its own.
	spool, err := delivery.New(delivery.Config{APIURL: "http://api.invalid", Logger: quiet, Client: &http.Client{
		Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
		}),
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute+time.Duration(total)*100*time.Millisecond)
	defer cancel()
	s := &soak{ctx: ctx, signer: signer, spool: spool,
		rooms: make([]weak.Pointer[relay.Room], 0, total+warmup+1),
		conns: make([]weak.Pointer[match], 0, total+warmup+1)}
	base := relay.Config{TickInterval: 5 * time.Millisecond, HashInterval: soakHashes, SilenceTimeout: time.Minute}
	s.srv = New(Options{
		Room:                base,
		Tickets:             verifier,
		EndLinger:           50 * time.Millisecond,
		SpectatorDelayTicks: 5,
		Logger:              quiet,
		OnMatchEnd: func(r replay.Record) {
			if err := spool.Add(r); err != nil {
				t.Error(err)
			}
			s.srv.mu.Lock()
			m := s.srv.matches[r.MatchID]
			s.srv.mu.Unlock()
			s.mu.Lock()
			defer s.mu.Unlock()
			s.rooms = append(s.rooms, weak.Make(m.room))
			s.conns = append(s.conns, weak.Make(m))
		},
	})
	hs := httptest.NewServer(s.srv)
	defer func() { s.srv.Close(); hs.Close() }()
	s.url = "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws?match="
	spoolCtx, stopSpool := context.WithCancel(ctx)
	defer stopSpool()
	go spool.Run(spoolCtx)

	// Every path once first, so that lazy allocations are in the baseline.
	next := 0
	for _, sc := range soakScenarios {
		s.batch(t, sc, base, next, 4)
		next += 4
	}
	goroutines, heap := usage()
	warm := s.srv.Metrics()

	start := time.Now()
	for _, sc := range soakScenarios {
		s.batch(t, sc, base, next, per)
		next += per
	}
	// Ticket tombstones outlive their room on purpose (tombstoneTTL). Check there
	// is exactly one for each, then expire them: the next release drops them.
	s.srv.mu.Lock()
	if n := len(s.srv.tombstones); n != next {
		t.Errorf("%d tombstones after %d released rooms", n, next)
	}
	for id := range s.srv.tombstones {
		s.srv.tombstones[id] = time.Time{}
	}
	s.srv.mu.Unlock()
	s.drain(t, base, next, draining)
	s.srv.mu.Lock()
	if n := len(s.srv.tombstones); n != draining {
		t.Errorf("%d tombstones, want the %d of the last batch", n, draining)
	}
	// Go maps keep the buckets of deleted entries: rebuild it, or the heap
	// below would include them.
	rebuilt := make(map[string]time.Time, draining)
	maps.Copy(rebuilt, s.srv.tombstones)
	s.srv.tombstones = rebuilt
	s.srv.mu.Unlock()

	after, grown := usage()
	for deadline := time.Now().Add(10 * time.Second); after > goroutines; after, grown = usage() {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<20)
			t.Fatalf("goroutines %d, were %d\n%s", after, goroutines, buf[:runtime.Stack(buf, true)])
		}
	}
	t.Logf("%d matches in %s; goroutines %d -> %d; heap %d -> %d KiB", total, time.Since(start).Round(time.Millisecond),
		goroutines, after, heap>>10, grown>>10)
	if grown > heap+soakHeapSlack {
		t.Errorf("heap grew %d KiB over %d matches", (grown-heap)>>10, total)
	}

	m := s.srv.Metrics()
	want := map[string]int{protocol.EndRelayShutdown: draining}
	for _, sc := range soakScenarios {
		want[sc.reason] += per
	}
	for reason, n := range want {
		if got := int(m.Endings[reason] - warm.Endings[reason]); got != n {
			t.Errorf("%d matches ended %q, want %d", got, reason, n)
		}
	}
	if m.MatchesActive != 0 || m.PlayersConnected != 0 || m.SpectatorsConnected != 0 {
		t.Errorf("metrics = %+v", m)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.rooms) != total+warmup {
		t.Errorf("%d rooms ended, want %d", len(s.rooms), total+warmup)
	}
	held := 0
	for i := range s.rooms {
		if s.rooms[i].Value() != nil || s.conns[i].Value() != nil {
			held++
		}
	}
	if held != 0 {
		t.Errorf("%d of %d released rooms are still reachable", held, len(s.rooms))
	}
}
