// Command api is the Faultline HTTP API. Today it only serves /healthz.
//
// TODO(v0.3 Multiplayer Alpha): matchmaking (POST /v1/matches -> relay match id + token).
// TODO(v0.3): guest accounts (POST /v1/guests -> signed token checked by the relay hello).
// TODO(v0.3): replays (PUT/GET /v1/replays/{id}: seed + command log + versions triple).
//
// Env: API_ADDR (default :8081), LOG_LEVEL, LOG_FORMAT.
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

	"github.com/orteez/faultline/server/internal/env"
)

// version is set at build time via -ldflags "-X main.version=...".
var version = "dev"

func main() {
	log := env.Logger()
	slog.SetDefault(log)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	addr := env.String("API_ADDR", ":8081")
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	log.Info("api listening", "addr", addr, "version", version)
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Error("api exited", "err", err)
		os.Exit(1)
	}
}
