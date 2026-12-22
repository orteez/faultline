// Command api is the Faultline HTTP API (ADR-0011, ADR-0031). Run one instance:
// it locks its data dir, and a second process on it exits non-zero.
//
// Configuration (env):
//
//	API_ADDR          listen address (default :8081)
//	API_TOKEN_SECRET  HMAC-SHA256 secret for guest tokens (required)
//	API_TICKET_PRIVATE_KEY  base64 Ed25519 key that signs match tickets (required)
//	FAULTLINE_SERVICE_TOKEN bearer token the relay uploads results and replays
//	                        with (required)
//	RELAY_PUBLIC_URL  public relay WebSocket URL returned in tickets (default ws://localhost:8080/ws)
//	API_CORS_ORIGIN   Access-Control-Allow-Origin value (default *)
//	API_DATA_DIR      directory for replays, desync reports and the match log
//	                  (required unless FAULTLINE_DEV_INSECURE=1)
//	API_DISK_QUOTA_BYTES  quota for stored blobs (default 10 GiB)
//	API_TRUSTED_PROXIES   comma-separated proxy addresses or CIDRs whose
//	                      X-Forwarded-For is believed (default none)
//	FAULTLINE_DEV_INSECURE  1 allows running without the required values above:
//	                        a built-in guest secret, a throwaway ticket key, no
//	                        relay uploads and in-memory data
//	LOG_LEVEL         debug|info|warn|error (default info)
//	LOG_FORMAT        json|text (default json)
package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/orteez/faultline/server/internal/api"
	"github.com/orteez/faultline/server/internal/auth"
	"github.com/orteez/faultline/server/internal/env"
)

const (
	defaultRelayPublicURL = "ws://localhost:8080/ws"
	defaultCORSOrigin     = "*"
	devFallbackSecret     = "faultline-dev-insecure-secret-change-me"
)

// version is set at build time via -ldflags "-X main.version=...".
var version = "dev"

func newHandler(logger *slog.Logger) (*api.Server, error) {
	if logger == nil {
		logger = slog.Default()
	}
	insecure := os.Getenv("FAULTLINE_DEV_INSECURE") == "1"
	// require fails closed (ADR-0028 §6).
	require := func(name, fallback string) (string, error) {
		v := os.Getenv(name)
		if v != "" {
			return v, nil
		}
		if !insecure {
			return "", fmt.Errorf("%s is required; set FAULTLINE_DEV_INSECURE=1 for local development", name)
		}
		logger.Warn("FAULTLINE_DEV_INSECURE=1: " + name + " is unset; " + fallback)
		return "", nil
	}
	secret, err := require("API_TOKEN_SECRET", "using an insecure built-in secret")
	if err != nil {
		return nil, err
	}
	if secret == "" {
		secret = devFallbackSecret
	}
	key, err := ticketKey(logger, require)
	if err != nil {
		return nil, err
	}
	serviceToken, err := require("FAULTLINE_SERVICE_TOKEN", "relay results and replays are refused")
	if err != nil {
		return nil, err
	}
	dataDir, err := require("API_DATA_DIR", "replays and reports are lost on exit")
	if err != nil {
		return nil, err
	}
	quota, err := diskQuota(os.Getenv("API_DISK_QUOTA_BYTES"))
	if err != nil {
		return nil, err
	}
	proxies, err := trustedProxies(os.Getenv("API_TRUSTED_PROXIES"))
	if err != nil {
		return nil, err
	}
	return api.New(api.Config{
		Secret:         []byte(secret),
		TicketKey:      key,
		ServiceToken:   serviceToken,
		RelayURL:       env.String("RELAY_PUBLIC_URL", defaultRelayPublicURL),
		AllowedOrigin:  env.String("API_CORS_ORIGIN", defaultCORSOrigin),
		DataDir:        dataDir,
		DiskQuotaBytes: quota,
		TrustedProxies: proxies,
		Logger:         logger,
	})
}

// ticketKey reads API_TICKET_PRIVATE_KEY. In insecure mode without one it
// makes a throwaway key and logs the public half, for a relay that verifies.
func ticketKey(logger *slog.Logger, require func(name, fallback string) (string, error)) (ed25519.PrivateKey, error) {
	v, err := require("API_TICKET_PRIVATE_KEY", "signing tickets with a throwaway key")
	if err != nil {
		return nil, err
	}
	if v != "" {
		key, err := auth.ParsePrivateKey(v)
		if err != nil {
			return nil, fmt.Errorf("API_TICKET_PRIVATE_KEY: %w", err)
		}
		return key, nil
	}
	pub, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		return nil, err
	}
	logger.Warn("throwaway ticket key", "RELAY_TICKET_PUBLIC_KEYS", base64.StdEncoding.EncodeToString(pub))
	return key, nil
}

// diskQuota parses API_DISK_QUOTA_BYTES; empty means the api default.
func diskQuota(v string) (int64, error) {
	if v == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("API_DISK_QUOTA_BYTES: want a positive byte count, got %q", v)
	}
	return n, nil
}

// trustedProxies parses API_TRUSTED_PROXIES.
func trustedProxies(v string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, field := range strings.Split(v, ",") {
		field = strings.TrimSpace(field)
		if field == "" {
			continue
		}
		if addr, err := netip.ParseAddr(field); err == nil {
			out = append(out, netip.PrefixFrom(addr, addr.BitLen()))
			continue
		}
		prefix, err := netip.ParsePrefix(field)
		if err != nil {
			return nil, fmt.Errorf("API_TRUSTED_PROXIES: %w", err)
		}
		out = append(out, prefix.Masked())
	}
	return out, nil
}

// addrPattern matches the IPv4 and bracketed IPv6 addresses net/http puts in
// its error messages.
var addrPattern = regexp.MustCompile(`\[[0-9a-fA-F:.%a-zA-Z]+\](:\d+)?|\b\d{1,3}(\.\d{1,3}){3}(:\d+)?`)

// redactedLog forwards net/http server errors with client addresses removed
// (ADR-0018).
type redactedLog struct{ log *slog.Logger }

func (r redactedLog) Write(p []byte) (int, error) {
	r.log.Warn("http server", "err", addrPattern.ReplaceAllString(strings.TrimSpace(string(p)), "[redacted]"))
	return len(p), nil
}

func main() {
	if err := run(); err != nil {
		slog.Error("api exited", "err", err)
		os.Exit(1)
	}
}

func run() error {
	logger := env.Logger()
	slog.SetDefault(logger)

	handler, err := newHandler(logger)
	if err != nil {
		return err
	}
	defer func() {
		if err := handler.Close(); err != nil {
			logger.Error("close", "err", err)
		}
	}()

	addr := env.String("API_ADDR", ":8081")
	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ErrorLog:          log.New(redactedLog{logger}, "", 0),
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go handler.Run(ctx)
	errc := make(chan error, 1)
	go func() {
		logger.Info("api listening", "addr", addr, "version", version)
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
	logger.Info("shutting down")
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return srv.Shutdown(sctx)
}
