package auth

import "strings"

var permissionLongToShort = map[string]string{
	"*":                        "p00",
	"employees:view":           "p01",
	"employees:manage":         "p02",
	"employees:suspend":        "p03",
	"employees:delete":         "p04",
	"employees:reset_password": "p05",
	"employees:salary:view":    "p06",
	"attendance:view":          "p07",
	"attendance:punch":         "p08",
	"attendance:manage":        "p09",
	"attendance:approve":       "p10",
	"shifts:manage":            "p11",
	"leaves:view":              "p12",
	"leaves:apply":             "p13",
	"leaves:approve":           "p14",
	"leaves:override":          "p15",
	"payroll:view":             "p16",
	"payroll:process":          "p17",
	"claims:view":              "p18",
	"claims:submit":            "p19",
	"claims:approve":           "p20",
	"roles:view":               "p21",
	"roles:manage":             "p22",
	"announcements:view":       "p23",
	"announcements:manage":     "p24",
	"reports:view":             "p25",
	"audit:view":               "p26",
	"notifications:send":       "p27",
	"leaves:records":           "p28",
}

var permissionShortToLong = func() map[string]string {
	m := make(map[string]string, len(permissionLongToShort))
	for long, short := range permissionLongToShort {
		m[short] = long
	}
	return m
}()

// EncodePermissions maps canonical permission codes to compact wire codes (p00..p27)
// while passing custom org-defined permission codes through unchanged.
func EncodePermissions(codes []string) []string {
	if len(codes) == 0 {
		return []string{}
	}
	out := make([]string, len(codes))
	for i, c := range codes {
		if short, ok := permissionLongToShort[c]; ok {
			out[i] = short
		} else {
			out[i] = c
		}
	}
	return out
}

// DecodePermissions maps compact wire codes (p00..p27) back to canonical permission codes
// while passing canonical or custom permission codes through unchanged.
func DecodePermissions(codes []string) []string {
	if len(codes) == 0 {
		return []string{}
	}
	out := make([]string, len(codes))
	for i, c := range codes {
		if long, ok := permissionShortToLong[c]; ok {
			out[i] = long
		} else {
			out[i] = c
		}
	}
	return out
}

// EncodePermissionFlags encodes the keys of a permission flag map to compact wire codes.
func EncodePermissionFlags(flags map[string]int) map[string]int {
	if len(flags) == 0 {
		return nil
	}
	out := make(map[string]int, len(flags))
	for k, v := range flags {
		if short, ok := permissionLongToShort[k]; ok {
			out[short] = v
		} else {
			out[k] = v
		}
	}
	return out
}

// NormalizeRole standardizes user role codes to lowercase snake_case across /api/v1.
func NormalizeRole(rawRole string, isOrgAdmin bool) string {
	r := strings.ToLower(strings.TrimSpace(rawRole))
	if r == "superadmin" {
		return "superadmin"
	}
	if isOrgAdmin || r == "org_admin" || r == "admin" {
		return "org_admin"
	}
	switch r {
	case "hr", "manager", "director", "c_level":
		return r
	case "payroll", "finance":
		return "payroll"
	case "":
		return "employee"
	default:
		return r
	}
}
