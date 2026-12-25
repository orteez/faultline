// Command relay is the Faultline lockstep WebSocket relay.
//
//	GET /ws?match=ID   WebSocket (see packages/protocol/WIRE.md)
//	GET /healthz       liveness
//	GET /readyz        readiness (503 while draining)
//	GET /metrics       Prometheus metrics
//
// Configuration (env):
//
//	RELAY_ADDR               listen address (default :8080)
//	RELAY_TICKET_PUBLIC_KEYS comma-separated base64 Ed25519 public keys that
//	                         verify match tickets (required)
//	FAULTLINE_DEV_INSECURE   1 allows running without keys: anyone may join and
//	                         the first joiner's descriptor is used
//	RELAY_API_URL            HTTP API base URL for result and replay upload
//	FAULTLINE_SERVICE_TOKEN  bearer token for those uploads (required with RELAY_API_URL)
//	RELAY_SPOOL_DIR          where finished matches wait for the api (required with RELAY_API_URL)
//	RELAY_DRAIN_TIMEOUT      how long SIGTERM lets matches finish (default 25m)
//	RELAY_PLAYERS            players per unverified match without a descriptor (default 2)
//	RELAY_ORIGINS            comma-separated allowed Origin host patterns (default "*")
//	RELAY_SILENCE_TIMEOUT    AI takeover after this much silence (default 10s)
//	RELAY_HASH_INTERVAL      checkpoint interval in ticks (default 50)
//	LOG_LEVEL                debug|info|warn|error (default info)
//	LOG_FORMAT               json|text (default json)
//
// FAULTLINE_DEV_INSECURE=1 also lifts the requirements on the upload settings.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/delivery"
	"github.com/orteez/faultline/server/internal/env"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
	"github.com/orteez/faultline/server/internal/replay"
	"github.com/orteez/faultline/server/internal/wsserver"
)

// version is set at build time via -ldflags "-X main.version=...".
var version = "dev"

const (
	defaultDrainTimeout = 25 * time.Minute
	spoolFlushTimeout   = 30 * time.Second
	// A lossy path needs seconds of TCP retransmissions to deliver the upgrade
	// request, and a client does not retry a first connection.
	readHeaderTimeout = 15 * time.Second
)

func main() {
	if err := run(); err != nil {
		slog.Error("relay exited", "err", err)
		os.Exit(1)
	}
}

type relayServer struct {
	ws           *wsserver.Server
	spool        *delivery.Spool
	drainTimeout time.Duration
}

// configure builds the relay from the environment, failing closed (ADR-0028 §6).
func configure(log *slog.Logger) (*relayServer, error) {
	cfg := relay.DefaultConfig()
	var err error
	if cfg.Players, err = env.Int("RELAY_PLAYERS", cfg.Players); err != nil {
		return nil, err
	}
	if cfg.SilenceTimeout, err = env.Duration("RELAY_SILENCE_TIMEOUT", cfg.SilenceTimeout); err != nil {
		return nil, err
	}
	hi, err := env.Int("RELAY_HASH_INTERVAL", int(cfg.HashInterval))
	if err != nil {
		return nil, err
	}
	if hi <= 0 {
		return nil, errors.New("RELAY_HASH_INTERVAL must be > 0")
	}
	cfg.HashInterval = uint32(hi)

	rs := &relayServer{}
	if rs.drainTimeout, err = env.Duration("RELAY_DRAIN_TIMEOUT", defaultDrainTimeout); err != nil {
		return nil, err
	}
	insecure := os.Getenv("FAULTLINE_DEV_INSECURE") == "1"
	opts := wsserver.Options{Room: cfg, OriginPatterns: strings.Split(env.String("RELAY_ORIGINS", "*"), ","), Logger: log}

	if keys := os.Getenv("RELAY_TICKET_PUBLIC_KEYS"); keys != "" {
		parsed, err := auth.ParsePublicKeys(keys)
		if err != nil {
			return nil, fmt.Errorf("RELAY_TICKET_PUBLIC_KEYS: %w", err)
		}
		if opts.Tickets, err = auth.NewTicketVerifier(parsed); err != nil {
			return nil, fmt.Errorf("RELAY_TICKET_PUBLIC_KEYS: %w", err)
		}
	} else if !insecure {
		return nil, errors.New("RELAY_TICKET_PUBLIC_KEYS is required; set FAULTLINE_DEV_INSECURE=1 for local development")
	} else {
		log.Warn("FAULTLINE_DEV_INSECURE=1: ticket verification is off, anyone can join any match")
	}

	sc := delivery.Config{
		Dir:          os.Getenv("RELAY_SPOOL_DIR"),
		APIURL:       os.Getenv("RELAY_API_URL"),
		ServiceToken: os.Getenv("FAULTLINE_SERVICE_TOKEN"),
		Logger:       log,
	}
	if sc.APIURL != "" && !insecure && (sc.ServiceToken == "" || sc.Dir == "") {
		return nil, errors.New("RELAY_API_URL needs FAULTLINE_SERVICE_TOKEN and RELAY_SPOOL_DIR")
	}
	if sc.APIURL == "" {
		log.Warn("RELAY_API_URL is unset: results and replays are not uploaded")
	}
	if rs.spool, err = delivery.New(sc); err != nil {
		return nil, err
	}
	opts.OnMatchEnd = func(r replay.Record) {
		if err := rs.spool.Add(r); err != nil {
			log.Error("spool match", "match", r.MatchID, "err", err)
		}
	}
	rs.ws = wsserver.New(opts)
	return rs, nil
}

func (rs *relayServer) handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /ws", rs.ws)
	// A client retries on a path it has not used, which Firefox does not hold back (ADR-0039). `n` is not read.
	mux.Handle("GET /ws/{n}", rs.ws)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"ok":true,"protocolVersion":%d,"matches":%d}`, protocol.ProtocolVersion, rs.ws.MatchCount())
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		ready := !rs.ws.Draining()
		if !ready {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		_, _ = fmt.Fprintf(w, `{"ok":%t,"ready":%t,"protocolVersion":%d,"matches":%d}`,
			ready, ready, protocol.ProtocolVersion, rs.ws.MatchCount())
	})
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		rs.writeMetrics(w)
	})
	return mux
}

func (rs *relayServer) writeMetrics(w io.Writer) {
	m := rs.ws.Metrics()
	metric := func(name, kind, help string, value any) {
		_, _ = fmt.Fprintf(w, "# HELP faultline_relay_%[1]s %[3]s\n# TYPE faultline_relay_%[1]s %[2]s\n", name, kind, help)
		if value != nil {
			_, _ = fmt.Fprintf(w, "faultline_relay_%s %v\n", name, value)
		}
	}
	metric("matches_active", "gauge", "Number of active match rooms.", m.MatchesActive)
	metric("players_connected", "gauge", "Number of connected player sockets.", m.PlayersConnected)
	metric("spectators_connected", "gauge", "Number of connected spectator sockets.", m.SpectatorsConnected)
	metric("turns_broadcast_total", "counter", "Total TURN frames broadcast.", m.TurnsBroadcast)
	metric("desyncs_total", "counter", "Total desync events detected.", m.DesyncsTotal)
	metric("hashes_rejected_total", "counter", "HASH reports for a tick that cannot be a checkpoint.", m.RejectedHashes)
	metric("checkpoints_short_total", "counter", "Checkpoints judged with fewer reports than connected humans.", m.ShortCheckpoints)
	metric("kept_unvoted_total", "counter", "Claims from a kept sim believed with nobody to judge them.", m.KeptUnvoted)
	metric("rooms", "gauge", "Rooms by lifecycle state.", nil)
	for _, s := range []struct {
		state string
		n     int
	}{{"forming", m.RoomsForming}, {"running", m.RoomsRunning}, {"ended", m.RoomsEnded}} {
		_, _ = fmt.Fprintf(w, "faultline_relay_rooms{state=%q} %d\n", s.state, s.n)
	}
	metric("match_endings_total", "counter", "Ended rooms by reason.", nil)
	for _, reason := range slices.Sorted(maps.Keys(m.Endings)) {
		_, _ = fmt.Fprintf(w, "faultline_relay_match_endings_total{reason=%q} %d\n", reason, m.Endings[reason])
	}
	metric("spool_depth", "gauge", "Finished matches waiting for the api.", rs.spool.Depth())
	metric("spool_oldest_age_seconds", "gauge", "Age of the oldest waiting match.", rs.spool.OldestAge().Seconds())
	metric("upload_failures_total", "counter", "Failed result or replay uploads.", rs.spool.Failures())
}

// drain lets running matches finish, then waits for the spool (ADR-0030 §6).
// A signal on again skips the waiting; the spool is still written.
func (rs *relayServer) drain(log *slog.Logger, again <-chan os.Signal) {
	hurry, skip := context.WithCancel(context.Background())
	defer skip()
	go func() {
		select {
		case <-again:
			log.Warn("second signal: ending matches now")
			skip()
		case <-hurry.Done():
		}
	}()
	log.Info("draining", "timeout", rs.drainTimeout)
	ctx, cancel := context.WithTimeout(hurry, rs.drainTimeout)
	defer cancel()
	rs.ws.Drain(ctx)

	flush, done := context.WithTimeout(hurry, spoolFlushTimeout)
	defer done()
	for rs.spool.Depth() > 0 {
		select {
		case <-flush.Done():
			log.Warn("exiting with undelivered matches; they stay in the spool", "depth", rs.spool.Depth())
			return
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func newHTTPServer(addr string, h http.Handler) *http.Server {
	return &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: readHeaderTimeout}
}

func run() error {
	log := env.Logger()
	slog.SetDefault(log)

	rs, err := configure(log)
	if err != nil {
		return err
	}
	uploadCtx, stopUploads := context.WithCancel(context.Background())
	defer stopUploads()
	go rs.spool.Run(uploadCtx)

	addr := env.String("RELAY_ADDR", ":8080")
	srv := newHTTPServer(addr, rs.handler())

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	errc := make(chan error, 1)
	go func() {
		log.Info("relay listening", "addr", addr, "version", version, "protocolVersion", protocol.ProtocolVersion)
		errc <- srv.ListenAndServe()
	}()

	select {
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case <-signals:
	}
	rs.drain(log, signals)
	log.Info("shutting down")
	rs.ws.Close() // hijacked sockets are not tracked by Shutdown
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}
