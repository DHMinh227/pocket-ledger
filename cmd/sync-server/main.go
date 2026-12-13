package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"pocketledger/internal/auth"
	"pocketledger/internal/server"
	"pocketledger/internal/store"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	databaseURL := os.Getenv("DATABASE_URL")
	projectID := os.Getenv("FIREBASE_PROJECT_ID")
	if databaseURL == "" || projectID == "" || os.Getenv("ALLOWED_ORIGINS") == "" {
		log.Fatal("DATABASE_URL, FIREBASE_PROJECT_ID and ALLOWED_ORIGINS are required")
	}
	if os.Getenv("FIREBASE_AUTH_EMULATOR_HOST") != "" {
		log.Fatal("the production sync server does not accept Firebase emulator tokens")
	}
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		log.Fatal("invalid database configuration")
	}
	config.MaxConns = 10
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		log.Fatal(err)
	}
	defer pool.Close()
	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	storage := &store.Postgres{Pool: pool}
	err = storage.Migrate(startup)
	cancel()
	if err != nil {
		log.Fatal(err)
	}
	revocationTTL := auth.DefaultRevocationCacheTTL
	if rawTTL := strings.TrimSpace(os.Getenv("REVOCATION_CACHE_TTL")); rawTTL != "" {
		if rawTTL == "0" {
			revocationTTL = 0
		} else {
			parsedTTL, parseErr := time.ParseDuration(rawTTL)
			if parseErr != nil || parsedTTL < 0 {
				log.Fatal("REVOCATION_CACHE_TTL must be 0 or a non-negative duration (e.g. 60s)")
			}
			revocationTTL = parsedTTL
		}
	}
	identity, err := auth.NewWithTTL(ctx, projectID, revocationTTL)
	if err != nil {
		log.Fatal(err)
	}
	origins := map[string]bool{}
	for _, origin := range strings.Split(os.Getenv("ALLOWED_ORIGINS"), ",") {
		origins[strings.TrimSpace(origin)] = true
	}
	address := os.Getenv("LISTEN_ADDR")
	if address == "" {
		address = "127.0.0.1:8080"
	}
	app := &server.Server{Auth: identity, Store: storage, Origins: origins}
	httpServer := &http.Server{Addr: address, Handler: app, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16384}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		httpServer.Shutdown(shutdown)
	}()
	log.Printf("Pocket Ledger sync listening on %s", address)
	if err = httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
