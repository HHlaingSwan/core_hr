package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/cors"

	"github.com/HHlaingSwan/core_hr/internal/config"
	"github.com/HHlaingSwan/core_hr/internal/db"
	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/modules/announcements"
	"github.com/HHlaingSwan/core_hr/internal/modules/approvals"
	"github.com/HHlaingSwan/core_hr/internal/modules/attendance"
	"github.com/HHlaingSwan/core_hr/internal/modules/audit"
	"github.com/HHlaingSwan/core_hr/internal/modules/auth"
	"github.com/HHlaingSwan/core_hr/internal/modules/claims"
	"github.com/HHlaingSwan/core_hr/internal/modules/dashboard"
	"github.com/HHlaingSwan/core_hr/internal/modules/employees"
	"github.com/HHlaingSwan/core_hr/internal/modules/leaves"
	"github.com/HHlaingSwan/core_hr/internal/modules/notifications"
	"github.com/HHlaingSwan/core_hr/internal/modules/organization"
	"github.com/HHlaingSwan/core_hr/internal/modules/payroll"
	"github.com/HHlaingSwan/core_hr/internal/modules/rbac"
	"github.com/HHlaingSwan/core_hr/internal/modules/superadmin"
	"github.com/HHlaingSwan/core_hr/internal/modules/uploads"
	"github.com/HHlaingSwan/core_hr/internal/platform/cache"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

type humaUniformError struct {
	status int
	Error_ httpx.ApiErrorBody `json:"error"`
}

func (e *humaUniformError) Error() string  { return e.Error_.Message }
func (e *humaUniformError) GetStatus() int { return e.status }

func installHumaErrorEnvelope() {
	huma.NewErrorWithContext = func(ctx huma.Context, status int, msg string, errs ...error) huma.StatusError {
		code := http.StatusText(status)
		switch status {
		case http.StatusBadRequest, http.StatusUnprocessableEntity:
			code = "VALIDATION_ERROR"
		case http.StatusUnauthorized:
			code = "UNAUTHORIZED"
		case http.StatusForbidden:
			code = "FORBIDDEN"
		case http.StatusNotFound:
			code = "NOT_FOUND"
		case http.StatusConflict:
			code = "CONFLICT"
		case http.StatusTooManyRequests:
			code = "RATE_LIMITED"
		default:
			if status >= 500 {
				code = "INTERNAL_ERROR"
			}
		}

		var details []httpx.FieldError
		for _, err := range errs {
			if err == nil {
				continue
			}
			if appErr, ok := errors.AsType[*httpx.AppError](err); ok {
				status = appErr.Status
				code = appErr.Code
				msg = appErr.Message
				details = appErr.Details
				break
			}
			var detail *huma.ErrorDetail
			if errors.As(err, &detail) {
				details = append(details, httpx.FieldError{
					Field:   detail.Location,
					Message: detail.Message,
				})
			}
		}

		reqID := ""
		if ctx != nil {
			reqID = httpx.RequestIDFromContext(ctx.Context())
		}

		return &humaUniformError{
			status: status,
			Error_: httpx.ApiErrorBody{
				Code:      code,
				Message:   msg,
				Details:   details,
				RequestID: reqID,
			},
		}
	}
}

func main() {
	migrateOnly := flag.Bool("migrate", false, "Apply embedded PostgreSQL migrations and exit")
	seedOnly := flag.Bool("seed-superadmin", false, "Provision SUPERADMIN_EMAIL/SUPERADMIN_PASSWORD and exit")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg, err := config.Load()
	if err != nil {
		slog.Error("failed to load configuration", slog.Any("err", err))
		os.Exit(1)
	}

	logLevel := slog.LevelInfo
	if cfg.IsProduction() {
		logLevel = slog.LevelWarn
	}
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: logLevel}))
	slog.SetDefault(logger)

	clock, err := timeutil.NewClock(cfg.AppTimezone)
	if err != nil {
		logger.Error("invalid APP_TIMEZONE", slog.Any("err", err))
		os.Exit(1)
	}

	pool, dbPingErr := database.NewPool(ctx, cfg.DatabaseURL)
	if pool == nil {
		logger.Error("failed to initialize pgxpool", slog.Any("err", dbPingErr))
		os.Exit(1)
	}
	defer pool.Close()
	if dbPingErr != nil {
		logger.Warn("database unreachable at startup; /health will report 503 until connected", slog.Any("err", dbPingErr))
	} else {
		autoMigrate := *migrateOnly || strings.EqualFold(strings.TrimSpace(os.Getenv("AUTO_MIGRATE")), "true")
		if autoMigrate {
			if err := db.RunMigrations(ctx, pool, logger); err != nil {
				logger.Error("database migration failed", slog.Any("err", err))
				os.Exit(1)
			}
			if *migrateOnly {
				logger.Info("migrations completed successfully")
				return
			}
		}
		if err := db.EnsureSuperAdminFromEnv(ctx, pool, logger); err != nil {
			logger.Error("superadmin bootstrap failed", slog.Any("err", err))
			if *seedOnly {
				os.Exit(1)
			}
		}
		if *seedOnly {
			return
		}
	}

	cacheStore := cache.NewStore(ctx, cfg.RedisURL, logger)
	defer func() { _ = cacheStore.Close() }()

	queries := sqlc.New(pool)
	signer := middleware.NewTokenSigner(cfg.JWTSecret, cfg.JWTRefreshSecret)
	guard := middleware.NewGuard(signer, queries, cacheStore, logger)
	limiter := middleware.NewRateLimiter(ctx)

	installHumaErrorEnvelope()

	auditSvc := audit.NewService(pool, clock)
	go auditSvc.StartRetentionWorker(ctx, logger, cfg.ActivityLogRetentionDays, cfg.AuditLogRetentionDays)

	router := chi.NewRouter()
	router.Use(middleware.RequestIDAndSecurityHeaders)
	router.Use(middleware.Recoverer(logger))
	router.Use(corsMiddleware(cfg))
	router.Use(guard.OptionalAuth)
	router.Use(limiter.Middleware)
	router.Use(middleware.Idempotency(cacheStore, queries))
	router.Use(auditSvc.ActivityMiddleware())
	router.Use(middleware.RequestLogger(logger))

	// Live readiness & dependency health probe
	router.Get("/health", func(w http.ResponseWriter, r *http.Request) {
		pingCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()

		dbStatus := "up"
		if err := pool.Ping(pingCtx); err != nil {
			dbStatus = "down"
		}
		redisStatus := "down"
		if cacheStore.IsRedisUp() {
			redisStatus = "up"
		}

		overall := "ok"
		httpCode := http.StatusOK
		if dbStatus == "down" {
			overall = "degraded"
			httpCode = http.StatusServiceUnavailable
		} else if redisStatus == "down" {
			overall = "degraded"
		}

		httpx.WriteJSON(w, httpCode, map[string]any{
			"status":    overall,
			"version":   config.Version,
			"runtime":   "go",
			"db":        dbStatus,
			"redis":     redisStatus,
			"timestamp": clock.Now().Format(time.RFC3339),
		})
	})

	humaCfg := huma.DefaultConfig("Work Hub Core HR API", config.Version)
	humaCfg.CreateHooks = nil
	humaCfg.SchemasPath = ""
	humaCfg.Components.SecuritySchemes = map[string]*huma.SecurityScheme{
		"bearerAuth": {
			Type:         "http",
			Scheme:       "bearer",
			BearerFormat: "JWT",
		},
	}
	api := humachi.New(router, humaCfg)

	authSvc := auth.NewService(pool, queries, signer, guard, clock)
	auth.NewHandler(authSvc).RegisterRoutes(api)

	orgSvc := organization.NewService(pool, queries, cacheStore, cfg.AppTimezone, cfg.GPSCheck, cfg.WifiIPCheck)
	organization.NewHandler(orgSvc, guard).RegisterRoutes(api)

	rbacSvc := rbac.NewService(pool, queries, cacheStore, guard)
	rbac.NewHandler(rbacSvc, guard).RegisterRoutes(api)

	empSvc := employees.NewService(pool, queries, cacheStore, guard, clock)
	employees.NewHandler(empSvc, guard).RegisterRoutes(api)

	dashSvc := dashboard.NewService(pool, clock)
	dashboard.NewHandler(dashSvc, guard).RegisterRoutes(api)

	leavesSvc := leaves.NewService(pool, queries, cacheStore, clock)
	leaves.NewHandler(leavesSvc, guard).RegisterRoutes(api)

	attSvc := attendance.NewService(pool, queries, orgSvc, clock)
	attendance.NewHandler(attSvc, guard).RegisterRoutes(api)

	approvalsSvc := approvals.NewService(pool, clock)
	approvals.NewHandler(approvalsSvc, guard).RegisterRoutes(api)

	claimsSvc := claims.NewService(pool, clock)
	claims.NewHandler(claimsSvc, guard).RegisterRoutes(api)

	payrollSvc := payroll.NewService(pool, clock)
	payroll.NewHandler(payrollSvc, guard).RegisterRoutes(api)

	announcementsSvc := announcements.NewService(pool, cacheStore, clock)
	announcements.NewHandler(announcementsSvc, guard).RegisterRoutes(api)

	notificationsSvc := notifications.NewService(pool)
	notifications.NewHandler(notificationsSvc, guard).RegisterRoutes(api)

	audit.NewHandler(auditSvc, guard).RegisterRoutes(api)

	superadminSvc := superadmin.NewService(pool, guard)
	superadmin.NewHandler(superadminSvc, guard).RegisterRoutes(api)

	uploadsSvc, err := uploads.NewService(cfg.UploadsDir, cfg.PublicBaseURL, cfg.JWTSecret, logger)
	if err != nil {
		logger.Error("failed to initialize uploads storage", slog.Any("err", err))
		os.Exit(1)
	}
	uploads.NewHandler(uploadsSvc, guard).RegisterRoutes(api, router)

	srv := &http.Server{
		Addr:              cfg.ListenAddr(),
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("starting Work Hub Go API server",
			slog.String("version", config.Version),
			slog.String("addr", cfg.ListenAddr()),
			slog.String("env", cfg.Env),
			slog.String("timezone", cfg.AppTimezone),
		)
		if serveErr := srv.ListenAndServe(); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			errCh <- serveErr
		}
		close(errCh)
	}()

	select {
	case serveErr := <-errCh:
		if serveErr != nil {
			logger.Error("server exited with error", slog.Any("err", serveErr))
			os.Exit(1)
		}
	case <-ctx.Done():
		logger.Info("shutting down Work Hub Go API server gracefully")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			logger.Error("graceful shutdown failed", slog.Any("err", err))
		}
	}
}

func corsMiddleware(cfg *config.Config) func(http.Handler) http.Handler {
	allowed := cfg.CORSOrigins()
	opts := cors.Options{
		AllowedMethods:   []string{"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"},
		AllowedHeaders:   []string{"Accept", "Authorization", "Content-Type", "Idempotency-Key", "X-Idempotency-Key", "X-Client-Platform", "X-Request-Id"},
		ExposedHeaders:   []string{"X-Request-Id", "X-Idempotency-Hit"},
		AllowCredentials: true,
		MaxAge:           300,
	}
	if cfg.IsProduction() && len(allowed) > 0 {
		opts.AllowedOrigins = allowed
	} else {
		opts.AllowOriginFunc = func(_ *http.Request, _ string) bool { return true }
	}
	return cors.Handler(opts)
}
