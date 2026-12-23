package auth

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

type Service struct {
	pool    *pgxpool.Pool
	queries *sqlc.Queries
	signer  *middleware.TokenSigner
	guard   *middleware.Guard
	clock   *timeutil.Clock
}

func NewService(
	pool *pgxpool.Pool,
	queries *sqlc.Queries,
	signer *middleware.TokenSigner,
	guard *middleware.Guard,
	clock *timeutil.Clock,
) *Service {
	return &Service{
		pool:    pool,
		queries: queries,
		signer:  signer,
		guard:   guard,
		clock:   clock,
	}
}

func (s *Service) RegisterOrg(ctx context.Context, in RegisterOrgBody) (*RegisterOrgResult, error) {
	orgName := strings.TrimSpace(in.OrgName)
	orgCode := strings.ToUpper(strings.TrimSpace(in.OrgCode))
	adminName := strings.TrimSpace(in.AdminName)
	adminEmail := strings.ToLower(strings.TrimSpace(in.AdminEmail))

	if orgName == "" || orgCode == "" || adminName == "" || adminEmail == "" {
		return nil, httpx.ValidationError("orgName, orgCode, adminName, and adminEmail are required")
	}

	emailExists, err := s.queries.CheckUserEmailExists(ctx, adminEmail)
	if err != nil {
		return nil, fmt.Errorf("checking existing email: %w", err)
	}
	if emailExists {
		return nil, httpx.Conflict("EMAIL_ALREADY_EXISTS", "An account with this email already exists")
	}

	codeExists, err := s.queries.CheckOrgCodeExists(ctx, orgCode)
	if err != nil {
		return nil, fmt.Errorf("checking existing org code: %w", err)
	}
	if codeExists {
		return nil, httpx.Conflict("ORG_CODE_ALREADY_EXISTS", "An organization with this code already exists")
	}

	pwHashBytes, err := bcrypt.GenerateFromPassword([]byte(in.AdminPassword), bcrypt.DefaultCost)
	if err != nil {
		return nil, fmt.Errorf("hashing admin password: %w", err)
	}

	lat := 16.8409
	if in.OfficeLat != nil {
		lat = *in.OfficeLat
	}
	lng := 96.1735
	if in.OfficeLng != nil {
		lng = *in.OfficeLng
	}
	radius := int32(300)
	if in.OfficeRadius != nil && *in.OfficeRadius >= 20 {
		radius = *in.OfficeRadius
	}

	officeName := orgName + " - Head Office"
	if in.OfficeName != nil && strings.TrimSpace(*in.OfficeName) != "" {
		officeName = strings.TrimSpace(*in.OfficeName)
	}
	officeCode := orgCode + "-HQ"
	address := "Yangon, Myanmar"
	if in.Address != nil && strings.TrimSpace(*in.Address) != "" {
		address = strings.TrimSpace(*in.Address)
	}

	today := s.clock.Now()
	startDate := pgtype.Date{
		Time:  time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, time.UTC),
		Valid: true,
	}
	startDateStr := today.Format(timeutil.DateLayout)

	var result RegisterOrgResult

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)

		orgRow, err := qtx.CreateOrganization(ctx, sqlc.CreateOrganizationParams{
			Name:     orgName,
			Code:     orgCode,
			Currency: "MMK",
			TaxID:    trimOrNil(in.TaxID),
			Phone:    trimOrNil(in.Phone),
			Address:  trimOrNil(in.Address),
		})
		if err != nil {
			return fmt.Errorf("creating organization: %w", err)
		}

		hqRow, err := qtx.CreateOfficeBranch(ctx, sqlc.CreateOfficeBranchParams{
			OrgID:        &orgRow.ID,
			Name:         officeName,
			Code:         &officeCode,
			Latitude:     floatToNumeric(lat, 7),
			Longitude:    floatToNumeric(lng, 7),
			RadiusMeters: radius,
			Address:      &address,
		})
		if err != nil {
			return fmt.Errorf("creating HQ branch: %w", err)
		}

		execDept, err := qtx.CreateDepartment(ctx, sqlc.CreateDepartmentParams{
			OrgID:    &orgRow.ID,
			BranchID: &hqRow.ID,
			Name:     "Executive Management",
			Code:     "EXEC",
		})
		if err != nil {
			return fmt.Errorf("creating executive department: %w", err)
		}

		defaultDepts := []struct{ name, code string }{
			{"Human Resources", "HR"},
			{"Product Engineering", "ENG"},
			{"Finance & Payroll", "FIN"},
		}
		for _, d := range defaultDepts {
			if _, err := qtx.CreateDepartment(ctx, sqlc.CreateDepartmentParams{
				OrgID:    &orgRow.ID,
				BranchID: &hqRow.ID,
				Name:     d.name,
				Code:     d.code,
			}); err != nil {
				return fmt.Errorf("creating default department %s: %w", d.code, err)
			}
		}

		designation := "Founder / Managing Director"
		empCode := orgCode + "-0001"
		adminRow, err := qtx.CreateAdminUser(ctx, sqlc.CreateAdminUserParams{
			OrgID:          &orgRow.ID,
			BranchID:       &hqRow.ID,
			EmployeeCode:   empCode,
			Name:           adminName,
			Email:          adminEmail,
			PasswordHash:   string(pwHashBytes),
			Phone:          trimOrNil(in.Phone),
			DepartmentID:   &execDept.ID,
			DepartmentName: &execDept.Name,
			Designation:    &designation,
			StartDate:      startDate,
		})
		if err != nil {
			return fmt.Errorf("creating organization admin user: %w", err)
		}

		orgIDStr := orgRow.ID.String()
		branchIDStr := hqRow.ID.String()
		deptIDStr := execDept.ID.String()

		accessToken, refreshToken, refreshExp, err := s.signer.SignPair(middleware.UserClaims{
			UserID:     adminRow.ID.String(),
			Email:      adminRow.Email,
			Role:       "org_admin",
			Name:       adminRow.Name,
			OrgID:      orgIDStr,
			BranchID:   branchIDStr,
			IsOrgAdmin: true,
		})
		if err != nil {
			return err
		}

		if _, err := qtx.CreateRefreshToken(ctx, sqlc.CreateRefreshTokenParams{
			UserID:    adminRow.ID,
			TokenHash: middleware.HashRefreshToken(refreshToken),
			ExpiresAt: refreshExp,
		}); err != nil {
			return fmt.Errorf("storing refresh token: %w", err)
		}

		result = RegisterOrgResult{
			Organization: RegisteredOrgSummaryDto{
				ID:       orgIDStr,
				Name:     orgRow.Name,
				Code:     orgRow.Code,
				Currency: orgRow.Currency,
			},
			User: UserProfileDto{
				ID:                 adminRow.ID.String(),
				OrgID:              &orgIDStr,
				IsOrgAdmin:         true,
				BranchID:           &branchIDStr,
				BranchName:         &hqRow.Name,
				EmployeeCode:       adminRow.EmployeeCode,
				Name:               adminRow.Name,
				Email:              adminRow.Email,
				Phone:              adminRow.Phone,
				Role:               "org_admin",
				RoleIDs:            []string{},
				DepartmentID:       &deptIDStr,
				DepartmentName:     execDept.Name,
				Designation:        designation,
				Permissions:        EncodePermissions([]string{"*"}),
				MustChangePassword: false,
				StartDate:          &startDateStr,
			},
			Tokens: TokenPairDto{
				AccessToken:  accessToken,
				RefreshToken: refreshToken,
				ExpiresIn:    middleware.AccessTokenTTLSeconds,
			},
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	return &result, nil
}

func (s *Service) Login(ctx context.Context, in LoginBody) (*LoginResult, error) {
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if email == "" || in.Password == "" {
		return nil, httpx.ValidationError("Email and password are required")
	}

	account, err := s.queries.GetUserByEmailForLogin(ctx, email)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.Unauthorized("Invalid email or password")
		}
		return nil, fmt.Errorf("querying account for login: %w", err)
	}

	if !account.Active {
		return nil, httpx.Forbidden("Account is deactivated. Please contact your HR administrator.")
	}

	if !verifyPassword(in.Password, account.PasswordHash, account.MustChangePassword) {
		return nil, httpx.Unauthorized("Invalid email or password")
	}

	effective, err := s.guard.ResolveEffectivePermissions(ctx, account.ID)
	if err != nil {
		return nil, err
	}

	isOrgAdmin := account.IsOrgAdmin || effective.IsOrgAdmin
	canonicalRole := NormalizeRole(account.Role, isOrgAdmin)

	var orgIDStr, branchIDStr string
	if account.OrgID != nil {
		orgIDStr = account.OrgID.String()
	}
	if account.BranchID != nil {
		branchIDStr = account.BranchID.String()
	}

	accessToken, refreshToken, refreshExp, err := s.signer.SignPair(middleware.UserClaims{
		UserID:     account.ID.String(),
		Email:      account.Email,
		Role:       canonicalRole,
		Name:       account.Name,
		OrgID:      orgIDStr,
		BranchID:   branchIDStr,
		IsOrgAdmin: isOrgAdmin,
	})
	if err != nil {
		return nil, err
	}

	if _, err := s.queries.CreateRefreshToken(ctx, sqlc.CreateRefreshTokenParams{
		UserID:    account.ID,
		TokenHash: middleware.HashRefreshToken(refreshToken),
		ExpiresAt: refreshExp,
	}); err != nil {
		return nil, fmt.Errorf("persisting login refresh token: %w", err)
	}

	deptName := derefOrDefault(account.DepartmentName, "General")
	designation := derefOrDefault(account.Designation, defaultDesignation(canonicalRole))

	profile := UserProfileDto{
		ID:                 account.ID.String(),
		OrgID:              uuidPtrToStringPtr(account.OrgID),
		IsOrgAdmin:         isOrgAdmin,
		BranchID:           uuidPtrToStringPtr(account.BranchID),
		BranchName:         account.BranchName,
		EmployeeCode:       account.EmployeeCode,
		Name:               account.Name,
		Email:              account.Email,
		Phone:              nonEmptyPtr(account.Phone),
		AvatarURL:          nonEmptyPtr(account.AvatarUrl),
		Role:               canonicalRole,
		RoleID:             effective.RoleID,
		RoleIDs:            effective.RoleIDs,
		DepartmentID:       uuidPtrToStringPtr(account.DepartmentID),
		DepartmentName:     deptName,
		Designation:        designation,
		Permissions:        EncodePermissions(effective.Permissions),
		MustChangePassword: account.MustChangePassword,
		StartDate:          dateToStringPtr(account.StartDate),
		ManagerID:          uuidPtrToStringPtr(account.ManagerID),
		ManagerName:        nonEmptyPtr(account.ManagerName),
		NRCNumber:          nonEmptyPtr(account.NrcNumber),
		SSBNumber:          nonEmptyPtr(account.SsbNumber),
		Gender:             nonEmptyPtr(account.Gender),
	}

	return &LoginResult{
		User: profile,
		Tokens: TokenPairDto{
			AccessToken:  accessToken,
			RefreshToken: refreshToken,
			ExpiresIn:    middleware.AccessTokenTTLSeconds,
		},
	}, nil
}

func (s *Service) Refresh(ctx context.Context, rawRefresh string) (*TokenPairDto, error) {
	rawRefresh = strings.TrimSpace(rawRefresh)
	if rawRefresh == "" {
		return nil, httpx.ValidationError("refreshToken is required")
	}

	if _, err := s.signer.VerifyRefresh(rawRefresh); err != nil {
		return nil, httpx.Unauthorized("Invalid or expired refresh token")
	}

	tokenHash := middleware.HashRefreshToken(rawRefresh)
	var pair TokenPairDto

	err := database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		stored, err := qtx.GetRefreshTokenByHashForUpdate(ctx, tokenHash)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return httpx.Unauthorized("Invalid or revoked refresh token")
			}
			return fmt.Errorf("locking refresh token row: %w", err)
		}

		if stored.IsRevoked || time.Now().After(stored.ExpiresAt) {
			return httpx.Unauthorized("Invalid or revoked refresh token")
		}
		if !stored.Active {
			return httpx.Forbidden("Account is deactivated")
		}

		canonicalRole := NormalizeRole(stored.Role, stored.IsOrgAdmin)
		var orgIDStr, branchIDStr string
		if stored.OrgID != nil {
			orgIDStr = stored.OrgID.String()
		}
		if stored.BranchID != nil {
			branchIDStr = stored.BranchID.String()
		}

		newAccess, newRefresh, nextExp, err := s.signer.SignPair(middleware.UserClaims{
			UserID:     stored.UserID.String(),
			Email:      stored.Email,
			Role:       canonicalRole,
			Name:       stored.Name,
			OrgID:      orgIDStr,
			BranchID:   branchIDStr,
			IsOrgAdmin: stored.IsOrgAdmin,
		})
		if err != nil {
			return err
		}

		if err := qtx.RotateRefreshToken(ctx, sqlc.RotateRefreshTokenParams{
			ID:        stored.ID,
			TokenHash: middleware.HashRefreshToken(newRefresh),
			ExpiresAt: nextExp,
		}); err != nil {
			return fmt.Errorf("rotating refresh token hash: %w", err)
		}

		pair = TokenPairDto{
			AccessToken:  newAccess,
			RefreshToken: newRefresh,
			ExpiresIn:    middleware.AccessTokenTTLSeconds,
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	return &pair, nil
}

func (s *Service) Logout(ctx context.Context, claims *middleware.UserClaims, body LogoutBody) (*LogoutResult, error) {
	revoked := false

	if body.RefreshToken != nil && strings.TrimSpace(*body.RefreshToken) != "" {
		hash := middleware.HashRefreshToken(strings.TrimSpace(*body.RefreshToken))
		if err := s.queries.RevokeRefreshTokenByHash(ctx, hash); err != nil {
			return nil, fmt.Errorf("revoking refresh token on logout: %w", err)
		}
		revoked = true
	}

	if body.RevokeAll && claims != nil && claims.UserID != "" {
		if uid, err := uuid.Parse(claims.UserID); err == nil {
			if err := s.queries.RevokeAllUserRefreshTokens(ctx, uid); err != nil {
				return nil, fmt.Errorf("revoking all user refresh tokens: %w", err)
			}
			revoked = true
		}
	}

	return &LogoutResult{Revoked: revoked}, nil
}

func (s *Service) ChangePassword(ctx context.Context, userID uuid.UUID, in ChangePasswordBody) (*ChangePasswordResult, error) {
	if len(in.NewPassword) < 8 {
		return nil, httpx.ValidationError("newPassword must be at least 8 characters")
	}

	existing, err := s.queries.GetUserPasswordByID(ctx, userID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("User not found")
		}
		return nil, fmt.Errorf("loading user password state: %w", err)
	}
	if !existing.Active {
		return nil, httpx.Forbidden("Account is deactivated")
	}

	if in.CurrentPassword != nil && *in.CurrentPassword != "" {
		if !verifyPassword(*in.CurrentPassword, existing.PasswordHash, existing.MustChangePassword) {
			return nil, httpx.BadRequest("INVALID_CURRENT_PASSWORD", "Current password is incorrect")
		}
	}

	hashBytes, err := bcrypt.GenerateFromPassword([]byte(in.NewPassword), bcrypt.DefaultCost)
	if err != nil {
		return nil, fmt.Errorf("hashing new password: %w", err)
	}

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if _, err := qtx.UpdateUserPassword(ctx, sqlc.UpdateUserPasswordParams{
			ID:           userID,
			PasswordHash: string(hashBytes),
		}); err != nil {
			return fmt.Errorf("updating user password: %w", err)
		}
		if err := qtx.RevokeAllUserRefreshTokens(ctx, userID); err != nil {
			return fmt.Errorf("revoking old refresh tokens after password change: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	return &ChangePasswordResult{Updated: true}, nil
}

func (s *Service) GetMe(ctx context.Context, userID uuid.UUID, view string) (*UserProfileDto, error) {
	isSession := strings.EqualFold(strings.TrimSpace(view), "session")

	g, gctx := errgroup.WithContext(ctx)
	var effective *middleware.EffectivePermissions

	g.Go(func() error {
		var err error
		effective, err = s.guard.ResolveEffectivePermissions(gctx, userID)
		return err
	})

	if isSession {
		var account sqlc.GetUserSessionByIDRow
		g.Go(func() error {
			var err error
			account, err = s.queries.GetUserSessionByID(gctx, userID)
			return err
		})
		if err := g.Wait(); err != nil {
			return nil, err
		}

		isOrgAdmin := account.IsOrgAdmin || effective.IsOrgAdmin
		canonicalRole := NormalizeRole(account.Role, isOrgAdmin)

		return &UserProfileDto{
			ID:                 account.ID.String(),
			OrgID:              uuidPtrToStringPtr(account.OrgID),
			IsOrgAdmin:         isOrgAdmin,
			BranchID:           uuidPtrToStringPtr(account.BranchID),
			BranchName:         account.BranchName,
			EmployeeCode:       account.EmployeeCode,
			Name:               account.Name,
			Email:              account.Email,
			AvatarURL:          nonEmptyPtr(account.AvatarUrl),
			Role:               canonicalRole,
			RoleID:             effective.RoleID,
			RoleIDs:            effective.RoleIDs,
			DepartmentID:       uuidPtrToStringPtr(account.DepartmentID),
			DepartmentName:     derefOrDefault(account.DepartmentName, "General"),
			Designation:        derefOrDefault(account.Designation, defaultDesignation(canonicalRole)),
			Permissions:        EncodePermissions(effective.Permissions),
			MustChangePassword: account.MustChangePassword,
			Gender:             nonEmptyPtr(account.Gender),
		}, nil
	}

	var user sqlc.GetUserFullProfileByIDRow
	g.Go(func() error {
		var err error
		user, err = s.queries.GetUserFullProfileByID(gctx, userID)
		return err
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}

	isOrgAdmin := user.IsOrgAdmin || effective.IsOrgAdmin
	canonicalRole := NormalizeRole(user.Role, isOrgAdmin)
	empStatus := user.EmploymentStatus
	var allowance *AllowanceBreakdown
	if len(user.AllowanceBreakdown) > 0 {
		var parsed AllowanceBreakdown
		if json.Unmarshal(user.AllowanceBreakdown, &parsed) == nil {
			allowance = &parsed
		}
	}
	baseSalary := user.BaseSalary
	allowances := user.Allowances

	return &UserProfileDto{
		ID:                           user.ID.String(),
		OrgID:                        uuidPtrToStringPtr(user.OrgID),
		IsOrgAdmin:                   isOrgAdmin,
		BranchID:                     uuidPtrToStringPtr(user.BranchID),
		BranchName:                   user.BranchName,
		EmployeeCode:                 user.EmployeeCode,
		Name:                         user.Name,
		Email:                        user.Email,
		Phone:                        nonEmptyPtr(user.Phone),
		AvatarURL:                    nonEmptyPtr(user.AvatarUrl),
		Role:                         canonicalRole,
		RoleID:                       effective.RoleID,
		RoleIDs:                      effective.RoleIDs,
		DepartmentID:                 uuidPtrToStringPtr(user.DepartmentID),
		DepartmentName:               derefOrDefault(user.DepartmentName, "General"),
		Designation:                  derefOrDefault(user.Designation, defaultDesignation(canonicalRole)),
		Permissions:                  EncodePermissions(effective.Permissions),
		MustChangePassword:           user.MustChangePassword,
		StartDate:                    dateToStringPtr(user.StartDate),
		ProbationEndDate:             dateToStringPtr(user.ProbationEndDate),
		EmploymentType:               nonEmptyPtr(user.EmploymentType),
		EmploymentStatus:             &empStatus,
		ManagerID:                    uuidPtrToStringPtr(user.ManagerID),
		ManagerName:                  nonEmptyPtr(user.ManagerName),
		NRCNumber:                    nonEmptyPtr(user.NrcNumber),
		SSBNumber:                    nonEmptyPtr(user.SsbNumber),
		DateOfBirth:                  dateToStringPtr(user.DateOfBirth),
		Gender:                       nonEmptyPtr(user.Gender),
		MaritalStatus:                nonEmptyPtr(user.MaritalStatus),
		PersonalEmail:                nonEmptyPtr(user.PersonalEmail),
		CurrentAddress:               nonEmptyPtr(user.CurrentAddress),
		EmergencyContactName:         nonEmptyPtr(user.EmergencyContactName),
		EmergencyContactRelationship: nonEmptyPtr(user.EmergencyContactRelationship),
		EmergencyContactPhone:        nonEmptyPtr(user.EmergencyContactPhone),
		BankName:                     nonEmptyPtr(user.BankName),
		BankAccountHolderName:        nonEmptyPtr(user.BankAccountHolderName),
		BankAccountNumber:            nonEmptyPtr(user.BankAccountNumber),
		BaseSalary:                   &baseSalary,
		Allowances:                   &allowances,
		AllowanceBreakdown:           allowance,
	}, nil
}

func (s *Service) UpdateMe(ctx context.Context, userID uuid.UUID, in UpdateMeBody) (*UpdatedSelfProfileDto, error) {
	if in.AvatarURL != nil {
		trimmed := strings.TrimSpace(*in.AvatarURL)
		if trimmed != "" &&
			!strings.HasPrefix(trimmed, "https://") &&
			!strings.HasPrefix(trimmed, "http://") &&
			!strings.HasPrefix(trimmed, "/") &&
			!strings.HasPrefix(trimmed, "data:image/") {
			return nil, httpx.ValidationError("avatarUrl must be an HTTPS URL, relative path, or data:image URI")
		}
	}

	updated, err := s.queries.UpdateSelfProfile(ctx, sqlc.UpdateSelfProfileParams{
		ID:             userID,
		SetPhone:       in.Phone != nil,
		Phone:          trimOrNil(in.Phone),
		SetAddress:     in.CurrentAddress != nil,
		CurrentAddress: trimOrNil(in.CurrentAddress),
		SetAvatar:      in.AvatarURL != nil,
		AvatarUrl:      trimOrNil(in.AvatarURL),
	})
	if err != nil {
		return nil, err
	}

	return &UpdatedSelfProfileDto{
		ID:             updated.ID.String(),
		Phone:          nonEmptyPtr(updated.Phone),
		CurrentAddress: nonEmptyPtr(updated.CurrentAddress),
		AvatarURL:      nonEmptyPtr(updated.AvatarUrl),
	}, nil
}

func verifyPassword(candidate, storedHash string, mustChange bool) bool {
	if mustChange && !strings.HasPrefix(storedHash, "$2") {
		return subtle.ConstantTimeCompare([]byte(candidate), []byte(storedHash)) == 1
	}
	return bcrypt.CompareHashAndPassword([]byte(storedHash), []byte(candidate)) == nil
}

func floatToNumeric(val float64, scale int32) pgtype.Numeric {
	var mult float64 = 1
	for range scale {
		mult *= 10
	}
	scaled := int64(val * mult)
	return pgtype.Numeric{
		Int:   big.NewInt(scaled),
		Exp:   -scale,
		Valid: true,
	}
}

func trimOrNil(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	if t == "" {
		return nil
	}
	return &t
}

func nonEmptyPtr(s *string) *string {
	return trimOrNil(s)
}

func derefOrDefault(s *string, fallback string) string {
	if s == nil || strings.TrimSpace(*s) == "" {
		return fallback
	}
	return strings.TrimSpace(*s)
}

func uuidPtrToStringPtr(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

func dateToStringPtr(d pgtype.Date) *string {
	if !d.Valid {
		return nil
	}
	s := d.Time.Format(timeutil.DateLayout)
	return &s
}

func defaultDesignation(role string) string {
	switch role {
	case "org_admin":
		return "Administrator"
	case "hr":
		return "HR Specialist"
	case "manager":
		return "Team Manager"
	case "payroll":
		return "Payroll Specialist"
	default:
		return "Staff"
	}
}
