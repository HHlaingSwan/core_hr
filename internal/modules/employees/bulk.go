package employees

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"golang.org/x/crypto/bcrypt"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/modules/auth"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

type preparedBulkUser struct {
	id                           uuid.UUID
	branchID                     uuid.UUID
	deptID                       uuid.UUID
	deptName                     string
	shiftID                      uuid.UUID
	code                         string
	name                         string
	email                        string
	tempPassword                 string
	passwordHash                 string
	phone                        *string
	role                         string
	designation                  string
	managerID                    *uuid.UUID
	managerName                  *string
	employmentType               string
	startDate                    pgtype.Date
	probationEndDate             pgtype.Date
	dateOfBirth                  pgtype.Date
	gender                       *string
	maritalStatus                *string
	personalEmail                *string
	currentAddress               *string
	emergencyContactName         *string
	emergencyContactRelationship *string
	emergencyContactPhone        *string
	nrcNumber                    *string
	bankName                     *string
	bankAccountHolderName        *string
	bankAccountNumber            *string
	baseSalary                   pgtype.Numeric
	allowances                   pgtype.Numeric
	allowanceBreakdown           []byte
}

// BulkImport validates up to 500 employee rows, hashes distinct cryptographic temporary passwords
// in parallel, and streams batch inserts into PostgreSQL via pgx.CopyFrom inside a single transaction.
func (s *Service) BulkImport(ctx context.Context, orgID uuid.UUID, rows []BulkImportEmployeeRow) (*BulkImportResultDto, error) {
	if len(rows) == 0 {
		return nil, httpx.ValidationError("employees array cannot be empty")
	}
	if len(rows) > 500 {
		return nil, httpx.ValidationError("Maximum 500 employees per bulk import batch")
	}

	candidateEmails := make([]string, 0, len(rows))
	candidateCodes := make([]string, 0, len(rows))
	for _, r := range rows {
		if e := strings.ToLower(strings.TrimSpace(r.Email)); e != "" {
			candidateEmails = append(candidateEmails, e)
		}
		if r.EmployeeCode != nil {
			if c := strings.ToLower(strings.TrimSpace(*r.EmployeeCode)); c != "" {
				candidateCodes = append(candidateCodes, c)
			}
		}
	}

	g, gctx := errgroup.WithContext(ctx)
	var (
		seatStatus    sqlc.GetOrgEmployeeSeatStatusRow
		orgDepts      []sqlc.ListDepartmentsByOrgRow
		orgBranches   []sqlc.ListBranchesByOrgRow
		orgShifts     []sqlc.ListOrgShiftsForLookupRow
		orgIdentities []sqlc.ListExistingOrgIdentitiesRow
		collisions    []sqlc.ListGlobalIdentityCollisionsRow
		orgPolicies   []sqlc.ListOrgLeavePoliciesSimpleRow
	)

	g.Go(func() error {
		var err error
		seatStatus, err = s.queries.GetOrgEmployeeSeatStatus(gctx, orgID)
		return err
	})
	g.Go(func() error {
		var err error
		orgDepts, err = s.queries.ListDepartmentsByOrg(gctx, &orgID)
		return err
	})
	g.Go(func() error {
		var err error
		orgBranches, err = s.queries.ListBranchesByOrg(gctx, sqlc.ListBranchesByOrgParams{
			OrgID:           &orgID,
			IncludeInactive: false,
		})
		return err
	})
	g.Go(func() error {
		var err error
		orgShifts, err = s.queries.ListOrgShiftsForLookup(gctx, &orgID)
		return err
	})
	g.Go(func() error {
		var err error
		orgIdentities, err = s.queries.ListExistingOrgIdentities(gctx, &orgID)
		return err
	})
	g.Go(func() error {
		if len(candidateEmails) == 0 && len(candidateCodes) == 0 {
			return nil
		}
		var err error
		collisions, err = s.queries.ListGlobalIdentityCollisions(gctx, sqlc.ListGlobalIdentityCollisionsParams{
			Emails: candidateEmails,
			Codes:  candidateCodes,
		})
		return err
	})
	g.Go(func() error {
		var err error
		orgPolicies, err = s.queries.ListOrgLeavePoliciesSimple(gctx, orgID)
		return err
	})

	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("loading bulk import reference data: %w", err)
	}

	deptByName := make(map[string]sqlc.ListDepartmentsByOrgRow, len(orgDepts))
	for _, d := range orgDepts {
		deptByName[strings.ToLower(strings.TrimSpace(d.Name))] = d
	}

	branchByName := make(map[string]sqlc.ListBranchesByOrgRow, len(orgBranches))
	for _, b := range orgBranches {
		branchByName[strings.ToLower(strings.TrimSpace(b.Name))] = b
	}

	shiftByName := make(map[string]sqlc.ListOrgShiftsForLookupRow, len(orgShifts))
	var defaultShift *sqlc.ListOrgShiftsForLookupRow
	for i := range orgShifts {
		sh := orgShifts[i]
		shiftByName[strings.ToLower(strings.TrimSpace(sh.Name))] = sh
		if defaultShift == nil || sh.IsDefault {
			shCopy := sh
			defaultShift = &shCopy
		}
	}

	usedEmails := make(map[string]struct{}, len(orgIdentities)+len(collisions)+len(rows))
	usedCodes := make(map[string]struct{}, len(orgIdentities)+len(collisions)+len(rows))
	type mgrRef struct {
		id   uuid.UUID
		name string
	}
	mgrByEmail := make(map[string]mgrRef, len(orgIdentities)+len(rows))
	mgrByCode := make(map[string]mgrRef, len(orgIdentities)+len(rows))

	for _, u := range orgIdentities {
		usedEmails[u.LowerEmail] = struct{}{}
		usedCodes[u.LowerCode] = struct{}{}
		mgrByEmail[u.LowerEmail] = mgrRef{id: u.ID, name: u.Name}
		mgrByCode[u.LowerCode] = mgrRef{id: u.ID, name: u.Name}
	}
	for _, c := range collisions {
		usedEmails[c.LowerEmail] = struct{}{}
		usedCodes[c.LowerCode] = struct{}{}
	}

	remainingSeats := int(seatStatus.MaxEmployees - seatStatus.ActiveEmployees)
	skipped := make([]BulkImportSkippedDto, 0)
	prepared := make([]preparedBulkUser, 0, len(rows))
	now := s.clock.Now()

	for i, row := range rows {
		rowNum := i + 1
		cleanName := strings.TrimSpace(row.Name)
		cleanEmail := strings.ToLower(strings.TrimSpace(row.Email))
		var emailPtr *string
		if cleanEmail != "" {
			e := cleanEmail
			emailPtr = &e
		}

		if cleanName == "" || cleanEmail == "" {
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: "Missing required name or email"})
			continue
		}
		if len(prepared) >= remainingSeats {
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: fmt.Sprintf("Organization plan seat limit (%d) reached", seatStatus.MaxEmployees)})
			continue
		}
		if _, dup := usedEmails[cleanEmail]; dup {
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: "Duplicate email already exists"})
			continue
		}

		var branch sqlc.ListBranchesByOrgRow
		var hasBranch bool
		if row.BranchName != nil && strings.TrimSpace(*row.BranchName) != "" {
			branch, hasBranch = branchByName[strings.ToLower(strings.TrimSpace(*row.BranchName))]
		}
		if !hasBranch {
			reason := "Missing required branchName (Office)"
			if row.BranchName != nil && strings.TrimSpace(*row.BranchName) != "" {
				reason = fmt.Sprintf("Office %q not found", strings.TrimSpace(*row.BranchName))
			}
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: reason})
			continue
		}

		var dept sqlc.ListDepartmentsByOrgRow
		var hasDept bool
		if row.DepartmentName != nil && strings.TrimSpace(*row.DepartmentName) != "" {
			dept, hasDept = deptByName[strings.ToLower(strings.TrimSpace(*row.DepartmentName))]
		}
		if !hasDept {
			reason := "Missing required departmentName (Department)"
			if row.DepartmentName != nil && strings.TrimSpace(*row.DepartmentName) != "" {
				reason = fmt.Sprintf("Department %q not found", strings.TrimSpace(*row.DepartmentName))
			}
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: reason})
			continue
		}

		var shift *sqlc.ListOrgShiftsForLookupRow
		if row.ShiftName != nil && strings.TrimSpace(*row.ShiftName) != "" {
			if found, ok := shiftByName[strings.ToLower(strings.TrimSpace(*row.ShiftName))]; ok {
				fCopy := found
				shift = &fCopy
			}
		} else {
			shift = defaultShift
		}
		if shift == nil {
			reason := "No shift available for organization"
			if row.ShiftName != nil && strings.TrimSpace(*row.ShiftName) != "" {
				reason = fmt.Sprintf("Shift %q not found", strings.TrimSpace(*row.ShiftName))
			}
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: reason})
			continue
		}

		rawRole := "employee"
		if row.Role != nil && strings.TrimSpace(*row.Role) != "" {
			validatedRole, roleErr := sanitizeAssignableBaseRole(*row.Role)
			if roleErr != nil {
				skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: "Invalid or privileged role value"})
				continue
			}
			rawRole = validatedRole
		}

		startDatePg, dateErr := parseOptionalDate(row.StartDate, now)
		if dateErr != nil {
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: "Invalid startDate (expected YYYY-MM-DD)"})
			continue
		}
		probDatePg, probErr := parseNullableDate(row.ProbationEndDate)
		if probErr != nil {
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: "Invalid probationEndDate (expected YYYY-MM-DD)"})
			continue
		}
		dobPg, dobErr := parseNullableDate(row.DateOfBirth)
		if dobErr != nil {
			skipped = append(skipped, BulkImportSkippedDto{Row: rowNum, Email: emailPtr, Reason: "Invalid dateOfBirth (expected YYYY-MM-DD)"})
			continue
		}

		code := ""
		if row.EmployeeCode != nil {
			code = strings.TrimSpace(*row.EmployeeCode)
		}
		for code == "" {
			code = randomEmpCode()
			if _, taken := usedCodes[strings.ToLower(code)]; taken {
				code = ""
			}
		}
		if _, taken := usedCodes[strings.ToLower(code)]; taken {
			for {
				candidate := randomEmpCode()
				if _, exists := usedCodes[strings.ToLower(candidate)]; !exists {
					code = candidate
					break
				}
			}
		}

		tempPw, pwErr := generateTempPassword()
		if pwErr != nil {
			return nil, pwErr
		}

		var mgrID *uuid.UUID
		var mgrName *string
		if row.ManagerEmail != nil && strings.TrimSpace(*row.ManagerEmail) != "" {
			if m, ok := mgrByEmail[strings.ToLower(strings.TrimSpace(*row.ManagerEmail))]; ok {
				idCopy := m.id
				nameCopy := m.name
				mgrID = &idCopy
				mgrName = &nameCopy
			}
		} else if row.ManagerCode != nil && strings.TrimSpace(*row.ManagerCode) != "" {
			if m, ok := mgrByCode[strings.ToLower(strings.TrimSpace(*row.ManagerCode))]; ok {
				idCopy := m.id
				nameCopy := m.name
				mgrID = &idCopy
				mgrName = &nameCopy
			}
		}

		desig := defaultDesignationForRole(rawRole)
		if row.Designation != nil && strings.TrimSpace(*row.Designation) != "" {
			desig = strings.TrimSpace(*row.Designation)
		}
		empType := "Full-time"
		if row.EmploymentType != nil && strings.TrimSpace(*row.EmploymentType) != "" {
			empType = strings.TrimSpace(*row.EmploymentType)
		}

		baseSal := 0.0
		if row.BaseSalary != nil && *row.BaseSalary > 0 {
			baseSal = *row.BaseSalary
		}
		bd := auth.AllowanceBreakdown{}
		if row.TransportAllowance != nil && *row.TransportAllowance > 0 {
			bd.Transport = *row.TransportAllowance
		}
		if row.MealAllowance != nil && *row.MealAllowance > 0 {
			bd.Meal = *row.MealAllowance
		}
		if row.OtherAllowance != nil && *row.OtherAllowance > 0 {
			bd.Other = *row.OtherAllowance
		}
		totalAllow := bd.Transport + bd.Meal + bd.Other
		bdBytes, _ := json.Marshal(bd)

		newID := uuid.New()
		usedEmails[cleanEmail] = struct{}{}
		usedCodes[strings.ToLower(code)] = struct{}{}
		mgrByEmail[cleanEmail] = mgrRef{id: newID, name: cleanName}
		mgrByCode[strings.ToLower(code)] = mgrRef{id: newID, name: cleanName}

		prepared = append(prepared, preparedBulkUser{
			id:                           newID,
			branchID:                     branch.ID,
			deptID:                       dept.ID,
			deptName:                     dept.Name,
			shiftID:                      shift.ID,
			code:                         code,
			name:                         cleanName,
			email:                        cleanEmail,
			tempPassword:                 tempPw,
			phone:                        trimPtr(row.Phone),
			role:                         rawRole,
			designation:                  desig,
			managerID:                    mgrID,
			managerName:                  mgrName,
			employmentType:               empType,
			startDate:                    startDatePg,
			probationEndDate:             probDatePg,
			dateOfBirth:                  dobPg,
			gender:                       trimPtr(row.Gender),
			maritalStatus:                trimPtr(row.MaritalStatus),
			personalEmail:                trimPtr(row.PersonalEmail),
			currentAddress:               trimPtr(row.CurrentAddress),
			emergencyContactName:         trimPtr(row.EmergencyContactName),
			emergencyContactRelationship: trimPtr(row.EmergencyContactRelationship),
			emergencyContactPhone:        trimPtr(row.EmergencyContactPhone),
			nrcNumber:                    trimPtr(row.NRCNumber),
			bankName:                     trimPtr(row.BankName),
			bankAccountHolderName:        trimPtr(row.BankAccountHolderName),
			bankAccountNumber:            trimPtr(row.BankAccountNumber),
			baseSalary:                   floatToNumeric(baseSal, 2),
			allowances:                   floatToNumeric(totalAllow, 2),
			allowanceBreakdown:           bdBytes,
		})
	}

	if len(prepared) == 0 {
		return &BulkImportResultDto{
			CreatedCount: 0,
			SkippedCount: len(skipped),
			Skipped:      skipped,
			Credentials:  []BulkImportCredentialDto{},
		}, nil
	}

	// Parallel bcrypt hashing bounded to 8 workers so 500 imports complete rapidly without CPU starvation.
	hashGroup, _ := errgroup.WithContext(ctx)
	hashGroup.SetLimit(8)
	for idx := range prepared {
		i := idx
		hashGroup.Go(func() error {
			hashed, err := bcrypt.GenerateFromPassword([]byte(prepared[i].tempPassword), bcrypt.DefaultCost)
			if err != nil {
				return err
			}
			prepared[i].passwordHash = string(hashed)
			return nil
		})
	}
	if err := hashGroup.Wait(); err != nil {
		return nil, fmt.Errorf("hashing bulk employee passwords: %w", err)
	}

	entitlements := resolveInitialLeaveEntitlements(orgPolicies)
	year := int32(now.Year())
	tsNow := time.Now().UTC()

	userCopyRows := make([][]any, 0, len(prepared))
	balanceCopyRows := make([][]any, 0, len(prepared)*len(entitlements))
	shiftCopyRows := make([][]any, 0, len(prepared))
	zeroNumeric := floatToNumeric(0, 2)

	for _, u := range prepared {
		userCopyRows = append(userCopyRows, []any{
			u.id,
			orgID,
			false,
			u.branchID,
			u.code,
			u.name,
			u.email,
			u.passwordHash,
			u.phone,
			u.role,
			u.deptID,
			u.deptName,
			u.designation,
			u.managerID,
			u.managerName,
			u.employmentType,
			"active",
			u.startDate,
			u.probationEndDate,
			u.dateOfBirth,
			u.gender,
			u.maritalStatus,
			u.personalEmail,
			u.currentAddress,
			u.emergencyContactName,
			u.emergencyContactRelationship,
			u.emergencyContactPhone,
			u.nrcNumber,
			u.bankName,
			u.bankAccountHolderName,
			u.bankAccountNumber,
			u.baseSalary,
			u.allowances,
			u.allowanceBreakdown,
			true,
			true,
			int32(1),
			tsNow,
			tsNow,
		})

		for _, ent := range entitlements {
			balanceCopyRows = append(balanceCopyRows, []any{
				uuid.New(),
				orgID,
				u.id,
				ent.leaveType,
				year,
				floatToNumeric(ent.days, 2),
				zeroNumeric,
				zeroNumeric,
				zeroNumeric,
				int32(1),
				tsNow,
			})
		}

		shiftCopyRows = append(shiftCopyRows, []any{
			uuid.New(),
			u.id,
			u.shiftID,
			u.startDate,
		})
	}

	err := database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.CopyFrom(
			ctx,
			pgx.Identifier{"users"},
			[]string{
				"id", "org_id", "is_org_admin", "branch_id", "employee_code",
				"name", "email", "password_hash", "phone", "role",
				"department_id", "department_name", "designation", "manager_id", "manager_name",
				"employment_type", "employment_status", "start_date", "probation_end_date", "date_of_birth",
				"gender", "marital_status", "personal_email", "current_address",
				"emergency_contact_name", "emergency_contact_relationship", "emergency_contact_phone",
				"nrc_number", "bank_name", "bank_account_holder_name", "bank_account_number",
				"base_salary", "allowances", "allowance_breakdown",
				"active", "must_change_password", "version", "created_at", "updated_at",
			},
			pgx.CopyFromRows(userCopyRows),
		); err != nil {
			return fmt.Errorf("pgx CopyFrom users: %w", err)
		}

		if len(balanceCopyRows) > 0 {
			if _, err := tx.CopyFrom(
				ctx,
				pgx.Identifier{"leave_balances"},
				[]string{
					"id", "org_id", "user_id", "leave_type", "year",
					"allocated_days", "used_days", "pending_days", "carried_over_days",
					"version", "updated_at",
				},
				pgx.CopyFromRows(balanceCopyRows),
			); err != nil {
				return fmt.Errorf("pgx CopyFrom leave_balances: %w", err)
			}
		}

		if _, err := tx.CopyFrom(
			ctx,
			pgx.Identifier{"shift_assignments"},
			[]string{"id", "user_id", "shift_id", "effective_from"},
			pgx.CopyFromRows(shiftCopyRows),
		); err != nil {
			return fmt.Errorf("pgx CopyFrom shift_assignments: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	s.invalidateOrgAndUser(ctx, orgID, "")

	creds := make([]BulkImportCredentialDto, 0, len(prepared))
	for _, u := range prepared {
		creds = append(creds, BulkImportCredentialDto{
			Name:              u.name,
			Email:             u.email,
			EmployeeCode:      u.code,
			TemporaryPassword: u.tempPassword,
		})
	}

	return &BulkImportResultDto{
		CreatedCount: len(creds),
		SkippedCount: len(skipped),
		Skipped:      skipped,
		Credentials:  creds,
	}, nil
}

func randomEmpCode() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	n := 10000 + (binary.BigEndian.Uint32(b[:]) % 90000)
	return fmt.Sprintf("EMP-%d", n)
}
