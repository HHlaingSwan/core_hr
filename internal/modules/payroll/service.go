package payroll

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

var monthPattern = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)

type Service struct {
	pool  *pgxpool.Pool
	clock *timeutil.Clock
}

func NewService(pool *pgxpool.Pool, clock *timeutil.Clock) *Service {
	return &Service{pool: pool, clock: clock}
}

func clampFloat(v *float64, fallback, minVal, maxVal float64) float64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) {
		return fallback
	}
	return max(minVal, min(maxVal, *v))
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func maskAccountNumber(raw *string) *string {
	if raw == nil {
		return nil
	}
	s := strings.TrimSpace(*raw)
	if s == "" {
		return nil
	}
	if len(s) <= 4 {
		masked := "•••• " + s
		return &masked
	}
	masked := "•••• •••• •••• " + s[len(s)-4:]
	return &masked
}

func maskTaxNumber(raw *string) *string {
	if raw == nil {
		return nil
	}
	s := strings.TrimSpace(*raw)
	if s == "" {
		return nil
	}
	if len(s) <= 4 {
		return &s
	}
	masked := s[:2] + "-••••-" + s[len(s)-2:]
	return &masked
}

func formatMonthName(year, month int) string {
	t := time.Date(year, time.Month(month), 1, 0, 0, 0, 0, time.UTC)
	return t.Format("January 2006")
}

func parseMonthWindow(rawMonth string, clock *timeutil.Clock) (monthStr string, yearNum int, monthNum int, startDate string, endDate string, lastDay int, err error) {
	today := clock.TodayISO()
	monthStr = strings.TrimSpace(rawMonth)
	if monthStr == "" {
		monthStr = today[:7]
	}
	if !monthPattern.MatchString(monthStr) {
		return "", 0, 0, "", "", 0, httpx.ValidationError("month must be formatted as YYYY-MM")
	}
	yearNum, _ = strconv.Atoi(monthStr[:4])
	monthNum, _ = strconv.Atoi(monthStr[5:7])
	lastDay = time.Date(yearNum, time.Month(monthNum)+1, 0, 0, 0, 0, 0, time.UTC).Day()
	startDate = fmt.Sprintf("%s-01", monthStr)
	endDate = fmt.Sprintf("%s-%02d", monthStr, lastDay)
	return monthStr, yearNum, monthNum, startDate, endDate, lastDay, nil
}

type empRow struct {
	id                uuid.UUID
	employeeCode      string
	name              string
	email             string
	branchID          *uuid.UUID
	departmentID      *uuid.UUID
	departmentName    string
	designation       string
	baseSalary        float64
	allowances        float64
	bankName          *string
	bankAccountNumber *string
	taxNumber         *string
}

type shiftInfo struct {
	name        string
	workingDays []string
	isDefault   bool
}

type attRow struct {
	status           string
	approvalStatus   string
	workMinutes      int
	lateMinutes      int
	undertimeMinutes int
	overtimeMinutes  int
}

type leaveSpan struct {
	leaveType string
	startDate string
	endDate   string
	isHalfDay bool
}

type otEntry struct {
	hours          float64
	rateMultiplier float64
}

func (s *Service) PreviewRun(ctx context.Context, caller *middleware.CallerIdentity, body *PreviewPayrollRunBody) (*PayrollPreviewDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin {
		return nil, httpx.Forbidden("Standard Employee accounts cannot run organization payroll previews")
	}

	monthStr, yearNum, monthNum, startDate, endDate, lastDay, err := parseMonthWindow(body.Month, s.clock)
	if err != nil {
		return nil, err
	}

	cfg := PayrollCalcConfigDto{
		TaxRatePct:         clampFloat(body.TaxRatePct, 0, 0, 50),
		SsbEmployeeRatePct: clampFloat(body.SsbEmployeeRatePct, 2, 0, 20),
		SsbEmployerRatePct: clampFloat(body.SsbEmployerRatePct, 3, 0, 20),
		SsbCap:             clampFloat(body.SsbCap, 300000, 0, 100000000),
	}

	var branchFilter *uuid.UUID
	if b := strings.TrimSpace(body.BranchID); b != "" {
		parsed, parseErr := uuid.Parse(b)
		if parseErr != nil {
			return nil, httpx.ValidationError("Invalid branchId UUID")
		}
		branchFilter = &parsed
	}
	var deptFilter *uuid.UUID
	if d := strings.TrimSpace(body.DepartmentID); d != "" {
		parsed, parseErr := uuid.Parse(d)
		if parseErr != nil {
			return nil, httpx.ValidationError("Invalid departmentId UUID")
		}
		deptFilter = &parsed
	}

	currency := "MMK"
	_ = s.pool.QueryRow(ctx, `SELECT COALESCE(currency, 'MMK') FROM organizations WHERE id = $1`, orgID).Scan(&currency)

	// 1. Load active non-org-admin employees
	empArgs := []any{orgID}
	empWhere := []string{"org_id = $1", "active = true", "is_org_admin = false"}
	if branchFilter != nil {
		empArgs = append(empArgs, *branchFilter)
		empWhere = append(empWhere, fmt.Sprintf("branch_id = $%d", len(empArgs)))
	}
	if deptFilter != nil {
		empArgs = append(empArgs, *deptFilter)
		empWhere = append(empWhere, fmt.Sprintf("department_id = $%d", len(empArgs)))
	}
	if search := strings.ToLower(strings.TrimSpace(body.Search)); search != "" {
		empArgs = append(empArgs, "%"+search+"%")
		idx := len(empArgs)
		empWhere = append(empWhere, fmt.Sprintf("(LOWER(name) LIKE $%d OR LOWER(employee_code) LIKE $%d OR LOWER(COALESCE(department_name, '')) LIKE $%d)", idx, idx, idx))
	}

	empRows, err := s.pool.Query(ctx, fmt.Sprintf(`
		SELECT
			id,
			employee_code,
			name,
			email,
			branch_id,
			department_id,
			COALESCE(department_name, 'General'),
			COALESCE(designation, 'Staff'),
			COALESCE(base_salary, 0)::float8,
			COALESCE(allowances, 0)::float8,
			bank_name,
			bank_account_number,
			tax_number
		FROM users
		WHERE %s
		ORDER BY employee_code ASC`, strings.Join(empWhere, " AND ")), empArgs...)
	if err != nil {
		return nil, fmt.Errorf("querying payroll employees: %w", err)
	}
	defer empRows.Close()

	var employees []empRow
	empIDs := make([]uuid.UUID, 0, 64)
	for empRows.Next() {
		var e empRow
		if err := empRows.Scan(
			&e.id, &e.employeeCode, &e.name, &e.email, &e.branchID, &e.departmentID,
			&e.departmentName, &e.designation, &e.baseSalary, &e.allowances,
			&e.bankName, &e.bankAccountNumber, &e.taxNumber,
		); err != nil {
			return nil, fmt.Errorf("scanning payroll employee: %w", err)
		}
		employees = append(employees, e)
		empIDs = append(empIDs, e.id)
	}
	if err := empRows.Err(); err != nil {
		return nil, fmt.Errorf("iterating payroll employees: %w", err)
	}

	// 2. Load branches
	branchMap := make(map[uuid.UUID]string)
	bRows, err := s.pool.Query(ctx, `SELECT id, name FROM office_locations WHERE org_id = $1`, orgID)
	if err != nil {
		return nil, fmt.Errorf("querying branches: %w", err)
	}
	defer bRows.Close()
	for bRows.Next() {
		var id uuid.UUID
		var name string
		if err := bRows.Scan(&id, &name); err == nil {
			branchMap[id] = name
		}
	}

	// 3. Load shifts & effective assignments
	shiftMap := make(map[uuid.UUID]shiftInfo)
	defaultShift := shiftInfo{
		name:        "Standard Shift",
		workingDays: []string{"mon", "tue", "wed", "thu", "fri"},
	}
	hasDefault := false
	sRows, err := s.pool.Query(ctx, `SELECT id, name, working_days, is_default FROM shifts WHERE org_id = $1`, orgID)
	if err != nil {
		return nil, fmt.Errorf("querying shifts: %w", err)
	}
	defer sRows.Close()
	for sRows.Next() {
		var id uuid.UUID
		var si shiftInfo
		if err := sRows.Scan(&id, &si.name, &si.workingDays, &si.isDefault); err == nil {
			shiftMap[id] = si
			if si.isDefault || !hasDefault {
				defaultShift = si
				hasDefault = true
			}
		}
	}

	userShift := make(map[uuid.UUID]shiftInfo)
	if len(empIDs) > 0 {
		saRows, err := s.pool.Query(ctx, `
			SELECT DISTINCT ON (user_id) user_id, shift_id
			FROM shift_assignments
			WHERE user_id = ANY($1::uuid[]) AND effective_from <= $2::date
			ORDER BY user_id, effective_from DESC`, empIDs, endDate)
		if err != nil {
			return nil, fmt.Errorf("querying shift assignments: %w", err)
		}
		defer saRows.Close()
		for saRows.Next() {
			var uid, sid uuid.UUID
			if err := saRows.Scan(&uid, &sid); err == nil {
				if found, ok := shiftMap[sid]; ok {
					userShift[uid] = found
				}
			}
		}
	}

	// 4. Load monthly attendance records
	recordsByUser := make(map[uuid.UUID]map[string]attRow)
	arRows, err := s.pool.Query(ctx, `
		SELECT user_id, date::text, status, approval_status,
		       COALESCE(work_minutes, 0), COALESCE(late_minutes, 0),
		       COALESCE(undertime_minutes, 0), COALESCE(overtime_minutes, 0)
		FROM attendance_records
		WHERE org_id = $1 AND date >= $2::date AND date <= $3::date`,
		orgID, startDate, endDate)
	if err != nil {
		return nil, fmt.Errorf("querying monthly attendance records: %w", err)
	}
	defer arRows.Close()
	for arRows.Next() {
		var uid uuid.UUID
		var dt string
		var ar attRow
		if err := arRows.Scan(&uid, &dt, &ar.status, &ar.approvalStatus, &ar.workMinutes, &ar.lateMinutes, &ar.undertimeMinutes, &ar.overtimeMinutes); err == nil {
			m := recordsByUser[uid]
			if m == nil {
				m = make(map[string]attRow)
				recordsByUser[uid] = m
			}
			m[dt] = ar
		}
	}

	// 5. Load approved leaves overlapping month
	leavesByUser := make(map[uuid.UUID][]leaveSpan)
	lvRows, err := s.pool.Query(ctx, `
		SELECT user_id, leave_type, start_date::text, end_date::text, is_half_day
		FROM leave_requests
		WHERE org_id = $1
		  AND status IN ('approved', 'sent_payroll', 'completed')
		  AND start_date <= $3::date
		  AND end_date >= $2::date`,
		orgID, startDate, endDate)
	if err != nil {
		return nil, fmt.Errorf("querying monthly leaves: %w", err)
	}
	defer lvRows.Close()
	for lvRows.Next() {
		var uid uuid.UUID
		var ls leaveSpan
		if err := lvRows.Scan(&uid, &ls.leaveType, &ls.startDate, &ls.endDate, &ls.isHalfDay); err == nil {
			leavesByUser[uid] = append(leavesByUser[uid], ls)
		}
	}

	// 6. Load public holidays
	type holidayRow struct {
		branchID *uuid.UUID
		date     string
	}
	var holidays []holidayRow
	hRows, err := s.pool.Query(ctx, `
		SELECT branch_id, date::text
		FROM public_holidays
		WHERE org_id = $1 AND date >= $2::date AND date <= $3::date`,
		orgID, startDate, endDate)
	if err != nil {
		return nil, fmt.Errorf("querying public holidays: %w", err)
	}
	defer hRows.Close()
	for hRows.Next() {
		var h holidayRow
		if err := hRows.Scan(&h.branchID, &h.date); err == nil {
			holidays = append(holidays, h)
		}
	}

	// 7. Load approved overtime records
	otByUser := make(map[uuid.UUID][]otEntry)
	otRows, err := s.pool.Query(ctx, `
		SELECT user_id, hours::float8, rate_multiplier::float8
		FROM overtime_records
		WHERE org_id = $1
		  AND status IN ('approved', 'payroll_ready', 'paid')
		  AND date >= $2::date AND date <= $3::date`,
		orgID, startDate, endDate)
	if err != nil {
		return nil, fmt.Errorf("querying overtime records: %w", err)
	}
	defer otRows.Close()
	for otRows.Next() {
		var uid uuid.UUID
		var oe otEntry
		if err := otRows.Scan(&uid, &oe.hours, &oe.rateMultiplier); err == nil {
			otByUser[uid] = append(otByUser[uid], oe)
		}
	}

	// 8. Load approved/reimbursed expense claims
	claimsByUser := make(map[uuid.UUID]float64)
	clRows, err := s.pool.Query(ctx, `
		SELECT user_id, COALESCE(SUM(amount), 0)::float8
		FROM expense_claims
		WHERE org_id = $1
		  AND status IN ('Approved', 'Reimbursed')
		  AND expense_date >= $2::date AND expense_date <= $3::date
		GROUP BY user_id`,
		orgID, startDate, endDate)
	if err != nil {
		return nil, fmt.Errorf("querying approved claims for payroll: %w", err)
	}
	defer clRows.Close()
	for clRows.Next() {
		var uid uuid.UUID
		var sum float64
		if err := clRows.Scan(&uid, &sum); err == nil {
			claimsByUser[uid] = sum
		}
	}

	// 9. Load active employee loans
	loansByUser := make(map[uuid.UUID]float64)
	lnRows, err := s.pool.Query(ctx, `
		SELECT user_id, monthly_installment::float8, remaining_balance::float8
		FROM employee_loans
		WHERE org_id = $1 AND status = 'Active'`, orgID)
	if err != nil {
		return nil, fmt.Errorf("querying active loans for payroll: %w", err)
	}
	defer lnRows.Close()
	for lnRows.Next() {
		var uid uuid.UUID
		var inst, rem float64
		if err := lnRows.Scan(&uid, &inst, &rem); err == nil {
			due := min(rem, inst)
			if due > 0 {
				loansByUser[uid] += due
			}
		}
	}

	// Precompute calendar dates for the target month
	dowKeys := [7]string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}
	type calDay struct {
		date string
		dow  string
	}
	monthDates := make([]calDay, 0, lastDay)
	for d := 1; d <= lastDay; d++ {
		dt := time.Date(yearNum, time.Month(monthNum), d, 0, 0, 0, 0, time.UTC)
		monthDates = append(monthDates, calDay{
			date: fmt.Sprintf("%s-%02d", monthStr, d),
			dow:  dowKeys[dt.Weekday()],
		})
	}
	todayStr := s.clock.TodayISO()

	totals := PayrollTotalsDto{EmployeeCount: len(employees)}
	empPreviews := make([]PayrollEmployeePreviewDto, 0, len(employees))

	for _, emp := range employees {
		si, ok := userShift[emp.id]
		if !ok {
			si = defaultShift
		}
		wDays := si.workingDays
		if len(wDays) == 0 {
			wDays = []string{"mon", "tue", "wed", "thu", "fri"}
		}
		workDaySet := make(map[string]bool, len(wDays))
		for _, wd := range wDays {
			workDaySet[strings.ToLower(strings.TrimSpace(wd))] = true
		}

		empHolidays := make(map[string]bool)
		for _, h := range holidays {
			if h.branchID == nil || (emp.branchID != nil && *h.branchID == *emp.branchID) {
				empHolidays[h.date] = true
			}
		}

		empRecs := recordsByUser[emp.id]
		empLeaves := leavesByUser[emp.id]

		var stats PayrollAttendanceStatsDto
		var totalWorkMin, attOtMin int

		for _, cd := range monthDates {
			isHol := empHolidays[cd.date]
			isSched := workDaySet[cd.dow] && !isHol
			if isSched {
				stats.WorkingDaysInMonth++
			}

			rec, hasRec := empRecs[cd.date]
			var matchLeave *leaveSpan
			for i := range empLeaves {
				if empLeaves[i].startDate <= cd.date && empLeaves[i].endDate >= cd.date {
					matchLeave = &empLeaves[i]
					break
				}
			}

			if hasRec {
				totalWorkMin += rec.workMinutes
				stats.TotalLateMinutes += rec.lateMinutes
				stats.TotalUndertimeMinutes += rec.undertimeMinutes
				attOtMin += rec.overtimeMinutes

				switch rec.status {
				case "remote":
					if rec.approvalStatus == "rejected" {
						if isSched {
							stats.AbsentDays++
						}
					} else {
						stats.RemoteDays++
					}
				case "late":
					stats.LateDays++
				case "half_day":
					stats.HalfDays++
				case "on_leave":
					isUnpaid := matchLeave != nil && strings.Contains(strings.ToLower(matchLeave.leaveType), "unpaid")
					weight := 1.0
					if matchLeave != nil && matchLeave.isHalfDay {
						weight = 0.5
					}
					if isUnpaid {
						stats.UnpaidLeaveDays += weight
					} else {
						stats.PaidLeaveDays += weight
					}
				case "absent":
					stats.AbsentDays++
				default:
					stats.PresentDays++
				}
			} else if matchLeave != nil && isSched {
				isUnpaid := strings.Contains(strings.ToLower(matchLeave.leaveType), "unpaid")
				weight := 1.0
				if matchLeave.isHalfDay {
					weight = 0.5
				}
				if isUnpaid {
					stats.UnpaidLeaveDays += weight
				} else {
					stats.PaidLeaveDays += weight
				}
			} else if isHol {
				stats.HolidayDays++
			} else if !workDaySet[cd.dow] {
				stats.WeekendDays++
			} else if cd.date > todayStr {
				stats.UpcomingDays++
			} else {
				stats.AbsentDays++
			}
		}

		baseSalary := int64(math.Round(emp.baseSalary))
		allowances := int64(math.Round(emp.allowances))
		divisor := float64(stats.WorkingDaysInMonth)
		if divisor <= 0 {
			divisor = 26
		}
		dailyRate := float64(baseSalary) / divisor
		hourlyRate := dailyRate / 8.0
		minuteRate := hourlyRate / 60.0

		var approvedOtHours, otPayFloat float64
		for _, ot := range otByUser[emp.id] {
			mult := ot.rateMultiplier
			if mult <= 0 {
				mult = 2.0
			}
			approvedOtHours += ot.hours
			otPayFloat += ot.hours * hourlyRate * mult
		}
		overtimePay := int64(math.Round(otPayFloat))
		claimsReimb := int64(math.Round(claimsByUser[emp.id]))
		grossEarnings := baseSalary + allowances + overtimePay + claimsReimb

		lateDed := int64(math.Round(float64(stats.TotalLateMinutes) * minuteRate))
		undertimeDed := int64(math.Round(float64(stats.TotalUndertimeMinutes) * minuteRate))
		absentDed := int64(math.Round((float64(stats.AbsentDays) + float64(stats.HalfDays)*0.5) * dailyRate))
		unpaidLeaveDed := int64(math.Round(stats.UnpaidLeaveDays * dailyRate))
		totalAttDed := lateDed + undertimeDed + absentDed + unpaidLeaveDed

		ssbWage := min(float64(grossEarnings), cfg.SsbCap)
		var ssbEmp, ssbEr int64
		if grossEarnings > 0 {
			ssbEmp = int64(math.Round(ssbWage * (cfg.SsbEmployeeRatePct / 100.0)))
			ssbEr = int64(math.Round(ssbWage * (cfg.SsbEmployerRatePct / 100.0)))
		}
		incomeTax := int64(math.Round(float64(grossEarnings) * (cfg.TaxRatePct / 100.0)))
		loanInst := int64(math.Round(loansByUser[emp.id]))

		totalDeductions := totalAttDed + ssbEmp + incomeTax + loanInst
		netPay := max(int64(0), grossEarnings-totalDeductions)

		stats.TotalWorkHours = round2(float64(totalWorkMin) / 60.0)
		if approvedOtHours > 0 {
			stats.OvertimeHours = round2(approvedOtHours)
		} else {
			stats.OvertimeHours = round2(float64(attOtMin) / 60.0)
		}
		stats.WorkedDays = math.Round((float64(stats.PresentDays+stats.LateDays+stats.RemoteDays)+float64(stats.HalfDays)*0.5)*10) / 10
		stats.PayableDays = math.Round(max(0, float64(stats.WorkingDaysInMonth)-float64(stats.AbsentDays)-stats.UnpaidLeaveDays-float64(stats.HalfDays)*0.5)*10) / 10

		var branchIDStr *string
		branchName := "Unassigned"
		if emp.branchID != nil {
			s := emp.branchID.String()
			branchIDStr = &s
			if bn, exists := branchMap[*emp.branchID]; exists {
				branchName = bn
			}
		}
		var deptIDStr *string
		if emp.departmentID != nil {
			s := emp.departmentID.String()
			deptIDStr = &s
		}

		totals.TotalPresentDays += stats.PresentDays
		totals.TotalLateDays += stats.LateDays
		totals.TotalHalfDays += stats.HalfDays
		totals.TotalRemoteDays += stats.RemoteDays
		totals.TotalPaidLeaveDays = round2(totals.TotalPaidLeaveDays + stats.PaidLeaveDays)
		totals.TotalUnpaidLeaveDays = round2(totals.TotalUnpaidLeaveDays + stats.UnpaidLeaveDays)
		totals.TotalAbsentDays += stats.AbsentDays
		totals.TotalWorkHours = round2(totals.TotalWorkHours + stats.TotalWorkHours)
		totals.TotalLateMinutes += stats.TotalLateMinutes
		totals.TotalUndertimeMinutes += stats.TotalUndertimeMinutes
		totals.TotalOvertimeHours = round2(totals.TotalOvertimeHours + stats.OvertimeHours)
		totals.TotalBaseSalary += baseSalary
		totals.TotalAllowances += allowances
		totals.TotalOvertimePay += overtimePay
		totals.TotalClaimsReimbursement += claimsReimb
		totals.TotalGrossEarnings += grossEarnings
		totals.TotalLateDeduction += lateDed
		totals.TotalUndertimeDeduction += undertimeDed
		totals.TotalAbsentDeduction += absentDed
		totals.TotalUnpaidLeaveDeduction += unpaidLeaveDed
		totals.TotalAttendanceDeduction += totalAttDed
		totals.TotalSsbEmployee += ssbEmp
		totals.TotalSsbEmployer += ssbEr
		totals.TotalIncomeTax += incomeTax
		totals.TotalLoanInstallment += loanInst
		totals.TotalDeductions += totalDeductions
		totals.TotalNetPay += netPay

		empPreviews = append(empPreviews, PayrollEmployeePreviewDto{
			UserID:            emp.id.String(),
			EmployeeCode:      emp.employeeCode,
			EmployeeName:      emp.name,
			Email:             emp.email,
			BranchID:          branchIDStr,
			BranchName:        branchName,
			DepartmentID:      deptIDStr,
			DepartmentName:    emp.departmentName,
			Designation:       emp.designation,
			ShiftName:         si.name,
			BankName:          emp.bankName,
			BankAccountMasked: maskAccountNumber(emp.bankAccountNumber),
			TaxNumberMasked:   maskTaxNumber(emp.taxNumber),
			Attendance:        stats,
			Salary: PayrollSalaryBreakdownDto{
				Currency:                 currency,
				BaseSalary:               baseSalary,
				Allowances:               allowances,
				DailyRate:                int64(math.Round(dailyRate)),
				HourlyRate:               int64(math.Round(hourlyRate)),
				OvertimePay:              overtimePay,
				ClaimsReimbursement:      claimsReimb,
				GrossEarnings:            grossEarnings,
				LateDeduction:            lateDed,
				UndertimeDeduction:       undertimeDed,
				AbsentDeduction:          absentDed,
				UnpaidLeaveDeduction:     unpaidLeaveDed,
				TotalAttendanceDeduction: totalAttDed,
				SsbEmployee:              ssbEmp,
				SsbEmployer:              ssbEr,
				IncomeTax:                incomeTax,
				LoanInstallment:          loanInst,
				TotalDeductions:          totalDeductions,
				NetPay:                   netPay,
			},
		})
	}

	return &PayrollPreviewDto{
		Month:       monthStr,
		StartDate:   startDate,
		EndDate:     endDate,
		DaysInMonth: lastDay,
		Currency:    currency,
		Config:      cfg,
		Totals:      totals,
		Employees:   empPreviews,
	}, nil
}

func (s *Service) ListRuns(ctx context.Context, caller *middleware.CallerIdentity, in *ListPayRunsInput) (*httpx.PageResponse[PayRunDto], error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin {
		return nil, httpx.Forbidden("Standard Employee accounts cannot list organization pay runs")
	}

	args := []any{orgID}
	where := []string{"pr.org_id = $1"}
	if in.Year > 0 {
		args = append(args, in.Year)
		where = append(where, fmt.Sprintf("pr.year = $%d", len(args)))
	}
	if st := strings.ToLower(strings.TrimSpace(in.Status)); st != "" && st != "all" {
		if !slices.Contains([]string{"draft", "approved", "disbursed"}, st) {
			return nil, httpx.ValidationError("status must be draft, approved, or disbursed")
		}
		args = append(args, st)
		where = append(where, fmt.Sprintf("pr.status = $%d", len(args)))
	}

	whereSQL := strings.Join(where, " AND ")
	var total int
	if err := s.pool.QueryRow(ctx, fmt.Sprintf(`SELECT COUNT(*)::int FROM pay_runs pr WHERE %s`, whereSQL), args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("counting pay runs: %w", err)
	}

	limit := max(1, min(100, in.Limit))
	offset := max(0, in.Offset)
	args = append(args, limit, offset)

	rows, err := s.pool.Query(ctx, fmt.Sprintf(`
		SELECT
			pr.id::text,
			pr.org_id::text,
			pr.month,
			pr.year,
			pr.cutoff_date::text,
			pr.pay_date::text,
			pr.total_gross::float8,
			pr.total_deductions::float8,
			pr.total_net::float8,
			pr.total_ssb_employer::float8,
			pr.total_ssb_employee::float8,
			pr.total_tax::float8,
			pr.status,
			pr.approved_by::text,
			(SELECT COUNT(*)::int FROM payslips ps WHERE ps.pay_run_id = pr.id) AS emp_count,
			pr.created_at,
			pr.updated_at
		FROM pay_runs pr
		WHERE %s
		ORDER BY pr.year DESC, pr.month DESC
		LIMIT $%d OFFSET $%d`, whereSQL, len(args)-1, len(args)), args...)
	if err != nil {
		return nil, fmt.Errorf("querying pay runs: %w", err)
	}
	defer rows.Close()

	items := make([]PayRunDto, 0, min(limit, max(0, total-offset)))
	for rows.Next() {
		var r PayRunDto
		var createdAt, updatedAt time.Time
		if err := rows.Scan(
			&r.ID, &r.OrgID, &r.Month, &r.Year, &r.CutoffDate, &r.PayDate,
			&r.TotalGross, &r.TotalDeductions, &r.TotalNet,
			&r.TotalSsbEmployer, &r.TotalSsbEmployee, &r.TotalTax,
			&r.Status, &r.ApprovedBy, &r.EmployeeCount, &createdAt, &updatedAt,
		); err != nil {
			return nil, fmt.Errorf("scanning pay run: %w", err)
		}
		r.MonthName = formatMonthName(r.Year, r.Month)
		r.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		r.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)
		items = append(items, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating pay runs: %w", err)
	}

	return &httpx.PageResponse[PayRunDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:   total,
			Limit:   limit,
			Offset:  offset,
			HasMore: offset+len(items) < total,
		},
	}, nil
}

func (s *Service) FinalizeRun(ctx context.Context, caller *middleware.CallerIdentity, body *FinalizePayRunBody) (*PayRunDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin {
		return nil, httpx.Forbidden("Standard Employee accounts cannot execute pay runs")
	}

	runStatus := strings.ToLower(strings.TrimSpace(body.Status))
	if runStatus == "" {
		runStatus = "approved"
	}
	if !slices.Contains([]string{"draft", "approved", "disbursed"}, runStatus) {
		return nil, httpx.ValidationError("status must be draft, approved, or disbursed")
	}

	preview, err := s.PreviewRun(ctx, caller, &PreviewPayrollRunBody{
		Month:              body.Month,
		TaxRatePct:         body.TaxRatePct,
		SsbEmployeeRatePct: body.SsbEmployeeRatePct,
		SsbEmployerRatePct: body.SsbEmployerRatePct,
		SsbCap:             body.SsbCap,
	})
	if err != nil {
		return nil, err
	}

	_, yearNum, monthNum, _, endDate, _, _ := parseMonthWindow(preview.Month, s.clock)
	payDate := strings.TrimSpace(body.PayDate)
	if payDate == "" {
		payDate = endDate
	} else if _, err := timeutil.ParseISODate(payDate); err != nil {
		return nil, httpx.ValidationError("payDate must be YYYY-MM-DD")
	}

	cutoffDate := strings.TrimSpace(body.CutoffDate)
	if cutoffDate == "" {
		cutoffDate = endDate
	} else if _, err := timeutil.ParseISODate(cutoffDate); err != nil {
		return nil, httpx.ValidationError("cutoffDate must be YYYY-MM-DD")
	}

	payslipStatus := "Processing"
	if runStatus == "disbursed" {
		payslipStatus = "Paid"
	}

	var approvedBy *uuid.UUID
	if runStatus == "approved" || runStatus == "disbursed" {
		approvedBy = &caller.UserID
	}

	monthName := formatMonthName(yearNum, monthNum)
	var out PayRunDto

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var existingStatus string
		err := tx.QueryRow(ctx, `
			SELECT status FROM pay_runs
			WHERE org_id = $1 AND year = $2 AND month = $3
			FOR UPDATE`, orgID, yearNum, monthNum).Scan(&existingStatus)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("checking existing pay run: %w", err)
		}
		if existingStatus == "disbursed" && runStatus != "disbursed" {
			return httpx.Conflict("PAY_RUN_ALREADY_DISBURSED", "Disbursed pay runs are locked and cannot be reverted to draft")
		}

		var payRunID uuid.UUID
		var createdAt, updatedAt time.Time
		err = tx.QueryRow(ctx, `
			INSERT INTO pay_runs (
				org_id, month, year, cutoff_date, pay_date,
				total_gross, total_deductions, total_net,
				total_ssb_employer, total_ssb_employee, total_tax,
				status, approved_by, updated_at
			) VALUES (
				$1, $2, $3, $4::date, $5::date,
				$6, $7, $8,
				$9, $10, $11,
				$12, $13, NOW()
			)
			ON CONFLICT (org_id, year, month) DO UPDATE SET
				cutoff_date = EXCLUDED.cutoff_date,
				pay_date = EXCLUDED.pay_date,
				total_gross = EXCLUDED.total_gross,
				total_deductions = EXCLUDED.total_deductions,
				total_net = EXCLUDED.total_net,
				total_ssb_employer = EXCLUDED.total_ssb_employer,
				total_ssb_employee = EXCLUDED.total_ssb_employee,
				total_tax = EXCLUDED.total_tax,
				status = EXCLUDED.status,
				approved_by = COALESCE(EXCLUDED.approved_by, pay_runs.approved_by),
				updated_at = NOW()
			RETURNING
				id, id::text, org_id::text, month, year, cutoff_date::text, pay_date::text,
				total_gross::float8, total_deductions::float8, total_net::float8,
				total_ssb_employer::float8, total_ssb_employee::float8, total_tax::float8,
				status, approved_by::text, created_at, updated_at`,
			orgID, monthNum, yearNum, cutoffDate, payDate,
			preview.Totals.TotalGrossEarnings,
			preview.Totals.TotalDeductions,
			preview.Totals.TotalNetPay,
			preview.Totals.TotalSsbEmployer,
			preview.Totals.TotalSsbEmployee,
			preview.Totals.TotalIncomeTax,
			runStatus,
			approvedBy,
		).Scan(
			&payRunID, &out.ID, &out.OrgID, &out.Month, &out.Year, &out.CutoffDate, &out.PayDate,
			&out.TotalGross, &out.TotalDeductions, &out.TotalNet,
			&out.TotalSsbEmployer, &out.TotalSsbEmployee, &out.TotalTax,
			&out.Status, &out.ApprovedBy, &createdAt, &updatedAt,
		)
		if err != nil {
			return fmt.Errorf("upserting pay run: %w", err)
		}
		out.MonthName = monthName
		out.EmployeeCount = len(preview.Employees)
		out.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		out.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)

		// Replace payslips for this pay run atomically (payslip_items cascade delete)
		if _, err := tx.Exec(ctx, `DELETE FROM payslips WHERE org_id = $1 AND year = $2 AND month = $3`, orgID, yearNum, monthNum); err != nil {
			return fmt.Errorf("clearing previous draft payslips: %w", err)
		}

		for _, emp := range preview.Employees {
			empUUID, parseErr := uuid.Parse(emp.UserID)
			if parseErr != nil {
				continue
			}

			var payslipID uuid.UUID
			unpaidAndAbsentDed := emp.Salary.AbsentDeduction + emp.Salary.UnpaidLeaveDeduction
			err := tx.QueryRow(ctx, `
				INSERT INTO payslips (
					org_id, pay_run_id, user_id, month, year, month_name, pay_date,
					base_salary, allowances, overtime_hours, overtime_pay, claims_reimbursement,
					performance_bonus, gross_earnings, late_deduction, undertime_deduction,
					unpaid_leave_deduction, ssb_employee, ssb_employer, income_tax, loan_installment,
					total_deductions, net_pay, currency, status, bank_name, bank_account_masked, tax_number_masked
				) VALUES (
					$1, $2, $3, $4, $5, $6, $7::date,
					$8, $9, $10, $11, $12,
					0, $13, $14, $15,
					$16, $17, $18, $19, $20,
					$21, $22, $23, $24, $25, $26, $27
				) RETURNING id`,
				orgID, payRunID, empUUID, monthNum, yearNum, monthName, payDate,
				emp.Salary.BaseSalary, emp.Salary.Allowances, emp.Attendance.OvertimeHours, emp.Salary.OvertimePay, emp.Salary.ClaimsReimbursement,
				emp.Salary.GrossEarnings, emp.Salary.LateDeduction, emp.Salary.UndertimeDeduction,
				unpaidAndAbsentDed, emp.Salary.SsbEmployee, emp.Salary.SsbEmployer, emp.Salary.IncomeTax, emp.Salary.LoanInstallment,
				emp.Salary.TotalDeductions, emp.Salary.NetPay, preview.Currency, payslipStatus,
				emp.BankName, emp.BankAccountMasked, emp.TaxNumberMasked,
			).Scan(&payslipID)
			if err != nil {
				return fmt.Errorf("inserting payslip for %s: %w", emp.EmployeeCode, err)
			}

			type lineItem struct {
				name     string
				amount   int64
				category string
			}
			lines := []lineItem{
				{"Base Salary", emp.Salary.BaseSalary, "Earning"},
				{"Allowances", emp.Salary.Allowances, "Earning"},
				{"Overtime Pay", emp.Salary.OvertimePay, "Earning"},
				{"Expense Claims Reimbursement", emp.Salary.ClaimsReimbursement, "Earning"},
				{"Late & Undertime Deduction", emp.Salary.LateDeduction + emp.Salary.UndertimeDeduction, "Deduction"},
				{"Absent & Unpaid Leave Deduction", unpaidAndAbsentDed, "Deduction"},
				{"SSB Contribution (Employee)", emp.Salary.SsbEmployee, "Deduction"},
				{"Income Tax (PAYE)", emp.Salary.IncomeTax, "Deduction"},
				{"Loan Installment", emp.Salary.LoanInstallment, "Deduction"},
			}
			for _, li := range lines {
				if li.amount <= 0 && li.name != "Base Salary" {
					continue
				}
				if _, err := tx.Exec(ctx, `
					INSERT INTO payslip_items (payslip_id, name, amount, category)
					VALUES ($1, $2, $3, $4)`,
					payslipID, li.name, li.amount, li.category); err != nil {
					return fmt.Errorf("inserting payslip line item: %w", err)
				}
			}

			if runStatus == "disbursed" && existingStatus != "disbursed" {
				metaJSON, _ := json.Marshal(map[string]any{
					"payslipId":   payslipID.String(),
					"month":       preview.Month,
					"actionRoute": "/payslips",
				})
				_, _ = tx.Exec(ctx, `
					INSERT INTO notifications (user_id, org_id, category, title, body, data)
					VALUES ($1, $2, 'payroll', $3, $4, $5::jsonb)`,
					empUUID,
					orgID,
					fmt.Sprintf("Payslip Ready — %s", monthName),
					fmt.Sprintf("Your %s salary (%d %s net) has been disbursed.", monthName, emp.Salary.NetPay, preview.Currency),
					string(metaJSON),
				)
			}
		}

		return nil
	})
	if err != nil {
		return nil, err
	}

	return &out, nil
}

func (s *Service) ListMyPayslips(ctx context.Context, caller *middleware.CallerIdentity, in *ListMyPayslipsInput) (*httpx.PageResponse[PayslipSummaryDto], error) {
	args := []any{caller.UserID}
	where := []string{"user_id = $1"}
	if caller.OrgID != nil {
		args = append(args, *caller.OrgID)
		where = append(where, fmt.Sprintf("org_id = $%d", len(args)))
	}
	if in.Year > 0 {
		args = append(args, in.Year)
		where = append(where, fmt.Sprintf("year = $%d", len(args)))
	}

	whereSQL := strings.Join(where, " AND ")
	var total int
	if err := s.pool.QueryRow(ctx, fmt.Sprintf(`SELECT COUNT(*)::int FROM payslips WHERE %s`, whereSQL), args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("counting personal payslips: %w", err)
	}

	limit := max(1, min(100, in.Limit))
	offset := max(0, in.Offset)
	args = append(args, limit, offset)

	rows, err := s.pool.Query(ctx, fmt.Sprintf(`
		SELECT
			id::text,
			pay_run_id::text,
			user_id::text,
			month,
			year,
			month_name,
			pay_date::text,
			gross_earnings::float8,
			total_deductions::float8,
			net_pay::float8,
			currency,
			status
		FROM payslips
		WHERE %s
		ORDER BY year DESC, month DESC, pay_date DESC
		LIMIT $%d OFFSET $%d`, whereSQL, len(args)-1, len(args)), args...)
	if err != nil {
		return nil, fmt.Errorf("querying personal payslips: %w", err)
	}
	defer rows.Close()

	items := make([]PayslipSummaryDto, 0, min(limit, max(0, total-offset)))
	for rows.Next() {
		var p PayslipSummaryDto
		if err := rows.Scan(
			&p.ID, &p.PayRunID, &p.UserID, &p.Month, &p.Year, &p.MonthName,
			&p.PayDate, &p.GrossEarnings, &p.TotalDeductions, &p.NetPay, &p.Currency, &p.Status,
		); err != nil {
			return nil, fmt.Errorf("scanning payslip summary: %w", err)
		}
		items = append(items, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating payslip summaries: %w", err)
	}

	return &httpx.PageResponse[PayslipSummaryDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:   total,
			Limit:   limit,
			Offset:  offset,
			HasMore: offset+len(items) < total,
		},
	}, nil
}

func (s *Service) GetPayslipDetail(ctx context.Context, caller *middleware.CallerIdentity, payslipID uuid.UUID) (*PayslipDetailDto, error) {
	canViewOrgSalaries := caller.IsOrgAdmin ||
		(!strings.EqualFold(caller.Role, "employee") && (caller.HasPermission("payroll:process", "employees:salary:view") ||
			slices.Contains([]string{"admin", "payroll", "finance", "hr", "director", "c_level"}, strings.ToLower(caller.Role))))

	args := []any{payslipID}
	where := []string{"p.id = $1"}
	if caller.OrgID != nil {
		args = append(args, *caller.OrgID)
		where = append(where, fmt.Sprintf("p.org_id = $%d", len(args)))
	}
	if !canViewOrgSalaries {
		args = append(args, caller.UserID)
		where = append(where, fmt.Sprintf("p.user_id = $%d", len(args)))
	}

	var d PayslipDetailDto
	var bankName, bankMasked, taxMasked *string
	var baseSal, allow, otPay, claimsReimb, bonus, lateDed, underDed, unpaidDed, ssbEmp, tax, loan float64

	err := s.pool.QueryRow(ctx, fmt.Sprintf(`
		SELECT
			p.id::text,
			p.pay_run_id::text,
			p.user_id::text,
			u.name,
			u.employee_code,
			COALESCE(u.department_name, 'General'),
			COALESCE(u.designation, 'Staff'),
			p.month,
			p.year,
			p.month_name,
			p.pay_date::text,
			p.gross_earnings::float8,
			p.total_deductions::float8,
			p.net_pay::float8,
			p.currency,
			p.status,
			p.bank_name,
			p.bank_account_masked,
			p.tax_number_masked,
			p.download_url,
			p.base_salary::float8,
			p.allowances::float8,
			p.overtime_pay::float8,
			p.claims_reimbursement::float8,
			p.performance_bonus::float8,
			p.late_deduction::float8,
			p.undertime_deduction::float8,
			p.unpaid_leave_deduction::float8,
			p.ssb_employee::float8,
			p.income_tax::float8,
			p.loan_installment::float8
		FROM payslips p
		INNER JOIN users u ON u.id = p.user_id
		WHERE %s`, strings.Join(where, " AND ")), args...).Scan(
		&d.ID, &d.PayRunID, &d.UserID, &d.EmployeeName, &d.EmployeeCode,
		&d.DepartmentName, &d.Designation, &d.Month, &d.Year, &d.MonthName,
		&d.PayDate, &d.GrossEarnings, &d.TotalDeductions, &d.NetPay,
		&d.Currency, &d.Status, &bankName, &bankMasked, &taxMasked, &d.DownloadURL,
		&baseSal, &allow, &otPay, &claimsReimb, &bonus,
		&lateDed, &underDed, &unpaidDed, &ssbEmp, &tax, &loan,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Payslip not found or access denied")
		}
		return nil, fmt.Errorf("querying payslip detail: %w", err)
	}

	if bankName != nil && *bankName != "" {
		d.BankName = *bankName
	} else {
		d.BankName = "Bank Transfer"
	}
	if bankMasked != nil && *bankMasked != "" {
		d.BankAccountMasked = *bankMasked
	} else {
		d.BankAccountMasked = "•••• •••• ••••"
	}
	if taxMasked != nil && *taxMasked != "" {
		d.TaxNumberMasked = *taxMasked
	} else {
		d.TaxNumberMasked = "—"
	}

	rows, err := s.pool.Query(ctx, `
		SELECT name, amount::float8, category
		FROM payslip_items
		WHERE payslip_id = $1
		ORDER BY category ASC, name ASC`, payslipID)
	if err != nil {
		return nil, fmt.Errorf("querying payslip items: %w", err)
	}
	defer rows.Close()

	d.Earnings = []PayslipLineItemDto{}
	d.Deductions = []PayslipLineItemDto{}
	for rows.Next() {
		var li PayslipLineItemDto
		if err := rows.Scan(&li.Name, &li.Amount, &li.Category); err != nil {
			return nil, fmt.Errorf("scanning payslip item: %w", err)
		}
		if strings.EqualFold(li.Category, "Deduction") {
			li.Category = "Deduction"
			d.Deductions = append(d.Deductions, li)
		} else {
			li.Category = "Earning"
			d.Earnings = append(d.Earnings, li)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating payslip items: %w", err)
	}

	// Synthesize breakdown if legacy seed row had no child payslip_items
	if len(d.Earnings) == 0 && len(d.Deductions) == 0 {
		d.Earnings = append(d.Earnings, PayslipLineItemDto{Name: "Base Salary", Amount: baseSal, Category: "Earning"})
		if allow > 0 {
			d.Earnings = append(d.Earnings, PayslipLineItemDto{Name: "Allowances", Amount: allow, Category: "Earning"})
		}
		if otPay > 0 {
			d.Earnings = append(d.Earnings, PayslipLineItemDto{Name: "Overtime Pay", Amount: otPay, Category: "Earning"})
		}
		if claimsReimb > 0 {
			d.Earnings = append(d.Earnings, PayslipLineItemDto{Name: "Expense Claims Reimbursement", Amount: claimsReimb, Category: "Earning"})
		}
		if bonus > 0 {
			d.Earnings = append(d.Earnings, PayslipLineItemDto{Name: "Performance Bonus", Amount: bonus, Category: "Earning"})
		}
		if lateDed+underDed > 0 {
			d.Deductions = append(d.Deductions, PayslipLineItemDto{Name: "Late & Undertime Deduction", Amount: lateDed + underDed, Category: "Deduction"})
		}
		if unpaidDed > 0 {
			d.Deductions = append(d.Deductions, PayslipLineItemDto{Name: "Absent & Unpaid Leave Deduction", Amount: unpaidDed, Category: "Deduction"})
		}
		if ssbEmp > 0 {
			d.Deductions = append(d.Deductions, PayslipLineItemDto{Name: "SSB Contribution (Employee)", Amount: ssbEmp, Category: "Deduction"})
		}
		if tax > 0 {
			d.Deductions = append(d.Deductions, PayslipLineItemDto{Name: "Income Tax (PAYE)", Amount: tax, Category: "Deduction"})
		}
		if loan > 0 {
			d.Deductions = append(d.Deductions, PayslipLineItemDto{Name: "Loan Installment", Amount: loan, Category: "Deduction"})
		}
	}

	return &d, nil
}
