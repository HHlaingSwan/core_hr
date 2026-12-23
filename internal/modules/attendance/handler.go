package attendance

import (
	"context"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
)

type Handler struct {
	svc   *Service
	guard *middleware.Guard
}

func NewHandler(svc *Service, guard *middleware.Guard) *Handler {
	return &Handler{svc: svc, guard: guard}
}

func (h *Handler) RegisterRoutes(api huma.API) {
	sec := []map[string][]string{{"bearerAuth": {}}}
	shiftRoles := []string{"admin", "hr", "c_level"}
	viewRoles := []string{"admin", "hr", "manager", "director", "c_level", "payroll", "finance"}
	approveRoles := []string{"admin", "hr", "manager", "c_level"}
	overrideRoles := []string{"admin", "hr", "c_level"}

	// --- Merged Clock Context & Punches ---

	huma.Register(api, huma.Operation{
		OperationID: "getAttendanceClockContext",
		Method:      http.MethodGet,
		Path:        "/api/v1/attendance/clock-context",
		Summary:     "Merged 4-in-1 time-clock payload: today record, month stats, effective shift, IP/GPS verification, and branches",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, _ *GetClockContextInput) (*GetClockContextOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.GetClockContext(ctx, caller, httpx.ClientIPFromContext(ctx))
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetClockContextOutput{Body: httpx.Response[ClockContextDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "checkIn",
		Method:      http.MethodPost,
		Path:        "/api/v1/attendance/check-in",
		Summary:     "Record check-in punch with Wi-Fi IP / GPS geofence verification and tagged prompt outcome",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *PunchInput) (*PunchOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CheckIn(ctx, caller, input.Body, httpx.ClientIPFromContext(ctx))
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &PunchOutput{Body: httpx.Response[PunchOutcomeDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "checkOut",
		Method:      http.MethodPost,
		Path:        "/api/v1/attendance/check-out",
		Summary:     "Record check-out punch with Wi-Fi IP / GPS geofence verification and tagged prompt outcome",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *PunchInput) (*PunchOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CheckOut(ctx, caller, input.Body, httpx.ClientIPFromContext(ctx))
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &PunchOutput{Body: httpx.Response[PunchOutcomeDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "proxyPunch",
		Method:      http.MethodPost,
		Path:        "/api/v1/attendance/proxy-punch",
		Summary:     "Manager/HR proxy check-in or check-out on behalf of an employee",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *ProxyPunchInput) (*ProxyPunchOutput, error) {
		caller, err := h.guard.Authorize(ctx, approveRoles, []string{"attendance:approve", "attendance:manage"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ProxyPunch(ctx, caller, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ProxyPunchOutput{Body: httpx.Response[TodayPunchRecordDto]{Data: *res}}, nil
	})

	// --- History, Merged Daily Roster, Employee Month & Split Monthly Attendance Summary ---

	huma.Register(api, huma.Operation{
		OperationID: "getMyAttendanceHistory",
		Method:      http.MethodGet,
		Path:        "/api/v1/attendance/me/history",
		Summary:     "Fetch authenticated employee's own monthly attendance records",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *MyHistoryInput) (*MyHistoryOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.GetMyHistory(ctx, caller.UserID, input.Month)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &MyHistoryOutput{Body: httpx.Response[[]AttendanceRecordRowDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listDailyAttendanceRecords",
		Method:      http.MethodGet,
		Path:        "/api/v1/attendance/records",
		Summary:     "Unified daily attendance records and live status counts (replaces /team and /daily-logs)",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *ListDailyRecordsInput) (*DailyRecordsWithCountsOutput, error) {
		caller, err := h.guard.Authorize(ctx, viewRoles, []string{"attendance:view", "attendance:approve"})
		if err != nil {
			return nil, err
		}
		data, meta, err := h.svc.ListDailyRecords(ctx, caller, *input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		out := &DailyRecordsWithCountsOutput{}
		out.Body.Data = *data
		out.Body.Meta = *meta
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getEmployeeMonthlyAttendance",
		Method:      http.MethodGet,
		Path:        "/api/v1/attendance/employees/{userId}",
		Summary:     "Fetch monthly attendance calendar for a specific employee",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *GetEmployeeMonthInput) (*GetEmployeeMonthOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.UserID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid userId")
		}
		res, err := h.svc.GetEmployeeMonth(ctx, caller, targetID, input.Month)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetEmployeeMonthOutput{Body: httpx.Response[EmployeeMonthPayloadDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listMonthlyAttendanceSummary",
		Method:      http.MethodGet,
		Path:        "/api/v1/attendance/monthly-summary",
		Summary:     "Paginated monthly attendance matrix (split from payroll — zero salary/bank fields)",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *ListMonthlySummaryInput) (*ListMonthlySummaryOutput, error) {
		caller, err := h.guard.Authorize(ctx, viewRoles, []string{"attendance:view", "attendance:manage"})
		if err != nil {
			return nil, err
		}
		if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin && !caller.HasPermission("employees:view", "employees:manage") {
			return nil, httpx.Forbidden("Organization attendance summary requires 'employees:view' permission")
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		data, meta, err := h.svc.ListMonthlySummary(ctx, orgID, *input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		out := &ListMonthlySummaryOutput{}
		out.Body.Data = *data
		out.Body.Meta = *meta
		return out, nil
	})

	// --- Manual Overrides, Reset Day & Bulk Import ---

	huma.Register(api, huma.Operation{
		OperationID: "upsertManualAttendanceOverride",
		Method:      http.MethodPut,
		Path:        "/api/v1/attendance/records/{userId}/{date}",
		Summary:     "Create or update an attendance record manually with audit trail",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *ManualOverrideInput) (*ManualOverrideOutput, error) {
		caller, err := h.guard.Authorize(ctx, overrideRoles, []string{"attendance:manage"})
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.UserID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid userId")
		}
		res, err := h.svc.ManualOverride(ctx, caller, targetID, input.Date, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ManualOverrideOutput{Body: httpx.Response[TodayPunchRecordDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resetAttendanceDay",
		Method:      http.MethodDelete,
		Path:        "/api/v1/attendance/records/{userId}/{date}",
		Summary:     "Reset an employee's attendance day back to unmarked (query reason, no DELETE body)",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *ResetDayInput) (*ResetDayOutput, error) {
		caller, err := h.guard.Authorize(ctx, overrideRoles, []string{"attendance:manage"})
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.UserID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid userId")
		}
		res, err := h.svc.ResetDay(ctx, caller, targetID, input.Date, input.Reason)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ResetDayOutput{Body: httpx.Response[ResetDayResultDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "bulkOverrideAttendance",
		Method:      http.MethodPost,
		Path:        "/api/v1/attendance/records/bulk-override",
		Summary:     "Bulk import or override monthly attendance records",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *BulkOverrideInput) (*BulkOverrideOutput, error) {
		caller, err := h.guard.Authorize(ctx, overrideRoles, []string{"attendance:manage"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.BulkOverride(ctx, caller, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &BulkOverrideOutput{Body: httpx.Response[BulkOverrideResultDto]{Data: *res}}, nil
	})

	// --- Regularizations & Outsite Review ---

	huma.Register(api, huma.Operation{
		OperationID:   "createAttendanceRegularization",
		Method:        http.MethodPost,
		Path:          "/api/v1/attendance/regularizations",
		Summary:       "Submit an attendance clock regularization request",
		Tags:          []string{"Attendance"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateRegularizationInput) (*CreateRegularizationOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CreateRegularization(ctx, caller, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreateRegularizationOutput{Body: httpx.Response[RegularizationDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listMyAttendanceRegularizations",
		Method:      http.MethodGet,
		Path:        "/api/v1/attendance/regularizations/me",
		Summary:     "List authenticated employee's own regularization requests",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, _ *ListMyRegularizationsInput) (*ListMyRegularizationsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListMyRegularizations(ctx, caller.UserID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListMyRegularizationsOutput{Body: httpx.Response[[]RegularizationDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reviewAttendanceRegularization",
		Method:      http.MethodPost,
		Path:        "/api/v1/attendance/regularizations/{id}/review",
		Summary:     "Approve or reject an attendance regularization request",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *ReviewAttendanceItemInput) (*ReviewAttendanceItemOutput, error) {
		caller, err := h.guard.Authorize(ctx, approveRoles, []string{"attendance:approve"})
		if err != nil {
			return nil, err
		}
		regID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid regularization ID")
		}
		res, err := h.svc.ReviewRegularization(ctx, caller, regID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ReviewAttendanceItemOutput{Body: httpx.Response[ReviewAttendanceResultDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reviewOutsiteAttendance",
		Method:      http.MethodPost,
		Path:        "/api/v1/attendance/outsite/{id}/review",
		Summary:     "Approve or reject an outsite/remote attendance punch",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *ReviewAttendanceItemInput) (*ReviewAttendanceItemOutput, error) {
		caller, err := h.guard.Authorize(ctx, approveRoles, []string{"attendance:approve"})
		if err != nil {
			return nil, err
		}
		recID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid attendance record ID")
		}
		res, err := h.svc.ReviewOutsite(ctx, caller, recID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ReviewAttendanceItemOutput{Body: httpx.Response[ReviewAttendanceResultDto]{Data: *res}}, nil
	})

	// --- Shifts CRUD ---

	huma.Register(api, huma.Operation{
		OperationID: "listShifts",
		Method:      http.MethodGet,
		Path:        "/api/v1/attendance/shifts",
		Summary:     "List organization work shifts and active default shift",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, _ *ListShiftsInput) (*ListShiftsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListShifts(ctx, orgID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListShiftsOutput{Body: httpx.Response[ShiftsCatalogDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createShift",
		Method:        http.MethodPost,
		Path:          "/api/v1/attendance/shifts",
		Summary:       "Create a work shift (optionally setting isDefault: true)",
		Tags:          []string{"Attendance"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateShiftInput) (*CreateShiftOutput, error) {
		caller, err := h.guard.Authorize(ctx, shiftRoles, []string{"shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CreateShift(ctx, orgID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreateShiftOutput{Body: httpx.Response[ShiftDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateShift",
		Method:      http.MethodPatch,
		Path:        "/api/v1/attendance/shifts/{id}",
		Summary:     "Update a work shift",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateShiftInput) (*UpdateShiftOutput, error) {
		caller, err := h.guard.Authorize(ctx, shiftRoles, []string{"shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		shiftID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid shift ID")
		}
		res, err := h.svc.UpdateShift(ctx, orgID, shiftID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateShiftOutput{Body: httpx.Response[ShiftDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deleteShift",
		Method:      http.MethodDelete,
		Path:        "/api/v1/attendance/shifts/{id}",
		Summary:     "Delete a non-default work shift",
		Tags:        []string{"Attendance"},
		Security:    sec,
	}, func(ctx context.Context, input *DeleteShiftInput) (*DeleteShiftOutput, error) {
		caller, err := h.guard.Authorize(ctx, shiftRoles, []string{"shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		shiftID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid shift ID")
		}
		res, err := h.svc.DeleteShift(ctx, orgID, shiftID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &DeleteShiftOutput{Body: httpx.Response[httpx.DeletedIDDto]{Data: *res}}, nil
	})
}
