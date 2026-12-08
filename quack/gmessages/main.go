package main

import (
	"context"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/rs/zerolog"
)

func main() {
	log := zerolog.New(os.Stderr).With().Timestamp().Logger()
	dataDir := envOr("DATA_DIR", "/data")
	port := envOr("PORT", "8090")
	token := os.Getenv("GMESSAGES_TOKEN")

	if err := os.MkdirAll(dataDir, 0700); err != nil {
		log.Fatal().Err(err).Str("data_dir", dataDir).Msg("create data dir")
	}
	store, err := OpenStore(filepath.Join(dataDir, "messages.sqlite"))
	if err != nil {
		log.Fatal().Err(err).Msg("open sqlite store")
	}
	defer store.Close()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	bridge := NewBridge(store, dataDir, log)
	bridge.Start(ctx)
	defer bridge.Stop()

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           NewHandler(store, bridge, token, nil),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Info().Str("addr", srv.Addr).Msg("quack-gmessages listening")
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatal().Err(err).Msg("http server failed")
		}
	}()

	<-ctx.Done()
	log.Info().Msg("shutting down quack-gmessages")
	shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutCtx)
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
