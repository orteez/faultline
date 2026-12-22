// Command relay is the Faultline lockstep WebSocket relay.
//
//	GET /ws?match=ID   WebSocket (see packages/protocol/WIRE.md)
//	GET /healthz       liveness
//	GET /readyz        readiness
//	GET /metrics       Prometheus metrics
//
// Configuration (env):
//
//	RELAY_ADDR            listen address (default :8080)
//	RELAY_PLAYERS         players per match (default 2)
//	RELAY_ORIGINS         comma-separated allowed Origin host patterns (default "*")
//	RELAY_SILENCE_TIMEOUT AI takeover after this much silence (default 10s)
//	RELAY_HASH_INTERVAL   desync checkpoint interval in ticks (default 50)
//	RELAY_TOKEN_SECRET    HMAC secret to verify API match tickets (optional)
//	RELAY_API_URL         base URL of HTTP API for authoritative replay upload (optional)
//	LOG_LEVEL             debug|info|warn|error (default info)
//	LOG_FORMAT            json|text (default json)
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/env"
	"github.com/orteez/faultline/server/internal/protocol"
	"github.com/orteez/faultline/server/internal/relay"
	"github.com/orteez/faultline/server/internal/wsserver"
)

// version is set at build time via -ldflags "-X main.version=...".
var version = "dev"

func main() {
	if err := run(); err != nil {
		slog.Error("relay exited", "err", err)
		os.Exit(1)
	}
}

func run() error {
	log := env.Logger()
	slog.SetDefault(log)

	cfg := relay.DefaultConfig()
	var err error
	if cfg.Players, err = env.Int("RELAY_PLAYERS", cfg.Players); err != nil {
		return err
	}
	if cfg.SilenceTimeout, err = env.Duration("RELAY_SILENCE_TIMEOUT", cfg.SilenceTimeout); err != nil {
		return err
	}
	hi, err := env.Int("RELAY_HASH_INTERVAL", int(cfg.HashInterval))
	if err != nil {
		return err
	}
	if hi <= 0 {
		return fmt.Errorf("RELAY_HASH_INTERVAL must be > 0")
	}
	cfg.HashInterval = uint32(hi)

	origins := strings.Split(env.String("RELAY_ORIGINS", "*"), ",")
	wsOpts := wsserver.Options{Room: cfg, OriginPatterns: origins, Logger: log}
	if secret := env.String("RELAY_TOKEN_SECRET", ""); secret != "" {
		signer := auth.NewSigner([]byte(secret))
		wsOpts.MatchPlayersVerifier = func(token, matchID string) (int, int, bool) {
			claims, verr := signer.VerifyMatchTicket(token, matchID)
			if verr != nil {
				return -1, 0, false
			}
			return claims.Slot, claims.MaxPlayers, true
		}
		log.Info("relay token verification enabled")
	}
	if apiURL := strings.TrimRight(env.String("RELAY_API_URL", ""), "/"); apiURL != "" {
		client := &http.Client{Timeout: 5 * time.Second}
		wsOpts.OnMatchEnd = func(matchID string, replayJSON []byte) {
			endpoint := apiURL + "/v1/replays/" + url.PathEscape(matchID)
			req, rerr := http.NewRequest(http.MethodPut, endpoint, bytes.NewReader(replayJSON))
			if rerr != nil {
				log.Error("replay upload request failed", "match", matchID, "err", rerr)
				return
			}
			req.Header.Set("Content-Type", "application/json")
			resp, derr := client.Do(req)
			if derr != nil {
				log.Error("replay upload failed", "match", matchID, "url", endpoint, "err", derr)
				return
			}
			defer func() {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
			}()
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				log.Error("replay upload rejected", "match", matchID, "url", endpoint, "status", resp.StatusCode)
				return
			}
			log.Info("replay uploaded", "match", matchID, "url", endpoint, "bytes", len(replayJSON))
		}
		log.Info("authoritative replay upload enabled", "apiUrl", apiURL)
	}
	ws := wsserver.New(wsOpts)

	mux := http.NewServeMux()
	mux.Handle("GET /ws", ws)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"ok":true,"protocolVersion":%d,"matches":%d}`, protocol.ProtocolVersion, ws.MatchCount())
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"ok":true,"ready":true,"protocolVersion":%d,"matches":%d}`, protocol.ProtocolVersion, ws.MatchCount())
	})
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
		m := ws.Metrics()
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = fmt.Fprintf(w,
			"# HELP faultline_relay_matches_active Number of active match rooms.\n"+
				"# TYPE faultline_relay_matches_active gauge\n"+
				"faultline_relay_matches_active %d\n"+
				"# HELP faultline_relay_players_connected Number of connected player sockets.\n"+
				"# TYPE faultline_relay_players_connected gauge\n"+
				"faultline_relay_players_connected %d\n"+
				"# HELP faultline_relay_spectators_connected Number of connected spectator sockets.\n"+
				"# TYPE faultline_relay_spectators_connected gauge\n"+
				"faultline_relay_spectators_connected %d\n"+
				"# HELP faultline_relay_turns_broadcast_total Total TURN frames broadcast.\n"+
				"# TYPE faultline_relay_turns_broadcast_total counter\n"+
				"faultline_relay_turns_broadcast_total %d\n"+
				"# HELP faultline_relay_desyncs_total Total desync events detected.\n"+
				"# TYPE faultline_relay_desyncs_total counter\n"+
				"faultline_relay_desyncs_total %d\n",
			m.MatchesActive,
			m.PlayersConnected,
			m.SpectatorsConnected,
			m.TurnsBroadcast,
			m.DesyncsTotal,
		)
	})

	addr := env.String("RELAY_ADDR", ":8080")
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 1)
	go func() {
		log.Info("relay listening", "addr", addr, "version", version, "protocolVersion", protocol.ProtocolVersion, "players", cfg.Players)
		errc <- srv.ListenAndServe()
	}()

	select {
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case <-ctx.Done():
	}
	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ws.Close() // tell every client StatusGoingAway; hijacked sockets are not tracked by Shutdown
	return srv.Shutdown(shutdownCtx)
}
