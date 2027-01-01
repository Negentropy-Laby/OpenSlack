package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/databaseready"
	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/hostmodulecontrol"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	config, err := hostmodulecontrol.LoadConfig(os.Environ())
	if err != nil {
		logger.Error("host_module_control_config_failed", "code", "CONFIG_INVALID")
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	store, closeStore, err := openStore(ctx, config)
	if err != nil {
		code := "DATABASE_POOL_CREATE_FAILED"
		var startup *storeStartupError
		if errors.As(err, &startup) {
			code = startup.code
		}
		logger.Error("host_module_control_database_failed", "code", code)
		os.Exit(1)
	}
	defer closeStore()

	listener, err := net.Listen("tcp", config.HTTPBind)
	if err != nil {
		logger.Error("host_module_control_listen_failed", "code", "SERVER_FAILED")
		os.Exit(1)
	}
	defer listener.Close()
	server := newHTTPServer(config, hostmodulecontrol.NewHandler(config, store))
	logger.Info("host_module_control_starting", "http_bind", config.HTTPBind, "mode", config.Mode, "build_sha", config.BuildSHA)
	if err := serve(ctx, server, listener, config.ShutdownDeadline); err != nil {
		logger.Error("host_module_control_stopped_with_error", "code", "SERVER_FAILED", "error", err)
		os.Exit(1)
	}
}

type storeStartupError struct {
	code string
	err  error
}

func (e *storeStartupError) Error() string { return e.err.Error() }
func (e *storeStartupError) Unwrap() error { return e.err }

func openStore(ctx context.Context, config hostmodulecontrol.Config) (hostmodulecontrol.Store, func(), error) {
	if !config.Enabled() {
		return nil, func() {}, nil
	}
	startup, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	poolConfig, err := pgxpool.ParseConfig(config.DatabaseURL)
	if err != nil {
		return nil, nil, &storeStartupError{code: "DATABASE_POOL_CREATE_FAILED", err: err}
	}
	pool, err := pgxpool.NewWithConfig(startup, poolConfig)
	if err != nil {
		return nil, nil, &storeStartupError{code: "DATABASE_POOL_CREATE_FAILED", err: err}
	}
	if _, err := databaseready.RequireCleanSchemaVersion(startup, pool, databaseready.HostModuleControlProfile); err != nil {
		pool.Close()
		return nil, nil, &storeStartupError{code: "DATABASE_OR_SCHEMA_NOT_READY", err: err}
	}
	return hostmodulecontrol.NewPostgresStore(pool, config.WorkspaceID), pool.Close, nil
}

func newHTTPServer(config hostmodulecontrol.Config, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              config.HTTPBind,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      45 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 * 1024,
	}
}

func serve(ctx context.Context, server *http.Server, listener net.Listener, shutdownDeadline time.Duration) error {
	done := make(chan error, 1)
	go func() {
		done <- server.Serve(listener)
	}()
	select {
	case err := <-done:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
	}
	shutdownContext, cancel := context.WithTimeout(context.Background(), shutdownDeadline)
	defer cancel()
	shutdownErr := server.Shutdown(shutdownContext)
	if shutdownErr != nil {
		shutdownErr = errors.Join(shutdownErr, server.Close())
	}
	serveErr := <-done
	if errors.Is(serveErr, http.ErrServerClosed) {
		serveErr = nil
	}
	return errors.Join(shutdownErr, serveErr)
}
