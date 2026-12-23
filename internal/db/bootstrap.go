package db

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"

	"github.com/HHlaingSwan/core_hr/internal/platform/database"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// RunMigrations idempotently applies embedded SQL migrations (0000..0007+),
// safely baselining pre-existing Drizzle databases without re-running non-IF-NOT-EXISTS DDL.
func RunMigrations(ctx context.Context, pool *pgxpool.Pool, logger *slog.Logger) error {
	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.go_schema_migrations (
			filename text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now()
		)`); err != nil {
		return fmt.Errorf("ensuring go_schema_migrations table: %w", err)
	}

	// Baseline 0000 & 0001 if tables/columns already exist from prior Drizzle deployments
	var hasOrgsTable bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.organizations') IS NOT NULL`).Scan(&hasOrgsTable); err == nil && hasOrgsTable {
		_, _ = pool.Exec(ctx, `
			INSERT INTO public.go_schema_migrations (filename)
			VALUES ('0000_workhub_baseline.sql')
			ON CONFLICT DO NOTHING`)
	}

	var hasDeptBranchCol bool
	if err := pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'departments' AND column_name = 'branch_id'
		)`).Scan(&hasDeptBranchCol); err == nil && hasDeptBranchCol {
		_, _ = pool.Exec(ctx, `
			INSERT INTO public.go_schema_migrations (filename)
			VALUES ('0001_departments_branch_id.sql')
			ON CONFLICT DO NOTHING`)
	}

	applied := make(map[string]bool)
	rows, err := pool.Query(ctx, `SELECT filename FROM public.go_schema_migrations`)
	if err != nil {
		return fmt.Errorf("reading applied migrations: %w", err)
	}
	for rows.Next() {
		var fn string
		if err := rows.Scan(&fn); err == nil {
			applied[fn] = true
		}
	}
	rows.Close()

	entries, err := fs.ReadDir(migrationsFS, "migrations")
	if err != nil {
		return fmt.Errorf("reading embedded migrations directory: %w", err)
	}

	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	slices.Sort(names)

	for _, name := range names {
		if applied[name] {
			continue
		}
		rawBytes, readErr := migrationsFS.ReadFile("migrations/" + name)
		if readErr != nil {
			return fmt.Errorf("reading embedded migration %s: %w", name, readErr)
		}

		err := database.WithTx(ctx, pool, func(tx pgx.Tx) error {
			for stmt := range strings.SplitSeq(string(rawBytes), "--> statement-breakpoint") {
				trimmed := strings.TrimSpace(stmt)
				if trimmed == "" {
					continue
				}
				if _, execErr := tx.Exec(ctx, trimmed); execErr != nil {
					return fmt.Errorf("executing statement in %s: %w", name, execErr)
				}
			}
			if _, recErr := tx.Exec(ctx, `INSERT INTO public.go_schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING`, name); recErr != nil {
				return recErr
			}
			return nil
		})
		if err != nil {
			return err
		}
		if logger != nil {
			logger.Info("applied SQL migration", slog.String("migration", name))
		}
	}

	return nil
}

// EnsureSuperAdminFromEnv provisions or updates the global Platform SuperAdmin account
// when SUPERADMIN_EMAIL and SUPERADMIN_PASSWORD environment variables are provided.
func EnsureSuperAdminFromEnv(ctx context.Context, pool *pgxpool.Pool, logger *slog.Logger) error {
	email := strings.TrimSpace(os.Getenv("SUPERADMIN_EMAIL"))
	password := os.Getenv("SUPERADMIN_PASSWORD")
	if email == "" || strings.TrimSpace(password) == "" {
		return nil
	}

	hashBytes, err := bcrypt.GenerateFromPassword([]byte(password), 10)
	if err != nil {
		return fmt.Errorf("hashing superadmin password: %w", err)
	}

	var existingID uuid.UUID
	var existingRole string
	var existingOrgID *uuid.UUID
	err = pool.QueryRow(ctx, `
		SELECT id, role, org_id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`, email).Scan(
		&existingID, &existingRole, &existingOrgID,
	)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("checking existing superadmin account: %w", err)
	}

	if err == nil {
		if !strings.EqualFold(existingRole, "superadmin") || existingOrgID != nil {
			return errors.New("SUPERADMIN_EMAIL belongs to an existing tenant user and cannot be promoted")
		}
		_, updErr := pool.Exec(ctx, `
			UPDATE users
			SET is_org_admin = false,
			    password_hash = $2,
			    active = true,
			    must_change_password = false,
			    designation = 'SaaS Platform SuperAdmin',
			    updated_at = NOW()
			WHERE id = $1 AND role = 'superadmin' AND org_id IS NULL`,
			existingID, string(hashBytes))
		if updErr != nil {
			return fmt.Errorf("updating platform superadmin: %w", updErr)
		}
		if logger != nil {
			logger.Info("verified platform superadmin account", slog.String("email", email))
		}
		return nil
	}

	_, insErr := pool.Exec(ctx, `
		INSERT INTO users (
			org_id, is_org_admin, employee_code, name, email, password_hash,
			role, designation, employment_type, active, must_change_password
		) VALUES (
			NULL, false, 'PLATFORM-SA-0001', 'Global Platform SuperAdmin', $1, $2,
			'superadmin', 'SaaS Platform SuperAdmin', 'Platform', true, false
		)`, email, string(hashBytes))
	if insErr != nil {
		return fmt.Errorf("creating platform superadmin: %w", insErr)
	}
	if logger != nil {
		logger.Info("created platform superadmin account", slog.String("email", email))
	}
	return nil
}
