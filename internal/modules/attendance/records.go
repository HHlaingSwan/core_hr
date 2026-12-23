package attendance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

func (s *Service) resolveMonthWindow(rawMonth string) (monthStr string, startDate, endDate pgtype.Date, lastDay int, yearNum int, monthNum time.Month, err error) {
	now := s.clock.Now()
	yearNum = now.Year()
	monthNum = now.Month()

	if trimmed := strings.TrimSpace(rawMonth); trimmed != "" {
		parsed, parseErr := time.Parse("2006-01", trimmed)
		if parseErr != nil {
			return "", pgtype.Date{}, pgtype.Date{}, 0, 0, 0, httpx.ValidationError("Invalid month format (expected YYYY-MM)")
		}
		yearNum = parsed.Year()
		monthNum = parsed.Month()
	}

	first := time.Date(yearNum, monthNum, 1, 0, 0, 0, 0, time.UTC)
	last := first.AddDate(0, 1, -1)
	monthStr = first.Format("2006-01")
	startDate = pgtype.Date{Time: first, Valid: true}
	endDate = pgtype.Date{Time: last, Valid: true}
	lastDay = last.Day()
	return monthStr, startDate, endDate, lastDay, yearNum, monthNum, nil
}

func (s *Service) GetMyHistory(ctx context.Context, userID uuid.UUID, rawMonth string) ([]AttendanceRecordRowDto, error) {
	_, startPg, endPg, _, _, _, err := s.resolveMonthWindow(rawMonth)
	if err != nil {
		return nil, err
	}

	rows, err := s.queries.ListUserAttendanceRange(ctx, sqlc.ListUserAttendanceRangeParams{
		UserID:    userID,
		StartDate: startPg,
		EndDate:   endPg,
	})
	if err != nil {
		return nil, fmt.Errorf("listing user attendance history: %w", err)
	}

	out := make([]AttendanceRecordRowDto, 0, len(rows))
	for _, r := range rows {
		recID := r.ID.String()
		appStatus := strings.ToLower(r.ApprovalStatus)
		out = append(out, AttendanceRecordRowDto{
			RecordID:         &recID,
			UserID:           r.UserID.String(),
			Date:             dateStr(r.Date),
			Status:           strings.ToLower(r.Status),
			ApprovalStatus:   &appStatus,
			ClockInTime:      pgTimePtrHHMM(r.ClockInTime),
			ClockOutTime:     pgTimePtrHHMM(r.ClockOutTime),
			WorkMinutes:      r.WorkMinutes,
			WorkHours:        roundHours(r.WorkMinutes),
			LateMinutes:      r.LateMinutes,
			UndertimeMinutes: r.UndertimeMinutes,
			LocationName:     r.LocationName,
			Source:           r.Source,
			IsRegularized:    r.IsRegularized,
			RegularizeReason: r.RegularizeReason,
			Note:             r.Note,
		})
	}
	return out, nil
}

func (s *Service) GetEmployeeMonth(ctx context.Context, caller *middleware.CallerIdentity, targetID uuid.UUID, rawMonth string) (*EmployeeMonthPayloadDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	targetEmp, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	isSelf := caller.UserID == targetID
	isDirectMgr := targetEmp.ManagerID != nil && *targetEmp.ManagerID == caller.UserID
	hasOrgAccess := caller.IsOrgAdmin || caller.HasPermission("employees:manage") ||
		(!strings.EqualFold(caller.Role, "employee") && !strings.EqualFold(caller.Role, "manager") && caller.HasPermission("attendance:view", "attendance:manage"))

	if !isSelf && !isDirectMgr && !hasOrgAccess {
		return nil, httpx.Forbidden("You do not have permission to view this employee's attendance history")
	}

	monthStr, _, _, _, _, _, err := s.resolveMonthWindow(rawMonth)
	if err != nil {
		return nil, err
	}

	records, err := s.GetMyHistory(ctx, targetID, monthStr)
	if err != nil {
		return nil, err
	}

	return &EmployeeMonthPayloadDto{
		UserID:  targetID.String(),
		Month:   monthStr,
		Records: records,
	}, nil
}

// ListDailyRecords merges /attendance/team and /attendance/daily-logs into one clean endpoint with summary counts and pagination.
func (s *Service) ListDailyRecords(ctx context.Context, caller *middleware.CallerIdentity, in ListDailyRecordsInput) (*DailyRecordsPayloadDto, *httpx.PageMeta, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, nil, err
	}

	targetDateStr := s.clock.TodayISO()
	if strings.TrimSpace(in.Date) != "" {
		parsed, parseErr := timeutil.ParseISODate(strings.TrimSpace(in.Date))
		if parseErr != nil {
			return nil, nil, httpx.ValidationError("Invalid date (expected YYYY-MM-DD)")
		}
		targetDateStr = parsed.Format(timeutil.DateLayout)
	}

	hasOrgScope := caller.IsOrgAdmin || caller.HasPermission("employees:manage") ||
		(!strings.EqualFold(caller.Role, "manager") && !strings.EqualFold(caller.Role, "employee") && caller.HasPermission("attendance:view"))

	scope := in.Scope
	var mgrFilter *uuid.UUID
	if scope == "team" || !hasOrgScope {
		scope = "team"
		mgrFilter = &caller.UserID
	}

	const rosterSQL = `
		SELECT
			u.id,
			u.employee_code,
			u.name,
			COALESCE(NULLIF(TRIM(u.department_name), ''), 'General') AS dept_name,
			COALESCE(NULLIF(TRIM(u.designation), ''), 'Staff') AS designation,
			ar.id AS record_id,
			ar.status,
			ar.approval_status,
			ar.clock_in_time,
			ar.clock_out_time,
			COALESCE(ar.work_minutes, 0)::int AS work_minutes,
			COALESCE(ar.late_minutes, 0)::int AS late_minutes,
			COALESCE(ar.undertime_minutes, 0)::int AS undertime_minutes,
			ar.latitude::float8,
			ar.longitude::float8,
			ar.location_name,
			ar.source,
			COALESCE(ar.is_regularized, false) AS is_regularized,
			ar.regularize_reason,
			ar.note,
			EXISTS (
				SELECT 1
				FROM leave_requests lr
				WHERE lr.org_id = $1
				  AND lr.user_id = u.id
				  AND lr.status = 'approved'
				  AND lr.start_date <= $2::date
				  AND lr.end_date >= $2::date
			) AS has_approved_leave
		FROM users u
		LEFT JOIN attendance_records ar
			ON ar.user_id = u.id AND ar.date = $2::date
		WHERE u.org_id = $1
		  AND u.active = true
		  AND u.is_org_admin = false
		  AND lower(u.role) <> 'org_admin'
		  AND ($3::uuid IS NULL OR u.manager_id = $3::uuid)
		ORDER BY u.employee_code ASC;
	`

	rows, err := s.pool.Query(ctx, rosterSQL, orgID, targetDateStr, mgrFilter)
	if err != nil {
		return nil, nil, fmt.Errorf("querying daily attendance roster: %w", err)
	}
	defer rows.Close()

	var counts DailyAttendanceCountsDto
	allRows := make([]AttendanceRecordRowDto, 0, 64)
	statusFilter := strings.ToLower(strings.TrimSpace(in.Status))
	searchFilter := strings.ToLower(strings.TrimSpace(in.Search))

	for rows.Next() {
		var (
			userID           uuid.UUID
			empCode          string
			empName          string
			deptName         string
			desig            string
			recUUID          *uuid.UUID
			rawStatus        *string
			approvalStatus   *string
			clockIn          pgtype.Time
			clockOut         pgtype.Time
			workMin          int32
			lateMin          int32
			underMin         int32
			lat              *float64
			lng              *float64
			locName          *string
			source           *string
			isReg            bool
			regReason        *string
			note             *string
			hasApprovedLeave bool
		)
		if err := rows.Scan(
			&userID, &empCode, &empName, &deptName, &desig,
			&recUUID, &rawStatus, &approvalStatus, &clockIn, &clockOut,
			&workMin, &lateMin, &underMin, &lat, &lng,
			&locName, &source, &isReg, &regReason, &note, &hasApprovedLeave,
		); err != nil {
			return nil, nil, err
		}

		counts.Total++
		effStatus := "absent"
		if recUUID != nil && rawStatus != nil {
			st := strings.ToLower(strings.TrimSpace(*rawStatus))
			switch st {
			case "remote":
				effStatus = "remote"
				counts.Remote++
			case "late", "half_day", "halfday", "undertime":
				if st == "halfday" {
					st = "half_day"
				}
				effStatus = st
				counts.Late++
			case "on_leave", "onleave":
				effStatus = "on_leave"
				counts.OnLeave++
			case "absent":
				if !isReg && hasApprovedLeave {
					effStatus = "on_leave"
					counts.OnLeave++
				} else {
					effStatus = "absent"
					counts.Absent++
				}
			default:
				if st == "present" || clockIn.Valid {
					effStatus = "present"
					counts.Present++
				} else if hasApprovedLeave {
					effStatus = "on_leave"
					counts.OnLeave++
				} else {
					counts.Absent++
				}
			}
		} else if hasApprovedLeave {
			effStatus = "on_leave"
			counts.OnLeave++
		} else {
			counts.Absent++
		}

		if statusFilter != "" && statusFilter != "all" {
			if statusFilter == "late" {
				if effStatus != "late" && effStatus != "half_day" && effStatus != "undertime" {
					continue
				}
			} else if effStatus != statusFilter {
				continue
			}
		}

		if searchFilter != "" {
			if !strings.Contains(strings.ToLower(empName), searchFilter) &&
				!strings.Contains(strings.ToLower(empCode), searchFilter) &&
				!strings.Contains(strings.ToLower(deptName), searchFilter) {
				continue
			}
		}

		allRows = append(allRows, AttendanceRecordRowDto{
			RecordID:         uuidPtrStr(recUUID),
			UserID:           userID.String(),
			EmployeeCode:     empCode,
			EmployeeName:     empName,
			DepartmentName:   deptName,
			Designation:      desig,
			Date:             targetDateStr,
			Status:           effStatus,
			ApprovalStatus:   approvalStatus,
			ClockInTime:      pgTimePtrHHMM(clockIn),
			ClockOutTime:     pgTimePtrHHMM(clockOut),
			WorkMinutes:      workMin,
			WorkHours:        roundHours(workMin),
			LateMinutes:      lateMin,
			UndertimeMinutes: underMin,
			Latitude:         lat,
			Longitude:        lng,
			LocationName:     locName,
			Source:           source,
			IsRegularized:    isReg,
			RegularizeReason: regReason,
			Note:             note,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	totalFiltered := len(allRows)
	start := min(in.Offset, totalFiltered)
	end := min(start+in.Limit, totalFiltered)
	paged := allRows[start:end]

	return &DailyRecordsPayloadDto{
		Date:    targetDateStr,
		Scope:   scope,
		Counts:  counts,
		Records: paged,
	}, &httpx.PageMeta{
		Total:   totalFiltered,
		Limit:   in.Limit,
		Offset:  in.Offset,
		HasMore: end < totalFiltered,
	}, nil
}

// ListMonthlySummary provides the pure monthly attendance matrix (split cleanly from payroll/salaries!).
func (s *Service) ListMonthlySummary(ctx context.Context, orgID uuid.UUID, in ListMonthlySummaryInput) (*MonthlyAttendanceSummaryPayloadDto, *httpx.PageMeta, error) {
	monthStr, startPg, endPg, lastDay, yearNum, monthNum, err := s.resolveMonthWindow(in.Month)
	if err != nil {
		return nil, nil, err
	}
	startISO := dateStr(startPg)
	endISO := dateStr(endPg)
	todayISO := s.clock.TodayISO()

	var conds []string
	var args []any
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}

	conds = append(conds, fmt.Sprintf("u.org_id = %s", addArg(orgID)))
	conds = append(conds, "u.active = true")
	conds = append(conds, "u.is_org_admin = false")
	conds = append(conds, "lower(u.role) <> 'org_admin'")

	if strings.TrimSpace(in.BranchID) != "" {
		bID, parseErr := uuid.Parse(strings.TrimSpace(in.BranchID))
		if parseErr != nil {
			return nil, nil, httpx.ValidationError("branchId must be a valid UUID")
		}
		conds = append(conds, fmt.Sprintf("u.branch_id = %s", addArg(bID)))
	}
	if strings.TrimSpace(in.DepartmentID) != "" {
		dID, parseErr := uuid.Parse(strings.TrimSpace(in.DepartmentID))
		if parseErr != nil {
			return nil, nil, httpx.ValidationError("departmentId must be a valid UUID")
		}
		conds = append(conds, fmt.Sprintf("u.department_id = %s", addArg(dID)))
	}
	if trimmed := strings.TrimSpace(in.Search); trimmed != "" {
		ph := addArg("%" + trimmed + "%")
		conds = append(conds, fmt.Sprintf("(u.name ILIKE %s OR u.employee_code ILIKE %s OR COALESCE(u.department_name,'') ILIKE %s)", ph, ph, ph))
	}

	whereSQL := strings.Join(conds, " AND ")

	type empBase struct {
		ID         uuid.UUID
		Code       string
		Name       string
		DeptID     *uuid.UUID
		DeptName   string
		BranchID   *uuid.UUID
		BranchName string
		Desig      string
	}

	g, gctx := errgroup.WithContext(ctx)
	var (
		totalEmployees int
		empRows        []empBase
		orgShifts      []sqlc.ListOrgShiftsRow
		holidays       []sqlc.ListOrgHolidaysForRangeRow
	)

	countArgs := slices.Clone(args)
	g.Go(func() error {
		return s.pool.QueryRow(gctx, "SELECT COUNT(*)::int FROM users u WHERE "+whereSQL, countArgs...).Scan(&totalEmployees)
	})

	g.Go(func() error {
		listArgs := slices.Clone(args)
		limPH := fmt.Sprintf("$%d", len(listArgs)+1)
		offPH := fmt.Sprintf("$%d", len(listArgs)+2)
		listArgs = append(listArgs, in.Limit, in.Offset)

		q := `
			SELECT
				u.id,
				u.employee_code,
				u.name,
				u.department_id,
				COALESCE(NULLIF(TRIM(u.department_name), ''), 'General'),
				u.branch_id,
				COALESCE(o.name, 'Unassigned'),
				COALESCE(NULLIF(TRIM(u.designation), ''), 'Staff')
			FROM users u
			LEFT JOIN office_locations o ON u.branch_id = o.id
			WHERE ` + whereSQL + `
			ORDER BY u.employee_code ASC
			LIMIT ` + limPH + ` OFFSET ` + offPH

		r, qErr := s.pool.Query(gctx, q, listArgs...)
		if qErr != nil {
			return qErr
		}
		defer r.Close()
		for r.Next() {
			var e empBase
			if scanErr := r.Scan(&e.ID, &e.Code, &e.Name, &e.DeptID, &e.DeptName, &e.BranchID, &e.BranchName, &e.Desig); scanErr != nil {
				return scanErr
			}
			empRows = append(empRows, e)
		}
		return r.Err()
	})

	g.Go(func() error {
		var qErr error
		orgShifts, qErr = s.queries.ListOrgShifts(gctx, &orgID)
		return qErr
	})

	g.Go(func() error {
		var qErr error
		holidays, qErr = s.queries.ListOrgHolidaysForRange(gctx, sqlc.ListOrgHolidaysForRangeParams{
			OrgID:     &orgID,
			StartDate: startPg,
			EndDate:   endPg,
		})
		return qErr
	})

	if err := g.Wait(); err != nil {
		return nil, nil, fmt.Errorf("loading monthly attendance summary base: %w", err)
	}

	empIDs := make([]uuid.UUID, 0, len(empRows))
	for _, e := range empRows {
		empIDs = append(empIDs, e.ID)
	}

	type attCell struct {
		Status         string
		ApprovalStatus string
		ClockIn        pgtype.Time
		ClockOut       pgtype.Time
		WorkMin        int32
		LateMin        int32
		UnderMin       int32
		Note           *string
	}
	type leaveSpan struct {
		LeaveType string
		StartISO  string
		EndISO    string
		IsHalfDay bool
	}

	recordsByUser := make(map[uuid.UUID]map[string]attCell, len(empIDs))
	leavesByUser := make(map[uuid.UUID][]leaveSpan, len(empIDs))
	shiftIDByUser := make(map[uuid.UUID]uuid.UUID, len(empIDs))

	if len(empIDs) > 0 {
		g2, gctx2 := errgroup.WithContext(ctx)

		g2.Go(func() error {
			const recSQL = `
				SELECT user_id, to_char(date, 'YYYY-MM-DD'), status, approval_status, clock_in_time, clock_out_time,
				       COALESCE(work_minutes, 0)::int, COALESCE(late_minutes, 0)::int, COALESCE(undertime_minutes, 0)::int,
				       COALESCE(note, regularize_reason)
				FROM attendance_records
				WHERE org_id = $1 AND user_id = ANY($2::uuid[]) AND date >= $3::date AND date <= $4::date
			`
			r, qErr := s.pool.Query(gctx2, recSQL, orgID, empIDs, startISO, endISO)
			if qErr != nil {
				return qErr
			}
			defer r.Close()
			for r.Next() {
				var uid uuid.UUID
				var dt string
				var c attCell
				if scanErr := r.Scan(&uid, &dt, &c.Status, &c.ApprovalStatus, &c.ClockIn, &c.ClockOut, &c.WorkMin, &c.LateMin, &c.UnderMin, &c.Note); scanErr != nil {
					return scanErr
				}
				if recordsByUser[uid] == nil {
					recordsByUser[uid] = make(map[string]attCell)
				}
				recordsByUser[uid][dt] = c
			}
			return r.Err()
		})

		g2.Go(func() error {
			const lvSQL = `
				SELECT user_id, leave_type, to_char(start_date, 'YYYY-MM-DD'), to_char(end_date, 'YYYY-MM-DD'), is_half_day
				FROM leave_requests
				WHERE org_id = $1 AND user_id = ANY($2::uuid[])
				  AND status IN ('approved', 'sent_payroll', 'completed')
				  AND start_date <= $4::date AND end_date >= $3::date
			`
			r, qErr := s.pool.Query(gctx2, lvSQL, orgID, empIDs, startISO, endISO)
			if qErr != nil {
				return qErr
			}
			defer r.Close()
			for r.Next() {
				var uid uuid.UUID
				var sp leaveSpan
				if scanErr := r.Scan(&uid, &sp.LeaveType, &sp.StartISO, &sp.EndISO, &sp.IsHalfDay); scanErr != nil {
					return scanErr
				}
				leavesByUser[uid] = append(leavesByUser[uid], sp)
			}
			return r.Err()
		})

		g2.Go(func() error {
			const shSQL = `
				SELECT DISTINCT ON (user_id) user_id, shift_id
				FROM shift_assignments
				WHERE user_id = ANY($1::uuid[]) AND effective_from <= $2::date
				ORDER BY user_id, effective_from DESC
			`
			r, qErr := s.pool.Query(gctx2, shSQL, empIDs, endISO)
			if qErr != nil {
				return qErr
			}
			defer r.Close()
			for r.Next() {
				var uid, sid uuid.UUID
				if scanErr := r.Scan(&uid, &sid); scanErr != nil {
					return scanErr
				}
				shiftIDByUser[uid] = sid
			}
			return r.Err()
		})

		if err := g2.Wait(); err != nil {
			return nil, nil, fmt.Errorf("hydrating monthly attendance records: %w", err)
		}
	}

	shiftByID := make(map[uuid.UUID]sqlc.ListOrgShiftsRow, len(orgShifts))
	var defShift *sqlc.ListOrgShiftsRow
	for i := range orgShifts {
		sh := orgShifts[i]
		shiftByID[sh.ID] = sh
		if defShift == nil || sh.IsDefault {
			shCopy := sh
			defShift = &shCopy
		}
	}

	dowNames := [...]string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}
	type calDay struct {
		iso string
		day int
		dow string
	}
	calDays := make([]calDay, 0, lastDay)
	for d := 1; d <= lastDay; d++ {
		t := time.Date(yearNum, monthNum, d, 0, 0, 0, 0, time.UTC)
		calDays = append(calDays, calDay{
			iso: t.Format(timeutil.DateLayout),
			day: d,
			dow: dowNames[t.Weekday()],
		})
	}

	reportRows := make([]MonthlyEmployeeAttendanceRowDto, 0, len(empRows))
	for _, emp := range empRows {
		shiftName := "Standard Office Shift"
		workDays := defaultWorkingDays
		if sid, hasAssigned := shiftIDByUser[emp.ID]; hasAssigned {
			if sh, ok := shiftByID[sid]; ok {
				shiftName = sh.Name
				workDays = normalizeWorkingDays(sh.WorkingDays)
			}
		} else if defShift != nil {
			shiftName = defShift.Name
			workDays = normalizeWorkingDays(defShift.WorkingDays)
		}

		workDaySet := make(map[string]bool, len(workDays))
		for _, wd := range workDays {
			workDaySet[wd] = true
		}

		holidaySet := make(map[string]bool, len(holidays))
		for _, h := range holidays {
			if h.BranchID == nil || (emp.BranchID != nil && *h.BranchID == *emp.BranchID) {
				holidaySet[dateStr(h.Date)] = true
			}
		}

		empRecs := recordsByUser[emp.ID]
		empLeaves := leavesByUser[emp.ID]
		var st EmployeeMonthlyAttendanceStatsDto
		var totalWorkMin int32
		var daily []MonthlyDayCellDto
		if in.IncludeDaily {
			daily = make([]MonthlyDayCellDto, 0, lastDay)
		}

		for _, cd := range calDays {
			isHol := holidaySet[cd.iso]
			isScheduled := workDaySet[cd.dow] && !isHol
			if isScheduled {
				st.WorkingDaysInMonth++
			}

			var matchedLv *leaveSpan
			for i := range empLeaves {
				if empLeaves[i].StartISO <= cd.iso && empLeaves[i].EndISO >= cd.iso {
					matchedLv = &empLeaves[i]
					break
				}
			}

			dayStatus := "weekend"
			var cellClockIn, cellClockOut, cellNote *string
			var cellHours float64
			var cellLate, cellUnder int32

			if rec, hasRec := empRecs[cd.iso]; hasRec {
				totalWorkMin += rec.WorkMin
				st.TotalLateMinutes += rec.LateMin
				st.TotalUndertimeMinutes += rec.UnderMin
				cellClockIn = pgTimePtrHHMM(rec.ClockIn)
				cellClockOut = pgTimePtrHHMM(rec.ClockOut)
				cellHours = roundHours(rec.WorkMin)
				cellLate = rec.LateMin
				cellUnder = rec.UnderMin
				cellNote = rec.Note

				switch strings.ToLower(rec.Status) {
				case "remote":
					if strings.EqualFold(rec.ApprovalStatus, "rejected") {
						dayStatus = "absent"
						if isScheduled {
							st.AbsentDays++
						}
					} else {
						dayStatus = "remote"
						st.RemoteDays++
					}
				case "late":
					dayStatus = "late"
					st.LateDays++
				case "half_day":
					dayStatus = "half_day"
					st.HalfDays++
				case "on_leave":
					isUnpaid := matchedLv != nil && strings.Contains(strings.ToLower(matchedLv.LeaveType), "unpaid")
					weight := 1.0
					if matchedLv != nil && matchedLv.IsHalfDay {
						weight = 0.5
					}
					if isUnpaid {
						dayStatus = "unpaid_leave"
						st.UnpaidLeaveDays += weight
					} else {
						dayStatus = "on_leave"
						st.PaidLeaveDays += weight
					}
				case "absent":
					dayStatus = "absent"
					st.AbsentDays++
				default:
					dayStatus = "present"
					st.PresentDays++
				}
			} else if matchedLv != nil && isScheduled {
				isUnpaid := strings.Contains(strings.ToLower(matchedLv.LeaveType), "unpaid")
				weight := 1.0
				if matchedLv.IsHalfDay {
					weight = 0.5
				}
				if isUnpaid {
					dayStatus = "unpaid_leave"
					st.UnpaidLeaveDays += weight
				} else {
					dayStatus = "on_leave"
					st.PaidLeaveDays += weight
				}
				lvNote := matchedLv.LeaveType + " Leave"
				cellNote = &lvNote
			} else if isHol {
				dayStatus = "holiday"
				st.HolidayDays++
			} else if !workDaySet[cd.dow] {
				dayStatus = "weekend"
				st.WeekendDays++
			} else if cd.iso > todayISO {
				dayStatus = "upcoming"
				st.UpcomingDays++
			} else {
				dayStatus = "absent"
				st.AbsentDays++
			}

			if in.IncludeDaily {
				daily = append(daily, MonthlyDayCellDto{
					Date:             cd.iso,
					Day:              cd.day,
					DayOfWeek:        cd.dow,
					Status:           dayStatus,
					ClockInTime:      cellClockIn,
					ClockOutTime:     cellClockOut,
					WorkHours:        cellHours,
					LateMinutes:      cellLate,
					UndertimeMinutes: cellUnder,
					Note:             cellNote,
				})
			}
		}

		st.TotalWorkHours = roundHours(totalWorkMin)
		st.WorkedDays = float64(st.PresentDays+st.LateDays+st.RemoteDays) + float64(st.HalfDays)*0.5
		st.PayableDays = max(0.0, float64(st.WorkingDaysInMonth)-float64(st.AbsentDays)-st.UnpaidLeaveDays-float64(st.HalfDays)*0.5)

		reportRows = append(reportRows, MonthlyEmployeeAttendanceRowDto{
			UserID:         emp.ID.String(),
			EmployeeCode:   emp.Code,
			EmployeeName:   emp.Name,
			DepartmentID:   uuidPtrStr(emp.DeptID),
			DepartmentName: emp.DeptName,
			BranchID:       uuidPtrStr(emp.BranchID),
			BranchName:     emp.BranchName,
			Designation:    emp.Desig,
			ShiftName:      shiftName,
			Attendance:     st,
			Daily:          daily,
		})
	}

	return &MonthlyAttendanceSummaryPayloadDto{
		Month:       monthStr,
		StartDate:   startISO,
		EndDate:     endISO,
		DaysInMonth: lastDay,
		Employees:   reportRows,
	}, &httpx.PageMeta{
		Total:   totalEmployees,
		Limit:   in.Limit,
		Offset:  in.Offset,
		HasMore: in.Offset+len(reportRows) < totalEmployees,
	}, nil
}

func (s *Service) ManualOverride(ctx context.Context, caller *middleware.CallerIdentity, targetID uuid.UUID, rawDate string, in ManualOverrideBody) (*TodayPunchRecordDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin && !caller.HasPermission("employees:manage") {
		return nil, httpx.Forbidden("Standard employees cannot perform manual attendance overrides")
	}

	dt, err := timeutil.ParseISODate(strings.TrimSpace(rawDate))
	if err != nil {
		return nil, httpx.ValidationError("Invalid date (expected YYYY-MM-DD)")
	}
	datePg := pgtype.Date{Time: dt, Valid: true}

	targetEmp, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	return s.upsertManualRecord(ctx, caller, orgID, targetID, targetEmp.Name, datePg, in, nil, "HR Manual Override")
}

func (s *Service) upsertManualRecord(
	ctx context.Context,
	caller *middleware.CallerIdentity,
	orgID, targetID uuid.UUID,
	targetName string,
	datePg pgtype.Date,
	in ManualOverrideBody,
	branchID *uuid.UUID,
	locationLabel string,
) (*TodayPunchRecordDto, error) {
	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		return nil, httpx.ValidationError("reason is required")
	}

	var inPg, outPg pgtype.Time
	var err error
	if in.ClockInTime != nil && strings.TrimSpace(*in.ClockInTime) != "" {
		inPg, err = parseHHMMToPgTime(*in.ClockInTime)
		if err != nil {
			return nil, httpx.ValidationError("Invalid clockInTime (expected 24-hour HH:mm)")
		}
	}
	if in.ClockOutTime != nil && strings.TrimSpace(*in.ClockOutTime) != "" {
		outPg, err = parseHHMMToPgTime(*in.ClockOutTime)
		if err != nil {
			return nil, httpx.ValidationError("Invalid clockOutTime (expected 24-hour HH:mm)")
		}
	}

	effShift := s.resolveEffectiveShift(ctx, orgID, targetID, datePg)
	existing, existingErr := s.queries.GetTodayAttendanceByUser(ctx, sqlc.GetTodayAttendanceByUserParams{
		UserID: targetID,
		Date:   datePg,
	})

	finalIn := inPg
	if !finalIn.Valid && existingErr == nil {
		finalIn = existing.ClockInTime
	}
	finalOut := outPg
	if !finalOut.Valid && existingErr == nil {
		finalOut = existing.ClockOutTime
	}

	workMin := int32(0)
	if existingErr == nil {
		workMin = existing.WorkMinutes
	}
	if finalIn.Valid && finalOut.Valid {
		mIn, _ := pgTimeToMinutes(finalIn)
		mOut, _ := pgTimeToMinutes(finalOut)
		workMin = int32(max(0, mOut-mIn))
	}

	lateMin := int32(0)
	status := "present"
	if in.Status != nil && strings.TrimSpace(*in.Status) != "" {
		status = strings.ToLower(strings.TrimSpace(*in.Status))
	} else if finalIn.Valid {
		mIn, _ := pgTimeToMinutes(finalIn)
		diff := int32(max(0, mIn-hhmmToMinutes(effShift.StartTime)))
		if diff > effShift.HalfDayThresholdMinutes {
			status = "half_day"
			lateMin = diff
		} else if diff > effShift.GracePeriodMinutes {
			status = "late"
			lateMin = diff
		}
	} else if existingErr == nil {
		status = existing.Status
	}

	var outDto TodayPunchRecordDto
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		const upsertSQL = `
			INSERT INTO attendance_records (
				org_id, user_id, branch_id, date, clock_in_time, clock_out_time,
				status, approval_status, work_minutes, late_minutes, location_name,
				source, is_regularized, regularized_by, regularize_reason, updated_at
			) VALUES (
				$1, $2, $3, $4::date, $5, $6,
				$7, 'approved', $8, $9, $10,
				'manual', true, $11, $12, NOW()
			)
			ON CONFLICT (user_id, date) DO UPDATE
			SET branch_id = COALESCE(EXCLUDED.branch_id, attendance_records.branch_id),
			    clock_in_time = EXCLUDED.clock_in_time,
			    clock_out_time = EXCLUDED.clock_out_time,
			    status = EXCLUDED.status,
			    approval_status = 'approved',
			    work_minutes = EXCLUDED.work_minutes,
			    late_minutes = EXCLUDED.late_minutes,
			    location_name = COALESCE(attendance_records.location_name, EXCLUDED.location_name),
			    source = 'manual',
			    is_regularized = true,
			    regularized_by = EXCLUDED.regularized_by,
			    regularize_reason = EXCLUDED.regularize_reason,
			    updated_at = NOW()
			RETURNING id, date, status, approval_status, clock_in_time, clock_out_time,
			          COALESCE(work_minutes, 0)::int, COALESCE(late_minutes, 0)::int, location_name, note;
		`
		var (
			recID     uuid.UUID
			recDate   pgtype.Date
			recStatus string
			appStatus string
			cIn, cOut pgtype.Time
			wMin      int32
			lMin      int32
			loc       *string
			nt        *string
		)
		if txErr := tx.QueryRow(
			ctx, upsertSQL,
			orgID, targetID, branchID, dateStr(datePg), finalIn, finalOut,
			status, workMin, lateMin, locationLabel, caller.UserID, reason,
		).Scan(&recID, &recDate, &recStatus, &appStatus, &cIn, &cOut, &wMin, &lMin, &loc, &nt); txErr != nil {
			return txErr
		}

		qtx := s.queries.WithTx(tx)
		metaBytes, _ := json.Marshal(map[string]any{
			"date":         dateStr(datePg),
			"clockInTime":  pgTimePtrHHMM(cIn),
			"clockOutTime": pgTimePtrHHMM(cOut),
			"status":       recStatus,
		})
		metaStr := string(metaBytes)
		comment := fmt.Sprintf("Manual attendance override for %s (%s): %s", targetName, dateStr(datePg), reason)
		if txErr := qtx.InsertAttendanceAuditLog(ctx, sqlc.InsertAttendanceAuditLogParams{
			OrgID:        &orgID,
			ActorID:      &caller.UserID,
			TargetUserID: &targetID,
			Action:       "MANUAL_ATTENDANCE_OVERRIDE",
			Severity:     "warning",
			Comment:      &comment,
			Metadata:     &metaStr,
		}); txErr != nil {
			return txErr
		}

		outDto = TodayPunchRecordDto{
			ID:             recID.String(),
			Date:           dateStr(recDate),
			Status:         recStatus,
			ApprovalStatus: appStatus,
			ClockInTime:    pgTimePtrHHMM(cIn),
			ClockOutTime:   pgTimePtrHHMM(cOut),
			WorkMinutes:    wMin,
			WorkHours:      roundHours(wMin),
			LateMinutes:    lMin,
			LocationName:   loc,
			Note:           nt,
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("applying manual attendance override: %w", err)
	}
	return &outDto, nil
}

func (s *Service) ResetDay(ctx context.Context, caller *middleware.CallerIdentity, targetID uuid.UUID, rawDate, reason string) (*ResetDayResultDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin && !caller.HasPermission("employees:manage") {
		return nil, httpx.Forbidden("Standard employees cannot reset attendance records")
	}

	dt, err := timeutil.ParseISODate(strings.TrimSpace(rawDate))
	if err != nil {
		return nil, httpx.ValidationError("Invalid date (expected YYYY-MM-DD)")
	}
	datePg := pgtype.Date{Time: dt, Valid: true}
	dateISO := dt.Format(timeutil.DateLayout)

	targetEmp, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	deleted := false
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if _, delErr := qtx.DeleteAttendanceRecordByUserDate(ctx, sqlc.DeleteAttendanceRecordByUserDateParams{
			UserID: targetID,
			Date:   datePg,
		}); delErr == nil {
			deleted = true
		} else if !errors.Is(delErr, pgx.ErrNoRows) {
			return delErr
		}

		// Delete raw punches falling on that local calendar date in the organization timezone
		loc := s.clock.Location()
		dayStartLocal := time.Date(dt.Year(), dt.Month(), dt.Day(), 0, 0, 0, 0, loc)
		dayEndLocal := dayStartLocal.Add(24 * time.Hour)
		if _, pErr := tx.Exec(
			ctx,
			"DELETE FROM attendance_punches WHERE user_id = $1 AND punch_time >= $2 AND punch_time < $3",
			targetID,
			dayStartLocal.UTC(),
			dayEndLocal.UTC(),
		); pErr != nil {
			return pErr
		}

		comment := fmt.Sprintf("Reset attendance day for %s (%s): %s", targetEmp.Name, dateISO, strings.TrimSpace(reason))
		return qtx.InsertAttendanceAuditLog(ctx, sqlc.InsertAttendanceAuditLogParams{
			OrgID:        &orgID,
			ActorID:      &caller.UserID,
			TargetUserID: &targetID,
			Action:       "ATTENDANCE_RESET_UNSET",
			Severity:     "warning",
			Comment:      &comment,
		})
	})
	if err != nil {
		return nil, fmt.Errorf("resetting attendance day: %w", err)
	}
	return &ResetDayResultDto{Deleted: deleted}, nil
}

func (s *Service) BulkOverride(ctx context.Context, caller *middleware.CallerIdentity, in BulkOverrideBody) (*BulkOverrideResultDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin && !caller.HasPermission("employees:manage") {
		return nil, httpx.Forbidden("Standard employees cannot execute bulk attendance overrides")
	}

	identities, err := s.queries.ListExistingOrgIdentities(ctx, &orgID)
	if err != nil {
		return nil, err
	}
	byID := make(map[uuid.UUID]sqlc.ListExistingOrgIdentitiesRow, len(identities))
	byCode := make(map[string]sqlc.ListExistingOrgIdentitiesRow, len(identities))
	for _, u := range identities {
		byID[u.ID] = u
		byCode[u.LowerCode] = u
	}

	defReason := "Bulk Attendance Import"
	if in.DefaultReason != nil && strings.TrimSpace(*in.DefaultReason) != "" {
		defReason = strings.TrimSpace(*in.DefaultReason)
	}

	var errs []string
	updated := 0
	for i, entry := range in.Entries {
		rowNum := i + 1
		var target sqlc.ListExistingOrgIdentitiesRow
		found := false
		if entry.UserID != nil && strings.TrimSpace(*entry.UserID) != "" {
			if uid, pErr := uuid.Parse(strings.TrimSpace(*entry.UserID)); pErr == nil {
				target, found = byID[uid]
			}
		}
		if !found && entry.EmployeeCode != nil && strings.TrimSpace(*entry.EmployeeCode) != "" {
			target, found = byCode[strings.ToLower(strings.TrimSpace(*entry.EmployeeCode))]
		}
		if !found {
			errs = append(errs, fmt.Sprintf("Row %d: employee not found", rowNum))
			continue
		}

		dt, dErr := timeutil.ParseISODate(strings.TrimSpace(entry.Date))
		if dErr != nil {
			errs = append(errs, fmt.Sprintf("Row %d: invalid date %q", rowNum, entry.Date))
			continue
		}

		reason := defReason
		if entry.Reason != nil && strings.TrimSpace(*entry.Reason) != "" {
			reason = strings.TrimSpace(*entry.Reason)
		}

		_, uErr := s.upsertManualRecord(ctx, caller, orgID, target.ID, target.Name, pgtype.Date{Time: dt, Valid: true}, ManualOverrideBody{
			ClockInTime:  entry.ClockInTime,
			ClockOutTime: entry.ClockOutTime,
			Status:       entry.Status,
			Reason:       reason,
		}, nil, "HR Bulk Import")
		if uErr != nil {
			errs = append(errs, fmt.Sprintf("Row %d: %v", rowNum, uErr))
			continue
		}
		updated++
	}

	if errs == nil {
		errs = []string{}
	}
	return &BulkOverrideResultDto{
		UpdatedCount: updated,
		SkippedCount: len(errs),
		Errors:       errs,
	}, nil
}

func (s *Service) CreateRegularization(ctx context.Context, caller *middleware.CallerIdentity, in CreateRegularizationBody) (*RegularizationDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	dt, err := timeutil.ParseISODate(strings.TrimSpace(in.Date))
	if err != nil {
		return nil, httpx.ValidationError("Invalid date (expected YYYY-MM-DD)")
	}
	datePg := pgtype.Date{Time: dt, Valid: true}

	if _, dupErr := s.queries.GetPendingRegularizationForDate(ctx, sqlc.GetPendingRegularizationForDateParams{
		UserID: caller.UserID,
		Date:   datePg,
	}); dupErr == nil {
		return nil, httpx.Conflict("REGULARIZATION_PENDING", "A pending regularization request already exists for this date")
	}

	var reqIn, reqOut pgtype.Time
	if in.RequestedClockIn != nil && strings.TrimSpace(*in.RequestedClockIn) != "" {
		reqIn, err = parseHHMMToPgTime(*in.RequestedClockIn)
		if err != nil {
			return nil, httpx.ValidationError("Invalid requestedClockIn (expected HH:mm)")
		}
	}
	if in.RequestedClockOut != nil && strings.TrimSpace(*in.RequestedClockOut) != "" {
		reqOut, err = parseHHMMToPgTime(*in.RequestedClockOut)
		if err != nil {
			return nil, httpx.ValidationError("Invalid requestedClockOut (expected HH:mm)")
		}
	}

	var existingRecID *uuid.UUID
	if rec, recErr := s.queries.GetTodayAttendanceByUser(ctx, sqlc.GetTodayAttendanceByUserParams{
		UserID: caller.UserID,
		Date:   datePg,
	}); recErr == nil {
		idCopy := rec.ID
		existingRecID = &idCopy
	}

	created, err := s.queries.InsertRegularizationRequest(ctx, sqlc.InsertRegularizationRequestParams{
		OrgID:              &orgID,
		UserID:             caller.UserID,
		AttendanceRecordID: existingRecID,
		Column4:            datePg,
		RequestedClockIn:   reqIn,
		RequestedClockOut:  reqOut,
		Reason:             strings.TrimSpace(in.Reason),
	})
	if err != nil {
		return nil, fmt.Errorf("creating regularization request: %w", err)
	}

	return &RegularizationDto{
		ID:                 created.ID.String(),
		UserID:             created.UserID.String(),
		AttendanceRecordID: uuidPtrStr(created.AttendanceRecordID),
		Date:               dateStr(created.Date),
		RequestedClockIn:   pgTimePtrHHMM(created.RequestedClockIn),
		RequestedClockOut:  pgTimePtrHHMM(created.RequestedClockOut),
		Reason:             created.Reason,
		Status:             created.Status,
		CreatedAt:          created.CreatedAt,
	}, nil
}

func (s *Service) ListMyRegularizations(ctx context.Context, userID uuid.UUID) ([]RegularizationDto, error) {
	rows, err := s.queries.ListMyRegularizationRequests(ctx, userID)
	if err != nil {
		return nil, err
	}
	out := make([]RegularizationDto, 0, len(rows))
	for _, r := range rows {
		out = append(out, RegularizationDto{
			ID:                 r.ID.String(),
			UserID:             r.UserID.String(),
			AttendanceRecordID: uuidPtrStr(r.AttendanceRecordID),
			Date:               dateStr(r.Date),
			RequestedClockIn:   pgTimePtrHHMM(r.RequestedClockIn),
			RequestedClockOut:  pgTimePtrHHMM(r.RequestedClockOut),
			Reason:             r.Reason,
			Status:             r.Status,
			ApproverComment:    r.ApproverComment,
			CreatedAt:          r.CreatedAt,
		})
	}
	return out, nil
}

func (s *Service) ReviewRegularization(ctx context.Context, caller *middleware.CallerIdentity, regID uuid.UUID, in ReviewDecisionBody) (*ReviewAttendanceResultDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	isApprove := strings.EqualFold(in.Action, "approve")
	nextStatus := "rejected"
	if isApprove {
		nextStatus = "approved"
	}

	hasOrgScope := caller.IsOrgAdmin || caller.HasPermission("employees:manage") ||
		(!strings.EqualFold(caller.Role, "manager") && caller.HasPermission("attendance:approve", "attendance:manage"))

	var res ReviewAttendanceResultDto
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		reg, txErr := qtx.GetRegularizationForReview(ctx, sqlc.GetRegularizationForReviewParams{
			ID:    regID,
			OrgID: &orgID,
		})
		if txErr != nil {
			if errors.Is(txErr, pgx.ErrNoRows) {
				return httpx.NotFound("Regularization request not found")
			}
			return txErr
		}
		if reg.Status != "pending" {
			return httpx.Conflict("ALREADY_REVIEWED", "Regularization request has already been processed")
		}
		if reg.UserID == caller.UserID {
			return httpx.Forbidden("Self-approval is strictly prohibited")
		}
		if !hasOrgScope && (reg.ManagerID == nil || *reg.ManagerID != caller.UserID) {
			return httpx.Forbidden("You can only review regularizations for your direct team members")
		}

		comment := trimPtr(in.Comment)
		updated, txErr := qtx.UpdateRegularizationDecision(ctx, sqlc.UpdateRegularizationDecisionParams{
			ID:              regID,
			Status:          nextStatus,
			ApproverID:      &caller.UserID,
			ApproverComment: comment,
		})
		if txErr != nil {
			return txErr
		}

		if isApprove {
			cIn := reg.RequestedClockIn
			if !cIn.Valid {
				cIn, _ = parseHHMMToPgTime("09:00")
			}
			cOut := reg.RequestedClockOut
			if !cOut.Valid {
				cOut, _ = parseHHMMToPgTime("17:00")
			}
			mIn, _ := pgTimeToMinutes(cIn)
			mOut, _ := pgTimeToMinutes(cOut)
			wMin := int32(max(0, mOut-mIn))

			if _, upErr := tx.Exec(ctx, `
				INSERT INTO attendance_records (
					org_id, user_id, date, clock_in_time, clock_out_time, work_minutes,
					status, approval_status, source, is_regularized, regularized_by, regularize_reason, updated_at
				) VALUES (
					$1, $2, $3::date, $4, $5, $6,
					'present', 'approved', 'manual', true, $7, $8, NOW()
				)
				ON CONFLICT (user_id, date) DO UPDATE
				SET clock_in_time = COALESCE($4, attendance_records.clock_in_time),
				    clock_out_time = COALESCE($5, attendance_records.clock_out_time),
				    work_minutes = $6,
				    status = 'present',
				    approval_status = 'approved',
				    is_regularized = true,
				    regularized_by = $7,
				    regularize_reason = $8,
				    updated_at = NOW()
			`, orgID, reg.UserID, dateStr(reg.Date), cIn, cOut, wMin, caller.UserID, reg.Reason); upErr != nil {
				return upErr
			}
		}

		res = ReviewAttendanceResultDto{
			ID:      updated.ID.String(),
			Status:  updated.Status,
			Comment: updated.ApproverComment,
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &res, nil
}

func (s *Service) ReviewOutsite(ctx context.Context, caller *middleware.CallerIdentity, recordID uuid.UUID, in ReviewDecisionBody) (*ReviewAttendanceResultDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	isApprove := strings.EqualFold(in.Action, "approve")
	nextStatus := "rejected"
	if isApprove {
		nextStatus = "approved"
	}

	hasOrgScope := caller.IsOrgAdmin || caller.HasPermission("employees:manage") ||
		(!strings.EqualFold(caller.Role, "manager") && caller.HasPermission("attendance:approve", "attendance:manage"))

	var res ReviewAttendanceResultDto
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		rec, txErr := qtx.GetOutsiteRecordForReview(ctx, sqlc.GetOutsiteRecordForReviewParams{
			ID:    recordID,
			OrgID: &orgID,
		})
		if txErr != nil {
			if errors.Is(txErr, pgx.ErrNoRows) {
				return httpx.NotFound("Outsite attendance record not found")
			}
			return txErr
		}
		if rec.UserID == caller.UserID {
			return httpx.Forbidden("Self-approval is strictly prohibited")
		}
		if !hasOrgScope && (rec.ManagerID == nil || *rec.ManagerID != caller.UserID) {
			return httpx.Forbidden("You can only review outsite punches for your direct team members")
		}

		comment := trimPtr(in.Comment)
		updated, txErr := qtx.UpdateOutsiteDecision(ctx, sqlc.UpdateOutsiteDecisionParams{
			ID:              recordID,
			ApprovalStatus:  nextStatus,
			ApprovedBy:      &caller.UserID,
			ApprovalComment: comment,
		})
		if txErr != nil {
			return txErr
		}

		action := "OUTSITE_REJECTED"
		sev := "warning"
		if isApprove {
			action = "OUTSITE_APPROVED"
			sev = "info"
		}
		auditComment := fmt.Sprintf("Outsite punch on %s for %s %s", dateStr(rec.Date), rec.EmployeeName, nextStatus)
		if txErr = qtx.InsertAttendanceAuditLog(ctx, sqlc.InsertAttendanceAuditLogParams{
			OrgID:        &orgID,
			ActorID:      &caller.UserID,
			TargetUserID: &rec.UserID,
			Action:       action,
			Severity:     sev,
			Comment:      &auditComment,
		}); txErr != nil {
			return txErr
		}

		res = ReviewAttendanceResultDto{
			ID:      updated.ID.String(),
			Status:  updated.ApprovalStatus,
			Comment: updated.ApprovalComment,
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &res, nil
}
