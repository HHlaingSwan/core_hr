package attendance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/modules/organization"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/netutil"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

// GetClockContext merges /summary, /branches, /shifts, /verification-settings, and /my-ip into 1 parallel endpoint.
func (s *Service) GetClockContext(ctx context.Context, caller *middleware.CallerIdentity, rawClientIP string) (*ClockContextDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	now := s.clock.Now()
	todayTime := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	todayPg := pgtype.Date{Time: todayTime, Valid: true}
	todayStr := todayTime.Format(timeutil.DateLayout)

	startMonth := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	endMonth := startMonth.AddDate(0, 1, -1)
	startPg := pgtype.Date{Time: startMonth, Valid: true}
	endPg := pgtype.Date{Time: endMonth, Valid: true}

	clientIP := netutil.NormalizeIP(rawClientIP)

	g, gctx := errgroup.WithContext(ctx)
	var (
		todayRec    *sqlc.GetTodayAttendanceByUserRow
		stats       sqlc.GetUserMonthAttendanceStatsRow
		workingDays int
		effShift    ShiftDto
		settings    *organization.AttendanceSettingsDto
		branches    []organization.BranchDto
	)

	g.Go(func() error {
		row, qErr := s.queries.GetTodayAttendanceByUser(gctx, sqlc.GetTodayAttendanceByUserParams{
			UserID: caller.UserID,
			Date:   todayPg,
		})
		if qErr == nil {
			todayRec = &row
			return nil
		}
		if errors.Is(qErr, pgx.ErrNoRows) {
			return nil
		}
		return qErr
	})

	g.Go(func() error {
		var qErr error
		stats, qErr = s.queries.GetUserMonthAttendanceStats(gctx, sqlc.GetUserMonthAttendanceStatsParams{
			UserID:    caller.UserID,
			StartDate: startPg,
			EndDate:   endPg,
		})
		return qErr
	})

	g.Go(func() error {
		const workingDaysSQL = `
			SELECT COUNT(*)::int
			FROM generate_series($1::date, $2::date, interval '1 day') AS days(work_day)
			LEFT JOIN LATERAL (
				SELECT s.working_days
				FROM shift_assignments sa
				INNER JOIN shifts s ON s.id = sa.shift_id
				WHERE sa.user_id = $3
				  AND s.org_id = $4
				  AND sa.effective_from <= days.work_day
				  AND (sa.effective_to IS NULL OR sa.effective_to >= days.work_day)
				ORDER BY sa.effective_from DESC
				LIMIT 1
			) assigned_shift ON true
			LEFT JOIN LATERAL (
				SELECT s.working_days
				FROM shifts s
				WHERE s.org_id = $4 AND s.is_default = true
				LIMIT 1
			) default_shift ON true
			WHERE lower(to_char(days.work_day, 'Dy')) = ANY(
				COALESCE(assigned_shift.working_days, default_shift.working_days, ARRAY['mon','tue','wed','thu','fri']::text[])
			)
			AND NOT EXISTS (
				SELECT 1
				FROM public_holidays holiday
				INNER JOIN users employee ON employee.id = $3
				WHERE holiday.date = days.work_day
				  AND holiday.org_id = $4
				  AND (holiday.branch_id IS NULL OR holiday.branch_id = employee.branch_id)
			);
		`
		return s.pool.QueryRow(
			gctx,
			workingDaysSQL,
			startMonth.Format(timeutil.DateLayout),
			endMonth.Format(timeutil.DateLayout),
			caller.UserID,
			orgID,
		).Scan(&workingDays)
	})

	g.Go(func() error {
		effShift = s.resolveEffectiveShift(gctx, orgID, caller.UserID, todayPg)
		return nil
	})

	g.Go(func() error {
		var qErr error
		settings, qErr = s.orgSvc.GetAttendanceSettings(gctx, orgID)
		return qErr
	})

	g.Go(func() error {
		var qErr error
		branches, qErr = s.orgSvc.ListBranches(gctx, orgID, false)
		return qErr
	})

	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("loading attendance clock context: %w", err)
	}

	var matchedBranchID, matchedBranchName *string
	ipMatched := false
	if settings.WifiIPCheck && clientIP != "" {
		if b := findBranchByIP(ctx, clientIP, branches); b != nil {
			ipMatched = true
			idCopy := b.ID
			nameCopy := b.Name
			matchedBranchID = &idCopy
			matchedBranchName = &nameCopy
		}
	}

	currentStatus := "not_checked_in"
	var todayDto *TodayPunchRecordDto
	if todayRec != nil {
		if todayRec.ClockInTime.Valid && !todayRec.ClockOutTime.Valid {
			currentStatus = "checked_in"
		} else if todayRec.ClockInTime.Valid && todayRec.ClockOutTime.Valid {
			currentStatus = "checked_out"
		}
		todayDto = &TodayPunchRecordDto{
			ID:             todayRec.ID.String(),
			Date:           dateStr(todayRec.Date),
			Status:         strings.ToLower(todayRec.Status),
			ApprovalStatus: strings.ToLower(todayRec.ApprovalStatus),
			ClockInTime:    pgTimePtrHHMM(todayRec.ClockInTime),
			ClockOutTime:   pgTimePtrHHMM(todayRec.ClockOutTime),
			WorkMinutes:    todayRec.WorkMinutes,
			WorkHours:      roundHours(todayRec.WorkMinutes),
			LateMinutes:    todayRec.LateMinutes,
			LocationName:   todayRec.LocationName,
			Note:           todayRec.Note,
		}
	}

	return &ClockContextDto{
		Date:          todayStr,
		CurrentStatus: currentStatus,
		TodayRecord:   todayDto,
		MonthSummary: MonthAttendanceStatsDto{
			TotalWorkingDays: workingDays,
			PresentDays:      stats.PresentCount,
			RemoteDays:       stats.RemoteCount,
			LateDays:         stats.LateCount,
			OnLeaveDays:      stats.OnLeaveCount,
			AbsentDays:       stats.AbsentCount,
			TotalWorkMinutes: stats.TotalMinutes,
			TotalWorkHours:   roundHours(stats.TotalMinutes),
		},
		EffectiveShift: effShift,
		Verification: ClockVerificationContextDto{
			GPSCheck:          settings.GPSCheck,
			WifiIPCheck:       settings.WifiIPCheck,
			CallerIP:          clientIP,
			IPMatched:         ipMatched,
			MatchedBranchID:   matchedBranchID,
			MatchedBranchName: matchedBranchName,
		},
		Branches: branches,
	}, nil
}

type punchVerificationResult struct {
	prompt            *RemotePromptDto
	verifiedBy        string
	verificationMsg   string
	isOutsideGeofence bool
	branchUUID        *uuid.UUID
	branchName        string
	distanceMeters    *int32
}

func (s *Service) verifyPunchLocation(
	ctx context.Context,
	orgID, userID uuid.UUID,
	punchType string,
	in PunchBody,
	rawClientIP string,
) (*punchVerificationResult, error) {
	clientIP := netutil.NormalizeIP(rawClientIP)
	settings, err := s.orgSvc.GetAttendanceSettings(ctx, orgID)
	if err != nil {
		return nil, err
	}

	res := &punchVerificationResult{
		verifiedBy:      "manual",
		verificationMsg: "Direct punch recorded (GPS and Wi-Fi IP verification disabled)",
	}

	if !settings.WifiIPCheck && !settings.GPSCheck {
		return res, nil
	}

	branches, err := s.orgSvc.ListBranches(ctx, orgID, false)
	if err != nil {
		return nil, err
	}

	hasConfiguredIPs := false
	for _, b := range branches {
		if len(b.AllowedIPs) > 0 {
			hasConfiguredIPs = true
			break
		}
	}

	var ipMatchedBranch *organization.BranchDto
	if settings.WifiIPCheck && clientIP != "" {
		ipMatchedBranch = findBranchByIP(ctx, clientIP, branches)
		if ipMatchedBranch != nil {
			bUUID, _ := uuid.Parse(ipMatchedBranch.ID)
			res.verifiedBy = "wifi_ip"
			res.branchUUID = &bUUID
			res.branchName = ipMatchedBranch.Name
			res.verificationMsg = fmt.Sprintf("Verified via Office Wi-Fi IP (%s) at %s", clientIP, ipMatchedBranch.Name)
			return res, nil
		}
	}

	if settings.WifiIPCheck && !settings.GPSCheck && ipMatchedBranch == nil {
		metaBytes, _ := json.Marshal(map[string]any{"punchType": punchType, "clientIp": clientIP, "deviceId": in.DeviceID})
		metaStr := string(metaBytes)
		comment := fmt.Sprintf("%s blocked outside allowed office Wi-Fi IP (%s)", punchType, clientIP)
		_ = s.queries.InsertAttendanceAuditLog(ctx, sqlc.InsertAttendanceAuditLogParams{
			OrgID:        &orgID,
			ActorID:      &userID,
			TargetUserID: &userID,
			Action:       "WIFI_IP_BLOCKED",
			Severity:     "warning",
			Comment:      &comment,
			Metadata:     &metaStr,
		})
		if hasConfiguredIPs {
			return nil, httpx.Forbidden(fmt.Sprintf("Office Wi-Fi required. Connect to your office Wi-Fi to continue (Detected IP: %s)", clientIP))
		}
		return nil, httpx.Forbidden(fmt.Sprintf("Office Wi-Fi IP check is enabled, but no office IP is configured yet (Detected IP: %s)", clientIP))
	}

	if settings.GPSCheck {
		if in.IsMockLocation {
			metaBytes, _ := json.Marshal(map[string]any{"punchType": punchType, "latitude": in.Latitude, "longitude": in.Longitude, "deviceId": in.DeviceID})
			metaStr := string(metaBytes)
			comment := fmt.Sprintf("Mock GPS / fake location blocked on %s", punchType)
			_ = s.queries.InsertAttendanceAuditLog(ctx, sqlc.InsertAttendanceAuditLogParams{
				OrgID:        &orgID,
				ActorID:      &userID,
				TargetUserID: &userID,
				Action:       "MOCK_GPS_BLOCKED",
				Severity:     "critical",
				Comment:      &comment,
				Metadata:     &metaStr,
			})
			return nil, httpx.Forbidden("Mock Location / Fake GPS detected. Punch blocked and incident logged.")
		}

		var matched *organization.BranchDto
		var nearest *organization.BranchDto
		minDist := int32(math.MaxInt32)

		if len(branches) > 0 && in.Latitude != nil && in.Longitude != nil {
			for i := range branches {
				b := &branches[i]
				dist := haversineMeters(*in.Latitude, *in.Longitude, b.Latitude, b.Longitude)
				if dist < minDist {
					minDist = dist
					nearest = b
				}
				if dist <= b.RadiusMeters {
					matched = b
					minDist = dist
					break
				}
			}
		}

		if minDist < math.MaxInt32 {
			dCopy := minDist
			res.distanceMeters = &dCopy
		}

		if matched != nil {
			bUUID, _ := uuid.Parse(matched.ID)
			res.verifiedBy = "gps"
			res.branchUUID = &bUUID
			res.branchName = matched.Name
			res.verificationMsg = fmt.Sprintf("Verified via GPS geofence (%dm from %s)", minDist, matched.Name)
			return res, nil
		}

		var nearestIDStr *string
		nearestName := "Office"
		if nearest != nil {
			idCopy := nearest.ID
			nearestIDStr = &idCopy
			nearestName = nearest.Name
			if bUUID, parseErr := uuid.Parse(nearest.ID); parseErr == nil {
				res.branchUUID = &bUUID
			}
		}

		if len(branches) > 0 && !in.IsRemoteConfirmed {
			distLabel := "unknown distance"
			if res.distanceMeters != nil {
				if *res.distanceMeters < 1000 {
					distLabel = fmt.Sprintf("%dm", *res.distanceMeters)
				} else {
					distLabel = fmt.Sprintf("%.1fkm", float64(*res.distanceMeters)/1000.0)
				}
			}
			res.prompt = &RemotePromptDto{
				NearestBranchID:   nearestIDStr,
				NearestBranchName: nearestName,
				DistanceMeters:    res.distanceMeters,
				CallerIP:          clientIP,
				Message:           fmt.Sprintf("You are outside office geofence (nearest: %s, %s away). Confirm remote/outsite punch?", nearestName, distLabel),
			}
			return res, nil
		}

		res.isOutsideGeofence = true
		res.verifiedBy = "remote"
		res.branchName = nearestName
		res.verificationMsg = "Remote / outsite punch recorded for review"
	}

	return res, nil
}

func (s *Service) CheckIn(ctx context.Context, caller *middleware.CallerIdentity, in PunchBody, rawClientIP string) (*PunchOutcomeDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	now := s.clock.Now()
	todayTime := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	todayPg := pgtype.Date{Time: todayTime, Valid: true}

	existing, existingErr := s.queries.GetTodayAttendanceByUser(ctx, sqlc.GetTodayAttendanceByUserParams{
		UserID: caller.UserID,
		Date:   todayPg,
	})
	if existingErr == nil {
		if existing.ClockInTime.Valid && !existing.ClockOutTime.Valid {
			return nil, httpx.BadRequest("ALREADY_CHECKED_IN", fmt.Sprintf("Already checked in today at %s", pgTimeHHMM(existing.ClockInTime, "")))
		}
		if existing.ClockInTime.Valid && existing.ClockOutTime.Valid {
			return nil, httpx.BadRequest("ATTENDANCE_COMPLETED", fmt.Sprintf("Today's attendance is already completed (checked out at %s)", pgTimeHHMM(existing.ClockOutTime, "")))
		}
	}

	ver, err := s.verifyPunchLocation(ctx, orgID, caller.UserID, "check_in", in, rawClientIP)
	if err != nil {
		return nil, err
	}
	if ver.prompt != nil {
		return &PunchOutcomeDto{
			Outcome: "prompt_required",
			Prompt:  ver.prompt,
		}, nil
	}

	effShift := s.resolveEffectiveShift(ctx, orgID, caller.UserID, todayPg)
	nowMin := now.Hour()*60 + now.Minute()
	startMin := hhmmToMinutes(effShift.StartTime)
	diffMin := int32(max(0, nowMin-startMin))
	lateMin := int32(0)
	status := "present"
	approvalStatus := "approved"

	if ver.isOutsideGeofence {
		status = "remote"
		approvalStatus = "pending"
	} else if diffMin > effShift.HalfDayThresholdMinutes {
		status = "half_day"
		lateMin = diffMin
	} else if diffMin > effShift.GracePeriodMinutes {
		status = "late"
		lateMin = diffMin
	}

	locName := "Direct Punch"
	switch ver.verifiedBy {
	case "wifi_ip":
		locName = fmt.Sprintf("%s (Wi-Fi IP)", ver.branchName)
	case "gps":
		locName = ver.branchName
	case "remote":
		if in.Address != nil && strings.TrimSpace(*in.Address) != "" {
			locName = strings.TrimSpace(*in.Address) + " (Outsite)"
		} else {
			locName = fmt.Sprintf("Outsite (near %s)", ver.branchName)
		}
	default:
		if in.Address != nil && strings.TrimSpace(*in.Address) != "" {
			locName = strings.TrimSpace(*in.Address)
		}
	}

	note := trimPtr(in.RemoteReason)
	if note == nil {
		note = trimPtr(in.Note)
	}

	latVal := 0.0
	if in.Latitude != nil {
		latVal = *in.Latitude
	}
	lngVal := 0.0
	if in.Longitude != nil {
		lngVal = *in.Longitude
	}
	var accPg pgtype.Numeric
	if in.Accuracy != nil {
		accPg = floatToNumeric(*in.Accuracy, 2)
	}

	var recLat, recLng, recAcc pgtype.Numeric
	var recIP *string
	source := "manual"
	if ver.verifiedBy == "wifi_ip" {
		ip := netutil.NormalizeIP(rawClientIP)
		recIP = &ip
		source = "ip_office"
	} else if ver.verifiedBy == "gps" || ver.verifiedBy == "remote" {
		if in.Latitude != nil {
			recLat = floatToNumeric(*in.Latitude, 7)
		}
		if in.Longitude != nil {
			recLng = floatToNumeric(*in.Longitude, 7)
		}
		recAcc = accPg
		source = "mobile_geo"
	}

	var saved sqlc.UpsertCheckInRecordRow
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if _, txErr := qtx.InsertAttendancePunch(ctx, sqlc.InsertAttendancePunchParams{
			OrgID:             &orgID,
			UserID:            caller.UserID,
			PunchType:         "check_in",
			PunchTime:         now.UTC(),
			Latitude:          floatToNumeric(latVal, 7),
			Longitude:         floatToNumeric(lngVal, 7),
			Accuracy:          accPg,
			DistanceMeters:    ver.distanceMeters,
			BranchID:          ver.branchUUID,
			IsOutsideGeofence: ver.isOutsideGeofence,
			IsMockLocation:    false,
			DeviceID:          trimPtr(in.DeviceID),
			Address:           trimPtr(in.Address),
			Note:              note,
		}); txErr != nil {
			return txErr
		}

		var txErr error
		saved, txErr = qtx.UpsertCheckInRecord(ctx, sqlc.UpsertCheckInRecordParams{
			OrgID:          &orgID,
			UserID:         caller.UserID,
			BranchID:       ver.branchUUID,
			Column4:        todayPg,
			Column5:        timeOfDayToPgTime(now),
			Status:         status,
			ApprovalStatus: approvalStatus,
			LateMinutes:    &lateMin,
			Latitude:       recLat,
			Longitude:      recLng,
			Accuracy:       recAcc,
			DeviceID:       trimPtr(in.DeviceID),
			IpAddress:      recIP,
			LocationName:   &locName,
			Source:         &source,
			Note:           note,
		})
		return txErr
	})
	if err != nil {
		return nil, fmt.Errorf("recording check-in: %w", err)
	}

	return &PunchOutcomeDto{
		Outcome: "recorded",
		Record: &RecordedPunchDto{
			TodayPunchRecordDto: TodayPunchRecordDto{
				ID:             saved.ID.String(),
				Date:           dateStr(saved.Date),
				Status:         saved.Status,
				ApprovalStatus: saved.ApprovalStatus,
				ClockInTime:    pgTimePtrHHMM(saved.ClockInTime),
				ClockOutTime:   pgTimePtrHHMM(saved.ClockOutTime),
				WorkMinutes:    saved.WorkMinutes,
				WorkHours:      roundHours(saved.WorkMinutes),
				LateMinutes:    saved.LateMinutes,
				LocationName:   saved.LocationName,
				Note:           saved.Note,
			},
			IsOutsideGeofence:   ver.isOutsideGeofence,
			VerifiedBy:          ver.verifiedBy,
			VerificationMessage: ver.verificationMsg,
		},
	}, nil
}

func (s *Service) CheckOut(ctx context.Context, caller *middleware.CallerIdentity, in PunchBody, rawClientIP string) (*PunchOutcomeDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	now := s.clock.Now()
	todayTime := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	todayPg := pgtype.Date{Time: todayTime, Valid: true}

	existing, err := s.queries.GetTodayAttendanceByUser(ctx, sqlc.GetTodayAttendanceByUserParams{
		UserID: caller.UserID,
		Date:   todayPg,
	})
	if err != nil || !existing.ClockInTime.Valid {
		return nil, httpx.BadRequest("NOT_CHECKED_IN", "Cannot check out without an active check-in record for today")
	}
	if existing.ClockOutTime.Valid {
		return nil, httpx.BadRequest("ALREADY_CHECKED_OUT", fmt.Sprintf("Already checked out today at %s", pgTimeHHMM(existing.ClockOutTime, "")))
	}

	ver, err := s.verifyPunchLocation(ctx, orgID, caller.UserID, "check_out", in, rawClientIP)
	if err != nil {
		return nil, err
	}
	if ver.prompt != nil {
		return &PunchOutcomeDto{
			Outcome: "prompt_required",
			Prompt:  ver.prompt,
		}, nil
	}

	effShift := s.resolveEffectiveShift(ctx, orgID, caller.UserID, todayPg)
	inMin, _ := pgTimeToMinutes(existing.ClockInTime)
	outMin := now.Hour()*60 + now.Minute()
	workMinutes := int32(max(0, outMin-inMin))
	endMin := hhmmToMinutes(effShift.EndTime)
	undertimeMin := int32(max(0, endMin-outMin))

	note := trimPtr(in.RemoteReason)
	if note == nil {
		note = trimPtr(in.Note)
	}

	latVal := 0.0
	if in.Latitude != nil {
		latVal = *in.Latitude
	}
	lngVal := 0.0
	if in.Longitude != nil {
		lngVal = *in.Longitude
	}
	var accPg pgtype.Numeric
	if in.Accuracy != nil {
		accPg = floatToNumeric(*in.Accuracy, 2)
	}

	var updated sqlc.UpdateCheckOutRecordRow
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if _, txErr := qtx.InsertAttendancePunch(ctx, sqlc.InsertAttendancePunchParams{
			OrgID:             &orgID,
			UserID:            caller.UserID,
			PunchType:         "check_out",
			PunchTime:         now.UTC(),
			Latitude:          floatToNumeric(latVal, 7),
			Longitude:         floatToNumeric(lngVal, 7),
			Accuracy:          accPg,
			DistanceMeters:    ver.distanceMeters,
			BranchID:          ver.branchUUID,
			IsOutsideGeofence: ver.isOutsideGeofence,
			IsMockLocation:    false,
			DeviceID:          trimPtr(in.DeviceID),
			Address:           trimPtr(in.Address),
			Note:              note,
		}); txErr != nil {
			return txErr
		}

		var txErr error
		updated, txErr = qtx.UpdateCheckOutRecord(ctx, sqlc.UpdateCheckOutRecordParams{
			ID:               existing.ID,
			WorkMinutes:      &workMinutes,
			UndertimeMinutes: &undertimeMin,
			ClockOutTime:     timeOfDayToPgTime(now),
			Note:             note,
		})
		return txErr
	})
	if err != nil {
		return nil, fmt.Errorf("recording check-out: %w", err)
	}

	return &PunchOutcomeDto{
		Outcome: "recorded",
		Record: &RecordedPunchDto{
			TodayPunchRecordDto: TodayPunchRecordDto{
				ID:             updated.ID.String(),
				Date:           dateStr(updated.Date),
				Status:         updated.Status,
				ApprovalStatus: updated.ApprovalStatus,
				ClockInTime:    pgTimePtrHHMM(updated.ClockInTime),
				ClockOutTime:   pgTimePtrHHMM(updated.ClockOutTime),
				WorkMinutes:    updated.WorkMinutes,
				WorkHours:      roundHours(updated.WorkMinutes),
				LateMinutes:    updated.LateMinutes,
				LocationName:   updated.LocationName,
				Note:           updated.Note,
			},
			IsOutsideGeofence:   ver.isOutsideGeofence,
			VerifiedBy:          ver.verifiedBy,
			VerificationMessage: ver.verificationMsg,
		},
	}, nil
}

func (s *Service) ProxyPunch(ctx context.Context, caller *middleware.CallerIdentity, in ProxyPunchBody) (*TodayPunchRecordDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	// Block standard employees from executing proxy punches even if legacy seed granted attendance:manage
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin && !caller.HasPermission("attendance:approve", "employees:manage") {
		return nil, httpx.Forbidden("Standard employees cannot execute proxy punches")
	}

	targetID, err := uuid.Parse(in.TargetUserID)
	if err != nil {
		return nil, httpx.ValidationError("Invalid targetUserId")
	}
	branchID, err := uuid.Parse(in.BranchID)
	if err != nil {
		return nil, httpx.ValidationError("Invalid branchId")
	}

	targetEmp, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	hasOrgScope := caller.IsOrgAdmin || caller.HasPermission("employees:manage") ||
		(!strings.EqualFold(caller.Role, "manager") && caller.HasPermission("attendance:manage"))
	if !hasOrgScope && (targetEmp.ManagerID == nil || *targetEmp.ManagerID != caller.UserID) {
		return nil, httpx.Forbidden("You can only submit proxy punches for your direct team members")
	}

	branch, err := s.queries.GetBranchByID(ctx, sqlc.GetBranchByIDParams{ID: branchID, OrgID: &orgID})
	if err != nil || !branch.IsActive {
		return nil, httpx.BadRequest("INVALID_BRANCH", "Selected office branch not found or is inactive")
	}

	now := s.clock.Now()
	targetDateT := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	if in.Date != nil && strings.TrimSpace(*in.Date) != "" {
		targetDateT, err = timeutil.ParseISODate(strings.TrimSpace(*in.Date))
		if err != nil {
			return nil, httpx.ValidationError("Invalid date (expected YYYY-MM-DD)")
		}
	}
	targetDatePg := pgtype.Date{Time: targetDateT, Valid: true}

	punchTimePg := timeOfDayToPgTime(now)
	if in.Time != nil && strings.TrimSpace(*in.Time) != "" {
		punchTimePg, err = parseHHMMToPgTime(*in.Time)
		if err != nil {
			return nil, httpx.ValidationError("Invalid time (expected HH:mm)")
		}
	}

	remark := fmt.Sprintf("[Proxy Punch by %s] %s", caller.Email, strings.TrimSpace(in.Reason))
	var clockInStr, clockOutStr *string
	tStr := pgTimeHHMM(punchTimePg, "09:00")
	if in.PunchType == "check_in" {
		clockInStr = &tStr
	} else {
		clockOutStr = &tStr
	}

	return s.upsertManualRecord(ctx, caller, orgID, targetID, targetEmp.Name, targetDatePg, ManualOverrideBody{
		ClockInTime:  clockInStr,
		ClockOutTime: clockOutStr,
		Reason:       remark,
	}, &branch.ID, branch.Name)
}

func findBranchByIP(ctx context.Context, clientIP string, branches []organization.BranchDto) *organization.BranchDto {
	for i := range branches {
		b := &branches[i]
		for _, allowed := range b.AllowedIPs {
			if netutil.MatchIPEntry(ctx, clientIP, allowed) {
				return b
			}
		}
	}
	return nil
}
