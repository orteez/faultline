package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"math/rand"
	"net"
	"net/http/httptest"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
	"github.com/orteez/faultline/server/internal/wsserver"
)

const (
	defaultMatches      = 10
	defaultPlayers      = 2
	defaultDuration     = 10 * time.Second
	defaultCmdRateHz    = 2.0
	defaultMaxP99Ms     = 20.0
	defaultMaxGapMs     = 300.0
	defaultTickInterval = 50 * time.Millisecond
	defaultHashInterval = uint32(50)
	defaultSilence      = 10 * time.Second
	loadgenSimVersion   = 1
	loadgenContentVer   = uint32(1)
	// A browser waits far longer than this for a connection, and one client that
	// gives up stops its match from starting.
	dialTimeout = 30 * time.Second
)

// Config tunes a loadgen run against an external or embedded relay.
type Config struct {
	Addr        string        // relay WebSocket URL, e.g. ws://127.0.0.1:8080/ws
	InProcess   bool          // start an embedded httptest relay via wsserver.New
	Matches     int           // concurrent matches (default 10)
	Players     int           // players per match, 2..6 (default 2)
	Duration    time.Duration // measurement duration (default 10s)
	CmdRateHz   float64       // command submit rate per client (default 2.0)
	Delay       time.Duration // in-process one-way impairment fallback for tc netem
	Jitter      time.Duration // +/- jitter around Delay
	DropPct     float64       // uplink Submit drop percentage (0..100)
	MaxP99Ms    float64       // pass threshold for turn-latency p99 (default 20)
	MaxGapMs    float64       // pass threshold for max inter-turn gap (default 300)
	LongGapMs   float64       // count gaps above this as long gaps (0 disables the budget)
	MaxLongGaps int           // long gaps allowed across all clients when LongGapMs > 0
	MaxDelay    int           // pass threshold for the announced input delay in ticks (0 = off)
	InjectStall time.Duration // artificial broadcast stall injected via loopback proxy
}

// Report summarizes a completed loadgen run.
type Report struct {
	Matches          int      `json:"matches"`
	PlayersPerMatch  int      `json:"playersPerMatch"`
	DurationSec      float64  `json:"durationSec"`
	TurnsReceived    uint64   `json:"turnsReceived"`
	CommandsSent     uint64   `json:"commandsSent"`
	Desyncs          uint64   `json:"desyncs"`
	Errors           uint64   `json:"errors"`
	TurnLatencyP50Ms float64  `json:"turnLatencyP50Ms"`
	TurnLatencyP95Ms float64  `json:"turnLatencyP95Ms"`
	TurnLatencyP99Ms float64  `json:"turnLatencyP99Ms"`
	MaxTurnGapMs     float64  `json:"maxTurnGapMs"`
	LongGaps         uint64   `json:"longGaps"`
	MaxInputDelay    int      `json:"maxInputDelayTicks"`
	ClockSlipMs      float64  `json:"clockSlipMs"`
	Goroutines       int      `json:"goroutines"`
	HeapMB           float64  `json:"heapMb"`
	Passed           bool     `json:"passed"`
	Violations       []string `json:"violations"`
}

func (c Config) withDefaults() Config {
	if c.Matches == 0 {
		c.Matches = defaultMatches
	}
	if c.Players == 0 {
		c.Players = defaultPlayers
	}
	if c.Duration == 0 {
		c.Duration = defaultDuration
	}
	if c.CmdRateHz == 0 {
		c.CmdRateHz = defaultCmdRateHz
	}
	if c.MaxP99Ms == 0 {
		c.MaxP99Ms = defaultMaxP99Ms
	}
	if c.MaxGapMs == 0 {
		c.MaxGapMs = defaultMaxGapMs
	}
	return c
}

func (c Config) validate() error {
	if c.Matches < 1 {
		return fmt.Errorf("loadgen: matches must be >= 1 (got %d)", c.Matches)
	}
	if c.Players < 2 || c.Players > 6 {
		return fmt.Errorf("loadgen: players must be in 2..6 (got %d)", c.Players)
	}
	if c.Duration <= 0 {
		return fmt.Errorf("loadgen: duration must be > 0 (got %s)", c.Duration)
	}
	if c.CmdRateHz < 0 {
		return fmt.Errorf("loadgen: cmd rate must be >= 0 (got %g)", c.CmdRateHz)
	}
	if c.Delay < 0 {
		return fmt.Errorf("loadgen: delay must be >= 0 (got %s)", c.Delay)
	}
	if c.Jitter < 0 {
		return fmt.Errorf("loadgen: jitter must be >= 0 (got %s)", c.Jitter)
	}
	if c.DropPct < 0 || c.DropPct > 100 {
		return fmt.Errorf("loadgen: drop-pct must be in 0..100 (got %g)", c.DropPct)
	}
	if c.MaxP99Ms < 0 {
		return fmt.Errorf("loadgen: max-p99-ms must be >= 0 (got %g)", c.MaxP99Ms)
	}
	if c.MaxGapMs < 0 {
		return fmt.Errorf("loadgen: max-gap-ms must be >= 0 (got %g)", c.MaxGapMs)
	}
	if c.LongGapMs < 0 {
		return fmt.Errorf("loadgen: long-gap-ms must be >= 0 (got %g)", c.LongGapMs)
	}
	if c.MaxLongGaps < 0 {
		return fmt.Errorf("loadgen: max-long-gaps must be >= 0 (got %d)", c.MaxLongGaps)
	}
	if c.MaxDelay < 0 {
		return fmt.Errorf("loadgen: max-input-delay must be >= 0 (got %d)", c.MaxDelay)
	}
	if c.InjectStall < 0 {
		return fmt.Errorf("loadgen: inject-stall must be >= 0 (got %s)", c.InjectStall)
	}
	if !c.InProcess && c.Addr == "" {
		return errors.New("loadgen: addr is required when in-process mode is disabled")
	}
	return nil
}

// Run executes the configured load test and evaluates ADR-0025 thresholds.
//
// When InjectStall > 0, Run interposes a transparent loopback TCP proxy between
// the simulated clients and the relay and pauses server-to-client forwarding
// across [firstTurn+Duration/3, firstTurn+Duration/3+InjectStall). This injects
// a real broadcast stall without modifying internal/wsserver or internal/relay,
// proving the turn-latency and clock-slip alarms trip.
func Run(ctx context.Context, cfg Config) (Report, error) {
	cfg = cfg.withDefaults()
	if err := cfg.validate(); err != nil {
		return Report{}, err
	}

	var srv *wsserver.Server
	var hs *httptest.Server
	targetAddr := cfg.Addr
	if cfg.InProcess {
		srv = wsserver.New(wsserver.Options{
			Room: relay.Config{
				Players:        cfg.Players,
				TickInterval:   defaultTickInterval,
				HashInterval:   defaultHashInterval,
				SilenceTimeout: defaultSilence,
			},
			OriginPatterns: []string{"*"},
			Logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		})
		hs = httptest.NewServer(srv)
		targetAddr = "ws" + strings.TrimPrefix(hs.URL, "http") + "/ws"
	}
	defer func() {
		if srv != nil {
			srv.Close()
		}
		if hs != nil {
			hs.Close()
		}
	}()

	parsedURL, err := normalizeRelayURL(targetAddr)
	if err != nil {
		return Report{}, err
	}

	var proxy *stallProxy
	if cfg.InjectStall > 0 {
		proxy, err = newStallProxy(parsedURL.Host, cfg.InjectStall, cfg.Duration/3)
		if err != nil {
			return Report{}, err
		}
		parsedURL.Host = proxy.addr()
		defer proxy.close()
	}

	runCtx, cancelRun := context.WithTimeout(ctx, cfg.Duration)
	defer cancelRun()
	clientCtx, cancelClients := context.WithCancel(ctx)
	defer cancelClients()

	totalClients := cfg.Matches * cfg.Players
	results := make([]clientStats, totalClients)
	var wg sync.WaitGroup
	wg.Add(totalClients)

	startedAt := time.Now()
	for m := 0; m < cfg.Matches; m++ {
		matchID := fmt.Sprintf("loadgen-%d", m)
		matchURL := matchURLFor(parsedURL, matchID)
		for p := 0; p < cfg.Players; p++ {
			idx := m*cfg.Players + p
			seed := int64(m)*1_000_003 + int64(p)*9_176 + 1
			go func(idx int, urlStr, matchID string, seed int64) {
				defer wg.Done()
				results[idx] = runClient(clientCtx, urlStr, matchID, cfg, seed, proxy)
			}(idx, matchURL, matchID, seed)
		}
	}

	allDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(allDone)
	}()

	// Wait until the measurement window elapses (or all clients exit early),
	// then snapshot active goroutines and heap before tearing down sockets.
	select {
	case <-runCtx.Done():
	case <-allDone:
	}

	goroutines := runtime.NumGoroutine()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	heapMB := float64(ms.HeapAlloc) / (1024 * 1024)
	durationSec := time.Since(startedAt).Seconds()

	cancelClients()
	<-allDone

	if proxy != nil {
		proxy.close()
	}

	report := buildReport(cfg, durationSec, results, goroutines, heapMB)
	return report, nil
}

func normalizeRelayURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("loadgen: invalid addr %q: %w", raw, err)
	}
	if u.Scheme != "ws" && u.Scheme != "wss" {
		return nil, fmt.Errorf("loadgen: addr scheme must be ws or wss (got %q)", u.Scheme)
	}
	if u.Host == "" {
		return nil, fmt.Errorf("loadgen: addr %q is missing host", raw)
	}
	if u.Path == "" {
		u.Path = "/ws"
	}
	return u, nil
}

func matchURLFor(base *url.URL, matchID string) string {
	u := *base
	q := u.Query()
	q.Set("match", matchID)
	u.RawQuery = q.Encode()
	return u.String()
}

type clientStats struct {
	turnsReceived uint64
	commandsSent  uint64
	desyncs       uint64
	errors        uint64
	maxGapMs      float64
	longGaps      uint64
	maxDelay      int
	maxSlipMs     float64
	latenciesMs   []float64
}

type queuedFrame struct {
	typ       websocket.MessageType
	data      []byte
	sendAt    time.Time
	isCommand bool
}

func runClient(ctx context.Context, wsURL, matchID string, cfg Config, seed int64, proxy *stallProxy) (stats clientStats) {
	rng := rand.New(rand.NewSource(seed))

	dialCtx, dialCancel := context.WithTimeout(ctx, dialTimeout)
	ws, _, err := websocket.Dial(dialCtx, wsURL, nil)
	dialCancel()
	if err != nil {
		if ctx.Err() == nil {
			stats.errors++
		}
		return stats
	}
	defer func() {
		_ = ws.Close(websocket.StatusNormalClosure, "done")
		_ = ws.CloseNow()
	}()

	hello := protocol.Hello{
		Type:            "hello",
		ProtocolVersion: protocol.ProtocolVersion,
		SimVersion:      loadgenSimVersion,
		ContentVersion:  loadgenContentVer,
		MatchID:         matchID,
		ClientBuild:     "loadgen",
	}
	helloBytes, err := json.Marshal(hello)
	if err != nil {
		stats.errors++
		return stats
	}
	if err := ws.Write(ctx, websocket.MessageText, helloBytes); err != nil {
		if ctx.Err() == nil {
			stats.errors++
		}
		return stats
	}

	welcome, err := readWelcome(ctx, ws)
	if err != nil {
		if ctx.Err() == nil {
			stats.errors++
		}
		return stats
	}

	tickInterval := defaultTickInterval
	if welcome.TickHz > 0 {
		tickInterval = time.Second / time.Duration(welcome.TickHz)
	}
	hashInterval := defaultHashInterval
	if welcome.HashIntervalTicks > 0 {
		hashInterval = uint32(welcome.HashIntervalTicks)
	}

	sendCh := make(chan queuedFrame, 256)
	writerCtx, cancelWriter := context.WithCancel(ctx)
	var writerDone sync.WaitGroup
	var commandsSent uint64
	var writeErrors uint64
	writerDone.Add(1)
	go func() {
		defer writerDone.Done()
		for {
			select {
			case <-writerCtx.Done():
				return
			case f := <-sendCh:
				if wait := time.Until(f.sendAt); wait > 0 {
					timer := time.NewTimer(wait)
					select {
					case <-writerCtx.Done():
						timer.Stop()
						return
					case <-timer.C:
					}
				}
				wctx, wcancel := context.WithTimeout(writerCtx, 5*time.Second)
				err := ws.Write(wctx, f.typ, f.data)
				wcancel()
				if err != nil {
					if writerCtx.Err() == nil {
						writeErrors++
					}
					return
				}
				if f.isCommand {
					commandsSent++
				}
			}
		}
	}()
	defer func() {
		cancelWriter()
		writerDone.Wait()
		stats.commandsSent += commandsSent
		stats.errors += writeErrors
	}()

	var sendMu sync.Mutex
	var sendErrors atomic.Uint64
	var prevSendAt time.Time
	enqueue := func(f queuedFrame) {
		sendMu.Lock()
		delay := impairDelay(rng, cfg.Delay, cfg.Jitter)
		sendAt := time.Now().Add(delay)
		if sendAt.Before(prevSendAt) {
			sendAt = prevSendAt
		}
		prevSendAt = sendAt
		sendMu.Unlock()
		f.sendAt = sendAt
		select {
		case sendCh <- f:
		default:
			if ctx.Err() == nil {
				sendErrors.Add(1)
			}
		}
	}

	var started atomic.Bool
	var lastTick atomic.Uint32
	var inputDelay atomic.Int32
	inputDelay.Store(int32(max(welcome.InputDelayTicks, 1)))
	stats.maxDelay = welcome.InputDelayTicks

	// Command producer starts once the relay sends "start".
	var cmdWG sync.WaitGroup
	var cmdSeq uint32
	if cfg.CmdRateHz > 0 {
		cmdInterval := time.Duration(float64(time.Second) / cfg.CmdRateHz)
		if cmdInterval < time.Millisecond {
			cmdInterval = time.Millisecond
		}
		cmdRng := rand.New(rand.NewSource(seed ^ 0x5bd1e995))
		cmdWG.Add(1)
		go func() {
			defer cmdWG.Done()
			ticker := time.NewTicker(cmdInterval)
			defer ticker.Stop()
			for {
				select {
				case <-writerCtx.Done():
					return
				case <-ticker.C:
					if !started.Load() {
						continue
					}
					if cfg.DropPct > 0 && cmdRng.Float64()*100 < cfg.DropPct {
						continue
					}
					cmdSeq++
					cmd, err := makeCommand(welcome.PlayerID, cmdSeq)
					if err != nil {
						continue
					}
					target := lastTick.Load() + uint32(max(inputDelay.Load(), 1))
					frame, err := protocol.Submit{TargetTick: target, Commands: []protocol.Command{cmd}}.Encode()
					if err != nil {
						continue
					}
					enqueue(queuedFrame{typ: websocket.MessageBinary, data: frame, isCommand: true})
				}
			}
		}()
	}
	defer func() {
		cancelWriter()
		cmdWG.Wait()
		stats.errors += sendErrors.Load()
	}()

	downlinkRng := rand.New(rand.NewSource(seed ^ 0x27d4eb2d))

	// The turn clock starts once every client reported the same tick-0 hash.
	setup := protocol.Hash{Tick: 0, StateHash: checkpointHash(welcome.Descriptor.Seed, 0)}
	enqueue(queuedFrame{typ: websocket.MessageBinary, data: setup.Encode()})

	var matchStart time.Time
	var haveStart bool
	var haveTurn bool
	var prevDelivered time.Time

	for {
		typ, data, err := ws.Read(ctx)
		if err != nil {
			if ctx.Err() == nil && websocket.CloseStatus(err) != websocket.StatusNormalClosure {
				stats.errors++
			}
			return stats
		}
		recvAt := time.Now()
		if typ == websocket.MessageText {
			var env struct {
				Type  string `json:"type"`
				Ticks int    `json:"ticks"`
			}
			if err := json.Unmarshal(data, &env); err != nil {
				stats.errors++
				continue
			}
			switch env.Type {
			case "start":
				matchStart = recvAt
				haveStart = true
				started.Store(true)
			case "inputDelay":
				if env.Ticks > 0 {
					inputDelay.Store(int32(env.Ticks))
					stats.maxDelay = max(stats.maxDelay, env.Ticks)
				}
			case "desync":
				stats.desyncs++
			}
			continue
		}
		if typ != websocket.MessageBinary {
			continue
		}
		msg, err := protocol.Decode(data)
		if err != nil {
			stats.errors++
			continue
		}
		switch v := msg.(type) {
		case protocol.Ping:
			enqueue(queuedFrame{typ: websocket.MessageBinary, data: protocol.Pong(v).Encode()})
		case protocol.Turn:
			if proxy != nil {
				proxy.arm()
			}
			if !haveStart {
				matchStart = recvAt.Add(-time.Duration(v.Tick+1) * tickInterval)
				haveStart = true
				started.Store(true)
			}
			// Model FIFO downlink delay/jitter (like tc netem over TCP) without
			// blocking ws.Read, which would falsely overflow queues when Delay > 50 ms.
			deliveredAt := recvAt.Add(impairDelay(downlinkRng, cfg.Delay, cfg.Jitter))
			if haveTurn && deliveredAt.Before(prevDelivered) {
				deliveredAt = prevDelivered
			}
			if haveTurn {
				gapMs := deliveredAt.Sub(prevDelivered).Seconds() * 1000
				if gapMs > stats.maxGapMs {
					stats.maxGapMs = gapMs
				}
				if cfg.LongGapMs > 0 && gapMs > cfg.LongGapMs {
					stats.longGaps++
				}
			}
			prevDelivered = deliveredAt
			haveTurn = true
			lastTick.Store(v.Tick)
			stats.turnsReceived++

			expectedAt := matchStart.Add(time.Duration(v.Tick+1) * tickInterval)
			slipMs := deliveredAt.Sub(expectedAt).Seconds() * 1000
			if slipMs < 0 {
				slipMs = 0
			}
			if slipMs > stats.maxSlipMs {
				stats.maxSlipMs = slipMs
			}
			stats.latenciesMs = append(stats.latenciesMs, slipMs)

			if v.Tick > 0 && v.Tick%hashInterval == 0 {
				h := protocol.Hash{Tick: v.Tick, StateHash: checkpointHash(welcome.Descriptor.Seed, v.Tick)}
				enqueue(queuedFrame{typ: websocket.MessageBinary, data: h.Encode()})
			}
		}
	}
}

func readWelcome(ctx context.Context, ws *websocket.Conn) (protocol.Welcome, error) {
	for {
		typ, data, err := ws.Read(ctx)
		if err != nil {
			return protocol.Welcome{}, err
		}
		if typ != websocket.MessageText {
			continue
		}
		var env struct {
			Type   string `json:"type"`
			Reason string `json:"reason"`
		}
		if err := json.Unmarshal(data, &env); err != nil {
			return protocol.Welcome{}, err
		}
		switch env.Type {
		case "welcome":
			var w protocol.Welcome
			if err := json.Unmarshal(data, &w); err != nil {
				return protocol.Welcome{}, err
			}
			return w, nil
		case "reject":
			return protocol.Welcome{}, fmt.Errorf("loadgen: handshake rejected: %s", env.Reason)
		}
	}
}

func makeCommand(playerID uint8, seq uint32) (protocol.Command, error) {
	if seq%2 == 0 {
		// 3-unit Move: 4-byte command header + 16-byte body = 20 B (ADR-0025).
		return protocol.NewCommand(playerID, protocol.Move{
			Flags: 0,
			Units: []uint16{uint16(1 + seq%8), uint16(2 + seq%8), uint16(3 + seq%8)},
			X:     int32((seq % 128) << 16),
			Y:     int32(((seq * 7) % 128) << 16),
		})
	}
	return protocol.NewCommand(playerID, protocol.Terraform{
		Unit:   uint16(1 + seq%8),
		Cx:     uint16(seq % 64),
		Cy:     uint16((seq * 3) % 64),
		Radius: 1,
		Delta:  1,
	})
}

func checkpointHash(seed, tick uint32) uint32 {
	x := seed ^ (tick * 0x9e3779b9)
	x ^= x >> 16
	x *= 0x7feb352d
	x ^= x >> 15
	x *= 0x846ca68b
	x ^= x >> 16
	return x
}

func impairDelay(rng *rand.Rand, delay, jitter time.Duration) time.Duration {
	if delay <= 0 && jitter <= 0 {
		return 0
	}
	d := delay
	if jitter > 0 {
		d += time.Duration((rng.Float64()*2 - 1) * float64(jitter))
	}
	if d < 0 {
		return 0
	}
	return d
}

func buildReport(cfg Config, durationSec float64, results []clientStats, goroutines int, heapMB float64) Report {
	report := Report{
		Matches:         cfg.Matches,
		PlayersPerMatch: cfg.Players,
		DurationSec:     durationSec,
		Goroutines:      goroutines,
		HeapMB:          heapMB,
		Violations:      []string{},
	}

	var totalSamples int
	for _, r := range results {
		report.TurnsReceived += r.turnsReceived
		report.CommandsSent += r.commandsSent
		report.Desyncs += r.desyncs
		report.Errors += r.errors
		report.LongGaps += r.longGaps
		report.MaxInputDelay = max(report.MaxInputDelay, r.maxDelay)
		if r.maxGapMs > report.MaxTurnGapMs {
			report.MaxTurnGapMs = r.maxGapMs
		}
		if r.maxSlipMs > report.ClockSlipMs {
			report.ClockSlipMs = r.maxSlipMs
		}
		totalSamples += len(r.latenciesMs)
	}

	samples := make([]float64, 0, totalSamples)
	for _, r := range results {
		samples = append(samples, r.latenciesMs...)
	}
	slices.Sort(samples)
	report.TurnLatencyP50Ms = percentile(samples, 50)
	report.TurnLatencyP95Ms = percentile(samples, 95)
	report.TurnLatencyP99Ms = percentile(samples, 99)

	if report.TurnsReceived == 0 {
		report.Violations = append(report.Violations, "no turns received")
	}
	if report.Desyncs > 0 {
		report.Violations = append(report.Violations, fmt.Sprintf("desyncs detected: %d", report.Desyncs))
	}
	if report.Errors > 0 {
		report.Violations = append(report.Violations, fmt.Sprintf("client errors: %d", report.Errors))
	}
	if report.TurnLatencyP99Ms > cfg.MaxP99Ms {
		report.Violations = append(report.Violations,
			fmt.Sprintf("turn latency p99 %.2fms exceeds max %.2fms", report.TurnLatencyP99Ms, cfg.MaxP99Ms))
	}
	if report.MaxTurnGapMs > cfg.MaxGapMs {
		report.Violations = append(report.Violations,
			fmt.Sprintf("max turn gap %.2fms exceeds max %.2fms", report.MaxTurnGapMs, cfg.MaxGapMs))
	}
	if cfg.LongGapMs > 0 && report.LongGaps > uint64(cfg.MaxLongGaps) {
		report.Violations = append(report.Violations,
			fmt.Sprintf("%d turn gaps over %.0fms exceed the budget of %d", report.LongGaps, cfg.LongGapMs, cfg.MaxLongGaps))
	}
	if cfg.MaxDelay > 0 && report.MaxInputDelay > cfg.MaxDelay {
		report.Violations = append(report.Violations,
			fmt.Sprintf("input delay %d ticks exceeds max %d", report.MaxInputDelay, cfg.MaxDelay))
	}
	report.Passed = len(report.Violations) == 0
	return report
}

func percentile(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	idx := int(math.Ceil(p/100*float64(len(sorted)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return sorted[idx]
}

// stallProxy forwards TCP bytes transparently between clients and the relay
// and pauses server-to-client forwarding across a single stall window once the
// first turn is observed.
type stallProxy struct {
	upstream string
	ln       net.Listener
	delay    time.Duration
	dur      time.Duration
	ctx      context.Context
	cancel   context.CancelFunc

	armed   atomic.Bool
	startNs atomic.Int64
	endNs   atomic.Int64

	mu    sync.Mutex
	conns map[net.Conn]struct{}
	once  sync.Once
	wg    sync.WaitGroup
}

func newStallProxy(upstream string, stallDur, stallDelay time.Duration) (*stallProxy, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("loadgen: stall proxy listen: %w", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &stallProxy{
		upstream: upstream,
		ln:       ln,
		delay:    stallDelay,
		dur:      stallDur,
		ctx:      ctx,
		cancel:   cancel,
		conns:    map[net.Conn]struct{}{},
	}
	p.wg.Add(1)
	go p.acceptLoop()
	return p, nil
}

func (p *stallProxy) addr() string { return p.ln.Addr().String() }

func (p *stallProxy) arm() {
	if p.armed.CompareAndSwap(false, true) {
		start := time.Now().Add(p.delay)
		p.startNs.Store(start.UnixNano())
		p.endNs.Store(start.Add(p.dur).UnixNano())
	}
}

func (p *stallProxy) waitIfStalled() {
	if !p.armed.Load() {
		return
	}
	now := time.Now().UnixNano()
	start := p.startNs.Load()
	end := p.endNs.Load()
	if now < start || now >= end {
		return
	}
	timer := time.NewTimer(time.Duration(end - now))
	defer timer.Stop()
	select {
	case <-p.ctx.Done():
	case <-timer.C:
	}
}

func (p *stallProxy) track(c net.Conn) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ctx.Err() != nil {
		_ = c.Close()
		return false
	}
	p.conns[c] = struct{}{}
	return true
}

func (p *stallProxy) untrack(c net.Conn) {
	p.mu.Lock()
	delete(p.conns, c)
	p.mu.Unlock()
	_ = c.Close()
}

func (p *stallProxy) acceptLoop() {
	defer p.wg.Done()
	for {
		client, err := p.ln.Accept()
		if err != nil {
			return
		}
		if !p.track(client) {
			return
		}
		p.wg.Add(1)
		go p.handleConn(client)
	}
}

func (p *stallProxy) handleConn(client net.Conn) {
	defer p.wg.Done()
	defer p.untrack(client)

	dialer := net.Dialer{Timeout: 5 * time.Second}
	upstream, err := dialer.DialContext(p.ctx, "tcp", p.upstream)
	if err != nil {
		return
	}
	if !p.track(upstream) {
		return
	}
	defer p.untrack(upstream)

	var copyWG sync.WaitGroup
	copyWG.Add(1)
	go func() {
		defer copyWG.Done()
		_, _ = io.Copy(upstream, client)
		_ = upstream.Close()
	}()

	buf := make([]byte, 32*1024)
	for {
		n, err := upstream.Read(buf)
		if n > 0 {
			p.waitIfStalled()
			if _, werr := client.Write(buf[:n]); werr != nil {
				break
			}
		}
		if err != nil {
			break
		}
	}
	_ = client.Close()
	_ = upstream.Close()
	copyWG.Wait()
}

func (p *stallProxy) close() {
	p.once.Do(func() {
		p.cancel()
		_ = p.ln.Close()
		p.mu.Lock()
		for c := range p.conns {
			_ = c.Close()
		}
		p.mu.Unlock()
	})
	p.wg.Wait()
}
