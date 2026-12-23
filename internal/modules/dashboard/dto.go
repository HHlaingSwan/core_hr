package dashboard

import "github.com/HHlaingSwan/core_hr/internal/platform/httpx"

type SnapshotCountsDto struct {
	Employees *int `json:"employees"`
	CheckedIn *int `json:"checkedIn"`
	OnLeave   *int `json:"onLeave"`
}

type PendingQueueCountsDto struct {
	Leaves                int `json:"leaves"`
	AttendanceCorrections int `json:"attendanceCorrections"`
	OutsitePunches        int `json:"outsitePunches"`
	Claims                int `json:"claims"`
}

type PendingLeaveCardDto struct {
	ID        string `json:"id"`
	Employee  string `json:"employee"`
	LeaveType string `json:"leaveType"`
	StartDate string `json:"startDate"`
}

type PersonOutCardDto struct {
	ID        string `json:"id"`
	Employee  string `json:"employee"`
	LeaveType string `json:"leaveType"`
	EndDate   string `json:"endDate"`
}

type UpcomingHolidayDto struct {
	Name string `json:"name"`
	Date string `json:"date"`
}

// DashboardSummaryDto unifies Web /home/dashboard KPIs and Mobile /home/overview into one single-CTE payload.
type DashboardSummaryDto struct {
	Date          string                `json:"date"`
	Audience      string                `json:"audience" doc:"employee | manager | executive | hr | org_admin"`
	Snapshot      SnapshotCountsDto     `json:"snapshot"`
	Pending       PendingQueueCountsDto `json:"pending"`
	PendingLeaves []PendingLeaveCardDto `json:"pendingLeaves"`
	PeopleOut     []PersonOutCardDto    `json:"peopleOut"`
	Holidays      []UpcomingHolidayDto  `json:"holidays"`
}

type GetSummaryInput struct{}

type GetSummaryOutput struct {
	Body httpx.Response[DashboardSummaryDto]
}

type AttendanceTrendPointDto struct {
	Date    string `json:"date"`
	Present int    `json:"present"`
	Late    int    `json:"late"`
	OnLeave int    `json:"onLeave"`
}

type DepartmentPresenceDto struct {
	Department string `json:"department"`
	Total      int    `json:"total"`
	Present    int    `json:"present"`
}

type DashboardAnalyticsDto struct {
	Range              string                    `json:"range"`
	StartDate          string                    `json:"startDate"`
	EndDate            string                    `json:"endDate"`
	AttendanceTrend    []AttendanceTrendPointDto `json:"attendanceTrend"`
	DepartmentPresence []DepartmentPresenceDto   `json:"departmentPresence"`
}

type GetAnalyticsInput struct {
	Range string `query:"range" default:"14d" enum:"7d,14d,30d"`
}

type GetAnalyticsOutput struct {
	Body httpx.Response[DashboardAnalyticsDto]
}
