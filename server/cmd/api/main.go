// Command api is the Faultline HTTP API v0.3 (ADR-0011).
//
// Configuration (env):
//
//	API_ADDR          listen address (default :8081)
//	API_TOKEN_SECRET  HMAC-SHA256 signing secret (dev fallback with warning if unset)
//	RELAY_PUBLIC_URL  public relay WebSocket URL returned in tickets (default ws://localhost:8080/ws)
//	API_CORS_ORIGIN   Access-Control-Allow-Origin value (default *)
//	API_DATA_DIR      optional directory for persisting uploaded replays
//	LOG_LEVEL         debug|info|warn|error (default info)
//	LOG_FORMAT        json|text (default json)
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/orteez/faultline/server/internal/api"
	"github.com/orteez/faultline/server/internal/env"
)

const (
	defaultRelayPublicURL = "ws://localhost:8080/ws"
	defaultCORSOrigin     = "*"
	devFallbackSecret     = "faultline-dev-insecure-secret-change-me"
)

// version is set at build time via -ldflags "-X main.version=...".
var version = "dev"

func newHandler(log *slog.Logger) (http.Handler, error) {
	secret := os.Getenv("API_TOKEN_SECRET")
	if secret == "" {
		if log != nil {
			log.Warn("API_TOKEN_SECRET is unset; using insecure dev fallback secret")
		}
		secret = devFallbackSecret
	}
	return api.New(api.Config{
		Secret:        []byte(secret),
		RelayURL:      env.String("RELAY_PUBLIC_URL", defaultRelayPublicURL),
		AllowedOrigin: env.String("API_CORS_ORIGIN", defaultCORSOrigin),
		DataDir:       os.Getenv("API_DATA_DIR"),
	})
}

func main() {
	if err := run(); err != nil {
		slog.Error("api exited", "err", err)
		os.Exit(1)
	}
}

func run() error {
	log := env.Logger()
	slog.SetDefault(log)

	handler, err := newHandler(log)
	if err != nil {
		return err
	}

	addr := env.String("API_ADDR", ":8081")
	srv := &http.Server{Addr: addr, Handler: handler, ReadHeaderTimeout: 5 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 1)
	go func() {
		log.Info("api listening", "addr", addr, "version", version)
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
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return srv.Shutdown(sctx)
}
