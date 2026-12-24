package main

import (
	"context"
	"log/slog"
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
	config, err := hostmodulecontrol.LoadConfig(os.Getenv)
	if err != nil {
		logger.Error("host_module_control_config_failed", "code", "CONFIG_INVALID")
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var store hostmodulecontrol.Store
	if config.Enabled() {
		databaseURL := os.Getenv("DATABASE_URL")
		if databaseURL == "" {
			logger.Error("host_module_control_database_missing", "code", "CONFIG_INVALID")
			os.Exit(1)
		}
		startup, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		pool, err := pgxpool.New(startup, databaseURL)
		if err != nil {
			logger.Error("host_module_control_pool_failed", "code", "DATABASE_POOL_CREATE_FAILED")
			os.Exit(1)
		}
		defer pool.Close()
		if _, err := databaseready.RequireCleanSchemaVersion(startup, pool, databaseready.HostModuleControlProfile); err != nil {
			logger.Error("host_module_control_database_not_ready", "code", "DATABASE_OR_SCHEMA_NOT_READY")
			os.Exit(1)
		}
		store = hostmodulecontrol.NewPostgresStore(pool, config.WorkspaceID)
	}

	server := &http.Server{
		Addr:              config.HTTPBind,
		Handler:           hostmodulecontrol.NewHandler(config, store),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), config.ShutdownDeadline)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	logger.Info("host_module_control_starting", "http_bind", config.HTTPBind, "mode", config.Mode, "build_sha", config.BuildSHA)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		logger.Error("host_module_control_stopped_with_error", "code", "SERVER_FAILED")
		os.Exit(1)
	}
}
