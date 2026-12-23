package attendance

import (
	"context"
	"errors"
	"fmt"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/modules/organization"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

var defaultWorkingDays = []string{"mon", "tue", "wed", "thu", "fri"}

type Service struct {
	pool    *pgxpool.Pool
	queries *sqlc.Queries
	orgSvc  *organization.Service
	clock   *timeutil.Clock
}

func NewService(pool *pgxpool.Pool, queries *sqlc.Queries, orgSvc *organization.Service, clock *timeutil.Clock) *Service {
	return &Service{
		pool:    pool,
		queries: queries,
		orgSvc:  orgSvc,
		clock:   clock,
	}
}

func defaultShiftDto(orgID uuid.UUID) ShiftDto {
	return ShiftDto{
		ID:                      nil,
		OrgID:                   orgID.String(),
		Name:                    "Standard Office Shift",
		StartTime:               "09:00",
		EndTime:                 "17:00",
		GracePeriodMinutes:      15,
		HalfDayThresholdMinutes: 120,
		WorkingDays:             slices.Clone(defaultWorkingDays),
		BreakMinutes:            60,
		IsDefault:               true,
	}
}

func (s *Service) resolveEffectiveShift(ctx context.Context, orgID, userID uuid.UUID, datePg pgtype.Date) ShiftDto {
	if assigned, err := s.queries.GetAssignedShiftForUserDate(ctx, sqlc.GetAssignedShiftForUserDateParams{
		UserID:     userID,
		OrgID:      &orgID,
		TargetDate: datePg,
	}); err == nil {
		idStr := assigned.ID.String()
		return ShiftDto{
			ID:                      &idStr,
			OrgID:                   orgID.String(),
			Name:                    assigned.Name,
			StartTime:               pgTimeHHMM(assigned.StartTime, "09:00"),
			EndTime:                 pgTimeHHMM(assigned.EndTime, "17:00"),
			GracePeriodMinutes:      assigned.GracePeriodMinutes,
			HalfDayThresholdMinutes: assigned.HalfDayThresholdMinutes,
			WorkingDays:             normalizeWorkingDays(assigned.WorkingDays),
			BreakMinutes:            assigned.BreakMinutes,
			IsDefault:               assigned.IsDefault,
		}
	}

	if def, err := s.queries.GetDefaultOrgShift(ctx, &orgID); err == nil {
		idStr := def.ID.String()
		return ShiftDto{
			ID:                      &idStr,
			OrgID:                   orgID.String(),
			Name:                    def.Name,
			StartTime:               pgTimeHHMM(def.StartTime, "09:00"),
			EndTime:                 pgTimeHHMM(def.EndTime, "17:00"),
			GracePeriodMinutes:      def.GracePeriodMinutes,
			HalfDayThresholdMinutes: def.HalfDayThresholdMinutes,
			WorkingDays:             normalizeWorkingDays(def.WorkingDays),
			BreakMinutes:            def.BreakMinutes,
			IsDefault:               def.IsDefault,
		}
	}

	return defaultShiftDto(orgID)
}

func (s *Service) ListShifts(ctx context.Context, orgID uuid.UUID) (*ShiftsCatalogDto, error) {
	rows, err := s.queries.ListOrgShifts(ctx, &orgID)
	if err != nil {
		return nil, fmt.Errorf("listing shifts: %w", err)
	}

	shifts := make([]ShiftDto, 0, len(rows))
	var defShift *ShiftDto
	for _, r := range rows {
		idStr := r.ID.String()
		dto := ShiftDto{
			ID:                      &idStr,
			OrgID:                   orgID.String(),
			Name:                    r.Name,
			StartTime:               pgTimeHHMM(r.StartTime, "09:00"),
			EndTime:                 pgTimeHHMM(r.EndTime, "17:00"),
			GracePeriodMinutes:      r.GracePeriodMinutes,
			HalfDayThresholdMinutes: r.HalfDayThresholdMinutes,
			WorkingDays:             normalizeWorkingDays(r.WorkingDays),
			BreakMinutes:            r.BreakMinutes,
			IsDefault:               r.IsDefault,
		}
		shifts = append(shifts, dto)
		if r.IsDefault && defShift == nil {
			dCopy := dto
			defShift = &dCopy
		}
	}

	if defShift == nil {
		fallback := defaultShiftDto(orgID)
		defShift = &fallback
	}

	return &ShiftsCatalogDto{
		DefaultShift: *defShift,
		Shifts:       shifts,
	}, nil
}

// CreateShift uses safe pointer defaults so omitted optional integer fields never coerce to NaN / 500.
func (s *Service) CreateShift(ctx context.Context, orgID uuid.UUID, in CreateShiftBody) (*ShiftDto, error) {
	name := strings.TrimSpace(in.Name)
	startPg, err := parseHHMMToPgTime(in.StartTime)
	if err != nil {
		return nil, httpx.ValidationError("Invalid startTime (expected HH:mm)")
	}
	endPg, err := parseHHMMToPgTime(in.EndTime)
	if err != nil {
		return nil, httpx.ValidationError("Invalid endTime (expected HH:mm)")
	}

	grace := int32(15)
	if in.GracePeriodMinutes != nil {
		grace = max(*in.GracePeriodMinutes, 0)
	}
	halfDay := int32(120)
	if in.HalfDayThresholdMinutes != nil {
		halfDay = max(*in.HalfDayThresholdMinutes, 15)
	}
	breakMin := int32(60)
	if in.BreakMinutes != nil {
		breakMin = max(*in.BreakMinutes, 0)
	}
	workDays := normalizeWorkingDays(in.WorkingDays)

	existing, err := s.queries.ListOrgShifts(ctx, &orgID)
	if err != nil {
		return nil, err
	}
	shouldBeDefault := in.IsDefault || len(existing) == 0

	var created sqlc.InsertOrgShiftRow
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if shouldBeDefault {
			if txErr := qtx.ClearOrgDefaultShifts(ctx, &orgID); txErr != nil {
				return txErr
			}
		}
		var txErr error
		created, txErr = qtx.InsertOrgShift(ctx, sqlc.InsertOrgShiftParams{
			OrgID:                   &orgID,
			Name:                    name,
			Column3:                 startPg,
			Column4:                 endPg,
			GracePeriodMinutes:      grace,
			HalfDayThresholdMinutes: halfDay,
			WorkingDays:             workDays,
			BreakMinutes:            breakMin,
			IsDefault:               shouldBeDefault,
		})
		return txErr
	})
	if err != nil {
		return nil, fmt.Errorf("creating shift: %w", err)
	}

	idStr := created.ID.String()
	return &ShiftDto{
		ID:                      &idStr,
		OrgID:                   orgID.String(),
		Name:                    created.Name,
		StartTime:               pgTimeHHMM(created.StartTime, "09:00"),
		EndTime:                 pgTimeHHMM(created.EndTime, "17:00"),
		GracePeriodMinutes:      created.GracePeriodMinutes,
		HalfDayThresholdMinutes: created.HalfDayThresholdMinutes,
		WorkingDays:             normalizeWorkingDays(created.WorkingDays),
		BreakMinutes:            created.BreakMinutes,
		IsDefault:               created.IsDefault,
	}, nil
}

func (s *Service) UpdateShift(ctx context.Context, orgID, shiftID uuid.UUID, in UpdateShiftBody) (*ShiftDto, error) {
	existing, err := s.queries.GetOrgShiftByID(ctx, sqlc.GetOrgShiftByIDParams{
		ID:    shiftID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Shift not found")
		}
		return nil, err
	}

	name := existing.Name
	if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		name = strings.TrimSpace(*in.Name)
	}
	startPg := existing.StartTime
	if in.StartTime != nil {
		startPg, err = parseHHMMToPgTime(*in.StartTime)
		if err != nil {
			return nil, httpx.ValidationError("Invalid startTime (expected HH:mm)")
		}
	}
	endPg := existing.EndTime
	if in.EndTime != nil {
		endPg, err = parseHHMMToPgTime(*in.EndTime)
		if err != nil {
			return nil, httpx.ValidationError("Invalid endTime (expected HH:mm)")
		}
	}
	grace := existing.GracePeriodMinutes
	if in.GracePeriodMinutes != nil {
		grace = max(*in.GracePeriodMinutes, 0)
	}
	halfDay := existing.HalfDayThresholdMinutes
	if in.HalfDayThresholdMinutes != nil {
		halfDay = max(*in.HalfDayThresholdMinutes, 15)
	}
	breakMin := existing.BreakMinutes
	if in.BreakMinutes != nil {
		breakMin = max(*in.BreakMinutes, 0)
	}
	workDays := existing.WorkingDays
	if len(in.WorkingDays) > 0 {
		workDays = normalizeWorkingDays(in.WorkingDays)
	}
	isDef := existing.IsDefault
	if in.IsDefault != nil {
		isDef = *in.IsDefault
	}

	var updated sqlc.UpdateOrgShiftRow
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if isDef && !existing.IsDefault {
			if txErr := qtx.ClearOrgDefaultShifts(ctx, &orgID); txErr != nil {
				return txErr
			}
		}
		var txErr error
		updated, txErr = qtx.UpdateOrgShift(ctx, sqlc.UpdateOrgShiftParams{
			ID:                      shiftID,
			OrgID:                   &orgID,
			Name:                    name,
			Column4:                 startPg,
			Column5:                 endPg,
			GracePeriodMinutes:      grace,
			HalfDayThresholdMinutes: halfDay,
			WorkingDays:             workDays,
			BreakMinutes:            breakMin,
			IsDefault:               isDef,
		})
		return txErr
	})
	if err != nil {
		return nil, fmt.Errorf("updating shift: %w", err)
	}

	idStr := updated.ID.String()
	return &ShiftDto{
		ID:                      &idStr,
		OrgID:                   orgID.String(),
		Name:                    updated.Name,
		StartTime:               pgTimeHHMM(updated.StartTime, "09:00"),
		EndTime:                 pgTimeHHMM(updated.EndTime, "17:00"),
		GracePeriodMinutes:      updated.GracePeriodMinutes,
		HalfDayThresholdMinutes: updated.HalfDayThresholdMinutes,
		WorkingDays:             normalizeWorkingDays(updated.WorkingDays),
		BreakMinutes:            updated.BreakMinutes,
		IsDefault:               updated.IsDefault,
	}, nil
}

func (s *Service) DeleteShift(ctx context.Context, orgID, shiftID uuid.UUID) (*httpx.DeletedIDDto, error) {
	existing, err := s.queries.GetOrgShiftByID(ctx, sqlc.GetOrgShiftByIDParams{
		ID:    shiftID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Shift not found")
		}
		return nil, err
	}
	if existing.IsDefault {
		return nil, httpx.BadRequest("DEFAULT_SHIFT_PROTECTED", "Cannot delete the active default shift; assign another default shift first")
	}

	if err := s.queries.DeleteOrgShift(ctx, sqlc.DeleteOrgShiftParams{
		ID:    shiftID,
		OrgID: &orgID,
	}); err != nil {
		return nil, fmt.Errorf("deleting shift: %w", err)
	}
	return &httpx.DeletedIDDto{ID: shiftID.String()}, nil
}

// --- Shared Time, Distance & Numeric Helpers ---

func normalizeWorkingDays(in []string) []string {
	if len(in) == 0 {
		return slices.Clone(defaultWorkingDays)
	}
	valid := map[string]bool{"sun": true, "mon": true, "tue": true, "wed": true, "thu": true, "fri": true, "sat": true}
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, d := range in {
		lower := strings.ToLower(strings.TrimSpace(d))
		if len(lower) >= 3 {
			lower = lower[:3]
		}
		if valid[lower] {
			if _, dup := seen[lower]; !dup {
				seen[lower] = struct{}{}
				out = append(out, lower)
			}
		}
	}
	if len(out) == 0 {
		return slices.Clone(defaultWorkingDays)
	}
	return out
}

func parseHHMMToPgTime(raw string) (pgtype.Time, error) {
	trimmed := strings.TrimSpace(raw)
	parts := strings.Split(trimmed, ":")
	if len(parts) < 2 || len(parts) > 3 {
		return pgtype.Time{}, fmt.Errorf("invalid time %q", raw)
	}
	h, err1 := strconv.Atoi(parts[0])
	m, err2 := strconv.Atoi(parts[1])
	sec := 0
	var err3 error
	if len(parts) == 3 {
		sec, err3 = strconv.Atoi(parts[2])
	}
	if err1 != nil || err2 != nil || err3 != nil || h < 0 || h > 23 || m < 0 || m > 59 || sec < 0 || sec > 59 {
		return pgtype.Time{}, fmt.Errorf("invalid time %q", raw)
	}
	micros := int64(h*3600+m*60+sec) * 1_000_000
	return pgtype.Time{Microseconds: micros, Valid: true}, nil
}

func timeOfDayToPgTime(t time.Time) pgtype.Time {
	micros := int64(t.Hour()*3600+t.Minute()*60+t.Second()) * 1_000_000
	return pgtype.Time{Microseconds: micros, Valid: true}
}

func pgTimeToMinutes(t pgtype.Time) (int, bool) {
	if !t.Valid {
		return 0, false
	}
	totalSec := int(t.Microseconds / 1_000_000)
	return totalSec / 60, true
}

func pgTimeHHMM(t pgtype.Time, fallback string) string {
	if !t.Valid {
		return fallback
	}
	totalSec := t.Microseconds / 1_000_000
	h := (totalSec / 3600) % 24
	m := (totalSec % 3600) / 60
	return fmt.Sprintf("%02d:%02d", h, m)
}

func pgTimePtrHHMM(t pgtype.Time) *string {
	if !t.Valid {
		return nil
	}
	s := pgTimeHHMM(t, "")
	return &s
}

func hhmmToMinutes(hhmm string) int {
	parts := strings.Split(hhmm, ":")
	if len(parts) < 2 {
		return 9 * 60
	}
	h, _ := strconv.Atoi(parts[0])
	m, _ := strconv.Atoi(parts[1])
	return h*60 + m
}

func haversineMeters(lat1, lon1, lat2, lon2 float64) int32 {
	const earthRadius = 6371000.0
	toRad := func(deg float64) float64 { return deg * math.Pi / 180.0 }
	dLat := toRad(lat2 - lat1)
	dLon := toRad(lon2 - lon1)
	a := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(toRad(lat1))*math.Cos(toRad(lat2))*math.Sin(dLon/2)*math.Sin(dLon/2)
	c := 2 * math.Atan2(math.Sqrt(a), math.Sqrt(1-a))
	return int32(math.Round(earthRadius * c))
}

func floatToNumeric(val float64, scale int32) pgtype.Numeric {
	var mult float64 = 1
	for range scale {
		mult *= 10
	}
	return pgtype.Numeric{
		Int:   big.NewInt(int64(math.Round(val * mult))),
		Exp:   -scale,
		Valid: true,
	}
}

func roundHours(minutes int32) float64 {
	return math.Round((float64(minutes)/60.0)*100) / 100
}

func dateStr(d pgtype.Date) string {
	if !d.Valid {
		return ""
	}
	return d.Time.Format(timeutil.DateLayout)
}

func trimPtr(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	if t == "" {
		return nil
	}
	return &t
}

func uuidPtrStr(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}
