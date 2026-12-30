/**
 * Compact permission code map for auth responses (/api/auth/login, /api/auth/me)
 * so raw internal permission names are not shown in browser DevTools.
 * Backend RBAC checks continue to use the canonical long codes from DB/Redis.
 */
export const PERMISSION_LONG_TO_SHORT: Record<string, string> = {
  "*": "p00", // * -> p00 (wildcard / full access)
  "employees:view": "p01", // employees:view -> p01
  "employees:manage": "p02", // employees:manage -> p02
  "employees:suspend": "p03", // employees:suspend -> p03
  "employees:delete": "p04", // employees:delete -> p04
  "employees:reset_password": "p05", // employees:reset_password -> p05
  "employees:salary:view": "p06", // employees:salary:view -> p06
  "attendance:view": "p07", // attendance:view -> p07
  "attendance:punch": "p08", // attendance:punch -> p08
  "attendance:manage": "p09", // attendance:manage -> p09
  "attendance:approve": "p10", // attendance:approve -> p10
  "shifts:manage": "p11", // shifts:manage -> p11
  "leaves:view": "p12", // leaves:view -> p12
  "leaves:apply": "p13", // leaves:apply -> p13
  "leaves:approve": "p14", // leaves:approve -> p14
  "leaves:override": "p15", // leaves:override -> p15
  "payroll:view": "p16", // payroll:view -> p16
  "payroll:process": "p17", // payroll:process -> p17
  "claims:view": "p18", // claims:view -> p18
  "claims:submit": "p19", // claims:submit -> p19
  "claims:approve": "p20", // claims:approve -> p20
  "roles:view": "p21", // roles:view -> p21
  "roles:manage": "p22", // roles:manage -> p22
  "announcements:view": "p23", // announcements:view -> p23
  "announcements:manage": "p24", // announcements:manage -> p24
  "reports:view": "p25", // reports:view -> p25
  "audit:view": "p26", // audit:view -> p26
  "notifications:send": "p27", // notifications:send -> p27
  "leaves:records": "p28", // leaves:records -> p28
};

/**
 * Encodes canonical permission codes into short codes for client responses.
 * Unknown codes are returned unchanged.
 */
export function encodePermissions(permissions: string[] = []): string[] {
  return permissions.map((code) => PERMISSION_LONG_TO_SHORT[code] ?? code);
}
