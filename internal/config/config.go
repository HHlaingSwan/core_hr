package config

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
)

const (
	Version                  = "1.1.0"
	defaultDatabaseURL       = "postgres://postgres:postgrespassword@localhost:5432/workhub"
	defaultJWTSecret         = "super_secret_jwt_key_omni_hr_development_2026_replace_in_prod"
	defaultJWTRefreshSecret  = "super_secret_refresh_key_omni_hr_development_2026_replace_in_prod"
	placeholderProdDBSnippet = "your_secure_db_password_here"
	placeholderProdJWTSecret = "replace_with_a_secure_jwt_secret_in_production"
)

type Config struct {
	Port             int
	Host             string
	Env              string
	DatabaseURL      string
	RedisURL         string
	JWTSecret        string
	JWTRefreshSecret string
	GPSCheck         bool
	WifiIPCheck      bool
	AppTimezone      string
	PublicBaseURL            string
	UploadsDir               string
	ActivityLogRetentionDays int
	AuditLogRetentionDays    int
	corsOrigins              []string
}

func (c *Config) IsProduction() bool {
	return strings.EqualFold(c.Env, "production")
}

func (c *Config) CORSOrigins() []string {
	return slices.Clone(c.corsOrigins)
}

func (c *Config) ListenAddr() string {
	return fmt.Sprintf("%s:%d", c.Host, c.Port)
}

func Load() (*Config, error) {
	loadDotEnv(".env")

	port := 5050
	if rawPort := strings.TrimSpace(os.Getenv("PORT")); rawPort != "" {
		parsed, err := strconv.Atoi(rawPort)
		if err != nil || parsed < 1 || parsed > 65535 {
			return nil, fmt.Errorf("invalid PORT %q: must be an integer between 1 and 65535", rawPort)
		}
		port = parsed
	}

	host := envOrDefault("HOST", "0.0.0.0")
	env := envOrDefault("APP_ENV", envOrDefault("NODE_ENV", "development"))
	dbURL := envOrDefault("DATABASE_URL", defaultDatabaseURL)
	redisURL := envOrDefault("REDIS_URL", "redis://localhost:6379")
	jwtSecret := envOrDefault("JWT_SECRET", defaultJWTSecret)
	jwtRefreshSecret := envOrDefault("JWT_REFRESH_SECRET", jwtSecret)
	if os.Getenv("JWT_REFRESH_SECRET") == "" && os.Getenv("JWT_SECRET") == "" {
		jwtRefreshSecret = defaultJWTRefreshSecret
	}
	timezone := envOrDefault("APP_TIMEZONE", "Asia/Yangon")
	publicBaseURL := strings.TrimRight(envOrDefault("PUBLIC_BASE_URL", fmt.Sprintf("http://localhost:%d", port)), "/")
	uploadsDir := envOrDefault("UPLOADS_DIR", "uploads")

	activityRetentionDays := 90
	if raw := strings.TrimSpace(os.Getenv("ACTIVITY_LOG_RETENTION_DAYS")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 7 && parsed <= 3650 {
			activityRetentionDays = parsed
		}
	}
	auditRetentionDays := 365
	if raw := strings.TrimSpace(os.Getenv("AUDIT_LOG_RETENTION_DAYS")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 30 && parsed <= 3650 {
			auditRetentionDays = parsed
		}
	}

	var origins []string
	if rawOrigins := strings.TrimSpace(os.Getenv("CORS_ORIGINS")); rawOrigins != "" {
		for part := range strings.SplitSeq(rawOrigins, ",") {
			trimmed := strings.TrimSpace(part)
			if trimmed != "" {
				origins = append(origins, trimmed)
			}
		}
	}

	cfg := &Config{
		Port:             port,
		Host:             host,
		Env:              env,
		DatabaseURL:      dbURL,
		RedisURL:         redisURL,
		JWTSecret:        jwtSecret,
		JWTRefreshSecret: jwtRefreshSecret,
		GPSCheck:         strings.EqualFold(strings.TrimSpace(os.Getenv("GPS_CHECK")), "true"),
		WifiIPCheck:      strings.EqualFold(strings.TrimSpace(os.Getenv("WIFI_IP_CHECK")), "true"),
		AppTimezone:      timezone,
		PublicBaseURL:            publicBaseURL,
		UploadsDir:               uploadsDir,
		ActivityLogRetentionDays: activityRetentionDays,
		AuditLogRetentionDays:    auditRetentionDays,
		corsOrigins:              origins,
	}

	if cfg.IsProduction() {
		var errs []error
		if os.Getenv("DATABASE_URL") == "" ||
			cfg.DatabaseURL == defaultDatabaseURL ||
			strings.Contains(cfg.DatabaseURL, placeholderProdDBSnippet) {
			errs = append(errs, errors.New("DATABASE_URL must be explicitly configured with a non-default value in production"))
		}
		if os.Getenv("JWT_SECRET") == "" ||
			cfg.JWTSecret == defaultJWTSecret ||
			cfg.JWTSecret == placeholderProdJWTSecret {
			errs = append(errs, errors.New("JWT_SECRET must be explicitly configured with a non-default value in production"))
		}
		if len(errs) > 0 {
			return nil, fmt.Errorf("production config validation failed: %w", errors.Join(errs...))
		}
	}

	return cfg, nil
}

func envOrDefault(key, fallback string) string {
	val := strings.TrimSpace(os.Getenv(key))
	if val == "" {
		return fallback
	}
	return val
}

// loadDotEnv populates unset environment variables from a local .env file if present.
func loadDotEnv(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		if key == "" || os.Getenv(key) != "" {
			continue
		}
		val = strings.TrimSpace(val)
		if len(val) >= 2 && ((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
			val = val[1 : len(val)-1]
		}
		_ = os.Setenv(key, val)
	}
}
