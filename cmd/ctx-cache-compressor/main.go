package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"ctx-cache-compressor/internal/cache"
	"ctx-cache-compressor/internal/config"
	"ctx-cache-compressor/internal/provider"
)

func main() {
	if err := run(); err != nil {
		slog.Error("service failed", "error", err)
		os.Exit(1)
	}
}
func run() error {
	path := flag.String("config", "", "TOML or JSON config file")
	check := flag.Bool("check-config", false, "validate config and compression profile without a model request")
	version := flag.Bool("version", false, "print version")
	flag.Parse()
	if flag.NArg() > 0 {
		return fmt.Errorf("unexpected argument")
	}
	if *version {
		fmt.Println("ctx-cache-compressor " + cache.Version + " (Go)")
		return nil
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	cfg, err := config.Load(*path)
	if err != nil {
		return err
	}
	model, err := provider.New(cfg)
	if err != nil {
		return err
	}
	if *check {
		fmt.Println("configuration and compression profile are valid")
		return nil
	}
	store := cache.New(cfg, model)
	defer store.Close()
	listener, err := net.Listen("tcp", net.JoinHostPort(cfg.Server.Host, fmt.Sprint(cfg.Server.Port)))
	if err != nil {
		return err
	}
	server := &http.Server{Handler: store.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	slog.Info("ctx-cache-compressor started", "address", listener.Addr().String(), "runtime", "go")
	select {
	case err = <-done:
		if err != http.ErrServerClosed {
			return err
		}
	case <-ctx.Done():
		// Drain HTTP handlers first; deferred store.Close then cancels and joins compression jobs.
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err = server.Shutdown(shutdown); err != nil {
			_ = server.Close()
			return err
		}
	}
	return nil
}
