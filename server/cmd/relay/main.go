// Command relay is the Faultline lockstep WebSocket relay.
//
//	GET /ws?match=ID   WebSocket (see packages/protocol/WIRE.md)
//	GET /healthz       liveness
//
// Configuration (env):
//
//	RELAY_ADDR            listen address (default :8080)
//	RELAY_PLAYERS         players per match (default 2)
//	RELAY_ORIGINS         comma-separated allowed Origin host patterns (default "*")
//	RELAY_SILENCE_TIMEOUT AI takeover after this much silence (default 10s)
//	RELAY_HASH_INTERVAL   desync checkpoint interval in ticks (default 50)
//	LOG_LEVEL             debug|info|warn|error (default info)
//	LOG_FORMAT            json|text (default json)
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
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
		wsOpts.TokenVerifier = func(token, matchID string) (int, bool) {
			claims, verr := signer.VerifyMatchTicket(token, matchID)
			if verr != nil {
				return -1, false
			}
			return claims.Slot, true
		}
		log.Info("relay token verification enabled")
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
