import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import bcrypt from "bcryptjs";
import { config } from "../config/index";
import * as schema from "./schema/index";
import { fetchMyanmarGazetteHolidays } from "../modules/leaves/holidaySync.service";
import {
  DEFAULT_PERMISSIONS,
  DEFAULT_MODULE_ACCESS_RULES,
  seedOrgDefaultRoles,
} from "../modules/roles/roles.routes";

async function seed() {
  const client = postgres(config.databaseUrl, {
    max: 1,
  });
  const db = drizzle(client, { schema });

  console.log("Seeding Work Hub local PostgreSQL database...");

  // 1. Clear existing seed data safely in order of foreign key dependencies
  await db.delete(schema.notifications);
  await db.delete(schema.userDevices);
  await db.delete(schema.announcementReads);
  await db.delete(schema.announcements);
  await db.delete(schema.payslipItems);
  await db.delete(schema.payslips);
  await db.delete(schema.payRuns);
  await db.delete(schema.employeeLoans);
  await db.delete(schema.leaveAuditLogs);
  await db.delete(schema.leaveRequests);
  await db.delete(schema.leaveBalances);
  await db.delete(schema.publicHolidays);
  await db.delete(schema.attendancePunches);
  await db.delete(schema.attendanceRecords);
  await db.delete(schema.shiftAssignments);
  await db.delete(schema.shifts);
  await db.delete(schema.refreshTokens);
  await db.delete(schema.userRoles);
  await db.delete(schema.users);
  await db.delete(schema.moduleAccessRules);
  await db.delete(schema.rolePermissions);
  await db.delete(schema.roles);
  await db.delete(schema.officeLocations);
  await db.delete(schema.departments);
  await db.delete(schema.organizations);

  // 1b. Seed Default System Permissions
  for (const p of DEFAULT_PERMISSIONS) {
    await db
      .insert(schema.permissions)
      .values({
        code: p.code,
        name: p.name,
        description: p.description,
        module: p.module,
      })
      .onConflictDoNothing();
  }
  console.log(`✓ Seeded ${DEFAULT_PERMISSIONS.length} system permissions`);

  // 1c. Seed Default System Module Access Matrix Rules (orgId: null)
  for (const rule of DEFAULT_MODULE_ACCESS_RULES) {
    await db.insert(schema.moduleAccessRules).values({
      orgId: null,
      moduleKey: rule.moduleKey,
      mode: rule.mode,
      requiredPermissions: rule.requiredPermissions,
      matchMode: rule.matchMode,
      fallbackRoles: rule.fallbackRoles,
    });
  }
  console.log(
    `✓ Seeded ${DEFAULT_MODULE_ACCESS_RULES.length} default module access rules`,
  );

  // 2. Insert Organization (Multi-tenant Root)
  const [acmeOrg] = await db
    .insert(schema.organizations)
    .values({
      name: "Acme Corporation Myanmar Ltd.",
      code: "ACME-MM",
      currency: "MMK",
      taxId: "TAX-MM-9872134",
      phone: "+95 1 230 4567",
      address: "Silicon Tower, Level 4, Kabar Aye Pagoda Road, Bahan, Yangon",
    })
    .returning();

  console.log(`✓ Organization created: ${acmeOrg.name} (${acmeOrg.code})`);

  // 3. Insert Multiple Office Locations (4 Facilities)
  // Office 1: Yangon HQ - M Tower
  const [yangonHq] = await db
    .insert(schema.officeLocations)
    .values({
      orgId: acmeOrg.id,
      name: "Yangon HQ - M Tower",
      code: "YGN-HQ",
      latitude: "16.8236000",
      longitude: "96.1309000",
      radiusMeters: 200,
      address: "M Tower, 381 Pyay Road, Kamayut Township, Yangon",
      isActive: true,
    })
    .returning();

  // Office 2: Mandalay Office - 73rd Street
  const [mandalayBranch] = await db
    .insert(schema.officeLocations)
    .values({
      orgId: acmeOrg.id,
      name: "Mandalay Office - 73rd Street Tech Center",
      code: "MDY-01",
      latitude: "21.9750000",
      longitude: "96.0836000",
      radiusMeters: 200,
      address:
        "73rd Street (between 30th & 31st Street), Chanayethazan, Mandalay",
      isActive: true,
    })
    .returning();

  // Office 3: Naypyitaw Call Center - Railway Station Hub
  const [naypyitawCallCenter] = await db
    .insert(schema.officeLocations)
    .values({
      orgId: acmeOrg.id,
      name: "Naypyitaw Call Center - Railway Station Hub",
      code: "NPT-CC",
      latitude: "19.8355000",
      longitude: "96.1965000",
      radiusMeters: 200,
      address: "Near Naypyitaw Central Railway Station, Pobbathiri, Naypyitaw",
      isActive: true,
    })
    .returning();

  // Office 4: Operation & Development Office - Near Ocean Supercenter
  const [oceanOpsDev] = await db
    .insert(schema.officeLocations)
    .values({
      orgId: acmeOrg.id,
      name: "Operation & Development Office - Housing 2",
      code: "OPS-DEV",
      latitude: "19.805327347734696",
      longitude: "96.15392109048683",
      radiusMeters: 200,
      address:
        "Operation & Development Office - Near Ocean Supercenter, Housing 2, Pyinmana, Naypyitaw",
      isActive: true,
    })
    .returning();

  console.log(
    `✓ 4 Offices created: ${yangonHq.name}, ${mandalayBranch.name}, ${naypyitawCallCenter.name}, ${oceanOpsDev.name}`,
  );

  // 4. Insert Departments
  const [execDept] = await db
    .insert(schema.departments)
    .values({
      orgId: acmeOrg.id,
      name: "Executive Management",
      code: "EXEC",
    })
    .returning();

  const [engDept] = await db
    .insert(schema.departments)
    .values({
      orgId: acmeOrg.id,
      name: "Product Engineering",
      code: "ENG",
    })
    .returning();

  const [hrDept] = await db
    .insert(schema.departments)
    .values({
      orgId: acmeOrg.id,
      name: "Human Resources",
      code: "HR",
    })
    .returning();

  const [finDept] = await db
    .insert(schema.departments)
    .values({
      orgId: acmeOrg.id,
      name: "Finance & Payroll",
      code: "FIN",
    })
    .returning();

  // 4b. Seed the 8 standard system roles for Acme Corporation
  const orgRolesMap = await seedOrgDefaultRoles(acmeOrg.id, db);
  console.log(`✓ Seeded 8 default system roles for Acme Corporation`);

  // 5. Seed Myanmar Statutory Public Holidays dynamically for current calendar year
  const currentYear = new Date().getFullYear();
  const holidays = await fetchMyanmarGazetteHolidays(currentYear);
  const holidayRows = holidays
    .filter((h) => /^\d{4}-\d{2}-\d{2}$/.test(h.date))
    .map((h) => ({
      orgId: acmeOrg.id,
      name: h.name,
      date: h.date,
      year: h.year,
      isSubstitute: false,
    }));
  await db.insert(schema.publicHolidays).values(holidayRows);
  console.log(
    `✓ Seeded ${holidayRows.length} Myanmar statutory public holidays (Dynamic Feed for ${currentYear})`,
  );

  // 6. Hash password
  const passwordHash = await bcrypt.hash("password123", 10);

  // 6b. Insert Platform SuperAdmin (Global SaaS Root - orgId: null)
  const [platformSuperadmin] = await db
    .insert(schema.users)
    .values({
      orgId: null,
      isOrgAdmin: false,
      employeeCode: "PLATFORM-SA-0001",
      name: "Global Platform SuperAdmin",
      email: "superadmin@omnihr.com",
      passwordHash,
      phone: "+95 9 000 000 000",
      role: "superadmin",
      designation: "SaaS Platform SuperAdmin",
      employmentType: "Platform",
      active: true,
    })
    .returning();

  console.log(
    `✓ Platform SuperAdmin provisioned: ${platformSuperadmin.email} (role: superadmin, orgId: null)`,
  );

  // 7. Insert Hierarchy of 8 Corporate Users with 100% English Business Names
  // 1. Organization Administrator (Master Root Tenant Admin)
  const [orgAdmin] = await db
    .insert(schema.users)
    .values({
      orgId: acmeOrg.id,
      isOrgAdmin: true,
      branchId: yangonHq.id,
      employeeCode: "ORG-0001",
      name: "Org Admin",
      email: "orgadmin@omnihr.com",
      passwordHash,
      phone: "+95 9 111 000 001",
      role: "org_admin",
      roleId: orgRolesMap.get("org_admin"),
      departmentId: execDept.id,
      departmentName: "Executive Management",
      designation: "Organization Administrator",
      employmentType: "Permanent",
      startDate: "2018-01-01",
      baseSalary: "9500000.00",
      nrcNumber: "12/BAHTA(N)000001",
      ssbNumber: "SSB-1001-0001",
    })
    .returning();

  // 2. Managing Director (Board of Directors)
  const [director] = await db
    .insert(schema.users)
    .values({
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "DIR-0001",
      name: "Ko Kyaw",
      email: "director@omnihr.com",
      passwordHash,
      phone: "+95 9 111 222 333",
      role: "director",
      roleId: orgRolesMap.get("director"),
      departmentId: execDept.id,
      departmentName: "Executive Management",
      designation: "Managing Director / Board Member",
      managerId: orgAdmin.id,
      managerName: orgAdmin.name,
      employmentType: "Permanent",
      startDate: "2018-01-01",
      baseSalary: "8500000.00",
      nrcNumber: "12/BAHTA(N)012345",
      ssbNumber: "SSB-1001-9988",
    })
    .returning();

  // 3. Chief Executive Officer (C-Level Executive Suite)
  const [ceo] = await db
    .insert(schema.users)
    .values({
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "CEO-0001",
      name: "Ko Min",
      email: "ceo@omnihr.com",
      passwordHash,
      phone: "+95 9 111 222 444",
      role: "c_level",
      roleId: orgRolesMap.get("c_level"),
      departmentId: execDept.id,
      departmentName: "Executive Management",
      designation: "Chief Executive Officer",
      managerId: director.id,
      managerName: director.name,
      employmentType: "Permanent",
      startDate: "2018-06-01",
      baseSalary: "8000000.00",
      nrcNumber: "12/BAHTA(N)012346",
      ssbNumber: "SSB-1001-9989",
    })
    .returning();

  // 4. IT & Operations Administrator
  const [adminUser] = await db
    .insert(schema.users)
    .values({
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "ADM-0001",
      name: "Nandar",
      email: "admin@omnihr.com",
      passwordHash,
      phone: "+95 9 111 333 555",
      role: "admin",
      roleId: orgRolesMap.get("admin"),
      departmentId: execDept.id,
      departmentName: "Executive Management",
      designation: "IT & Operations Admin",
      managerId: ceo.id,
      managerName: ceo.name,
      employmentType: "Permanent",
      startDate: "2019-01-15",
      baseSalary: "4000000.00",
      nrcNumber: "12/BAHTA(N)012399",
      ssbNumber: "SSB-1001-9990",
    })
    .returning();

  // 5. Human Resources Lead
  const [hrUser] = await db
    .insert(schema.users)
    .values({
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "HR-0001",
      name: "Thinzar",
      email: "hr@omnihr.com",
      passwordHash,
      phone: "+95 9 555 666 777",
      role: "hr",
      roleId: orgRolesMap.get("hr"),
      departmentId: hrDept.id,
      departmentName: hrDept.name,
      designation: "HR Compliance Lead",
      managerId: ceo.id,
      managerName: ceo.name,
      employmentType: "Permanent",
      startDate: "2019-03-01",
      baseSalary: "3800000.00",
      nrcNumber: "12/DAGAMA(N)098765",
      ssbNumber: "SSB-2019-5566",
    })
    .returning();

  // 6. Finance & Payroll Specialist
  const [financeUser] = await db
    .insert(schema.users)
    .values({
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "FIN-0001",
      name: "Linn Linn",
      email: "finance@omnihr.com",
      passwordHash,
      phone: "+95 9 333 444 555",
      role: "finance",
      roleId: orgRolesMap.get("finance"),
      departmentId: finDept.id,
      departmentName: finDept.name,
      designation: "Finance & Payroll Specialist",
      managerId: ceo.id,
      managerName: ceo.name,
      employmentType: "Permanent",
      startDate: "2021-05-15",
      baseSalary: "3200000.00",
      nrcNumber: "12/AHLANA(N)012456",
      ssbNumber: "SSB-2021-3344",
    })
    .returning();

  // 7. Engineering Team Lead (Manager)
  const [manager] = await db
    .insert(schema.users)
    .values({
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "MGR-0001",
      name: "Ko Sone",
      email: "manager@omnihr.com",
      passwordHash,
      phone: "+95 9 789 432100",
      avatarUrl:
        "https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=200&auto=format&fit=crop&q=80",
      role: "manager",
      roleId: orgRolesMap.get("manager"),
      departmentId: engDept.id,
      departmentName: engDept.name,
      designation: "Engineering Team Lead",
      managerId: ceo.id,
      managerName: ceo.name,
      employmentType: "Permanent",
      startDate: "2020-02-10",
      baseSalary: "4500000.00",
      allowances: "500000.00",
      hourlyRate: "24038.46",
      bankName: "KBZ Bank",
      bankAccountNumber: "021-987-654321",
      nrcNumber: "12/LAKANA(N)045612",
      ssbNumber: "SSB-2020-1122",
    })
    .returning();

  // 8. Senior Software Engineer (Employee)
  const [employee] = await db
    .insert(schema.users)
    .values({
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "EMP-0001",
      name: "Chaw Chaw",
      email: "employee@omnihr.com",
      passwordHash,
      phone: "+95 9 234 890123",
      avatarUrl:
        "https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=200&auto=format&fit=crop&q=80",
      role: "employee",
      roleId: orgRolesMap.get("employee"),
      departmentId: engDept.id,
      departmentName: engDept.name,
      designation: "Senior Software Engineer",
      managerId: manager.id,
      managerName: manager.name,
      employmentType: "Permanent",
      startDate: "2023-04-15",
      baseSalary: "2200000.00",
      allowances: "200000.00",
      hourlyRate: "11538.46",
      bankName: "KBZ Bank",
      bankAccountNumber: "018-123-456789",
      nrcNumber: "12/KAMAYA(N)078901",
      ssbNumber: "SSB-2023-4455",
    })
    .returning();

  // 9. Additional Team Members across Engineering, HR, and Finance for realistic Org Chart
  const [empMinKhant, empSuSu, empMayThu, empKyawZin] = await db.insert(schema.users).values([
    {
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: mandalayBranch.id,
      employeeCode: "EMP-0002",
      name: "Ko Min Khant",
      email: "min.khant@omnihr.com",
      passwordHash,
      phone: "+95 9 441 223 344",
      role: "employee",
      roleId: orgRolesMap.get("employee"),
      departmentId: engDept.id,
      departmentName: engDept.name,
      designation: "Backend & Cloud Engineer",
      managerId: manager.id,
      managerName: manager.name,
      employmentType: "Permanent",
      startDate: "2023-08-01",
      baseSalary: "2400000.00",
      allowances: "200000.00",
      active: true,
    },
    {
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: oceanOpsDev.id,
      employeeCode: "EMP-0003",
      name: "Su Su Hlaing",
      email: "susu.hlaing@omnihr.com",
      passwordHash,
      phone: "+95 9 442 556 677",
      role: "employee",
      roleId: orgRolesMap.get("employee"),
      departmentId: engDept.id,
      departmentName: engDept.name,
      designation: "Frontend & Mobile Developer",
      managerId: manager.id,
      managerName: manager.name,
      employmentType: "Permanent",
      startDate: "2024-01-15",
      baseSalary: "1900000.00",
      allowances: "150000.00",
      active: true,
    },
    {
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "HR-0002",
      name: "May Thu Aung",
      email: "may.aung@omnihr.com",
      passwordHash,
      phone: "+95 9 551 778 899",
      role: "employee",
      roleId: orgRolesMap.get("employee"),
      departmentId: hrDept.id,
      departmentName: hrDept.name,
      designation: "People Operations Associate",
      managerId: hrUser.id,
      managerName: hrUser.name,
      employmentType: "Permanent",
      startDate: "2023-11-01",
      baseSalary: "1600000.00",
      allowances: "120000.00",
      active: true,
    },
    {
      orgId: acmeOrg.id,
      isOrgAdmin: false,
      branchId: yangonHq.id,
      employeeCode: "FIN-0002",
      name: "Kyaw Zin Htet",
      email: "kyaw.htet@omnihr.com",
      passwordHash,
      phone: "+95 9 331 990 011",
      role: "employee",
      roleId: orgRolesMap.get("employee"),
      departmentId: finDept.id,
      departmentName: finDept.name,
      designation: "Payroll & Tax Accountant",
      managerId: financeUser.id,
      managerName: financeUser.name,
      employmentType: "Permanent",
      startDate: "2023-06-15",
      baseSalary: "1850000.00",
      allowances: "150000.00",
      active: true,
    },
  ]).returning();

  console.log(
    `✓ 8 English-named Corporate Users created: ${orgAdmin.email}, ${director.email}, ${ceo.email}, ${adminUser.email}, ${hrUser.email}, ${financeUser.email}, ${manager.email}, ${employee.email}`,
  );

  // Sync all seeded users' primary roleId into user_roles junction table
  const seededUsersWithRoles = await db
    .select({ id: schema.users.id, roleId: schema.users.roleId })
    .from(schema.users);
  const userRoleRows = seededUsersWithRoles
    .filter((u): u is { id: string; roleId: string } => Boolean(u.roleId))
    .map((u) => ({ userId: u.id, roleId: u.roleId }));
  if (userRoleRows.length > 0) {
    await db.insert(schema.userRoles).values(userRoleRows).onConflictDoNothing();
    console.log(`✓ Synced ${userRoleRows.length} user_roles assignments`);
  }

  // 8. Insert Leave Balances for Sarah Jenkins
  await db.insert(schema.leaveBalances).values([
    {
      orgId: acmeOrg.id,
      userId: employee.id,
      leaveType: "Annual",
      year: currentYear,
      allocatedDays: "20.00",
      usedDays: "6.00",
      pendingDays: "1.00",
      carriedOverDays: "0.00",
    },
    {
      orgId: acmeOrg.id,
      userId: employee.id,
      leaveType: "Sick",
      year: currentYear,
      allocatedDays: "12.00",
      usedDays: "2.00",
      pendingDays: "0.00",
      carriedOverDays: "0.00",
    },
    {
      orgId: acmeOrg.id,
      userId: employee.id,
      leaveType: "Casual",
      year: currentYear,
      allocatedDays: "6.00",
      usedDays: "1.00",
      pendingDays: "0.00",
      carriedOverDays: "0.00",
    },
    {
      orgId: acmeOrg.id,
      userId: employee.id,
      leaveType: "Unpaid",
      year: currentYear,
      allocatedDays: "30.00",
      usedDays: "0.00",
      pendingDays: "0.00",
      carriedOverDays: "0.00",
    },
  ]);

  // 9. Insert Leave Requests (N+1 Waterfall Approver = David Thorne)
  await db.insert(schema.leaveRequests).values([
    {
      orgId: acmeOrg.id,
      code: "LR-2026-001",
      userId: employee.id,
      leaveType: "Annual",
      startDate: "2026-11-27",
      endDate: "2026-11-28",
      daysCount: "2.00",
      isHalfDay: false,
      reason: "Family gathering for holiday weekend.",
      status: "pending_manager",
      approverId: manager.id,
    },
    {
      orgId: acmeOrg.id,
      code: "LR-2026-002",
      userId: employee.id,
      leaveType: "Sick",
      startDate: "2026-10-18",
      endDate: "2026-10-19",
      daysCount: "2.00",
      isHalfDay: false,
      reason: "Seasonal flu with doctor consultation.",
      status: "approved",
      approverId: manager.id,
      managerComment: "Get well soon!",
    },
  ]);

  // 10. Insert Attendance Records (Today's live team roster + recent history)
  const todayDateStr = new Date().toISOString().split("T")[0];
  const yesterdayDate = new Date();
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterdayDateStr = yesterdayDate.toISOString().split("T")[0];

  await db.insert(schema.attendanceRecords).values([
    {
      orgId: acmeOrg.id,
      userId: employee.id,
      branchId: yangonHq.id,
      date: todayDateStr,
      status: "present",
      clockInTime: "08:55:00",
      clockOutTime: null,
      workMinutes: 0,
      lateMinutes: 0,
      undertimeMinutes: 0,
      locationName: yangonHq.name,
      source: "mobile_geo",
    },
    {
      orgId: acmeOrg.id,
      userId: empMinKhant.id,
      branchId: mandalayBranch.id,
      date: todayDateStr,
      status: "remote",
      clockInTime: "09:02:00",
      clockOutTime: null,
      workMinutes: 0,
      lateMinutes: 0,
      undertimeMinutes: 0,
      locationName: "Remote Check-In (Mandalay)",
      source: "mobile_geo",
      note: "Working from client site",
    },
    {
      orgId: acmeOrg.id,
      userId: empSuSu.id,
      branchId: oceanOpsDev.id,
      date: todayDateStr,
      status: "late",
      clockInTime: "09:24:00",
      clockOutTime: null,
      workMinutes: 0,
      lateMinutes: 24,
      undertimeMinutes: 0,
      locationName: oceanOpsDev.name,
      source: "mobile_geo",
    },
    {
      orgId: acmeOrg.id,
      userId: manager.id,
      branchId: yangonHq.id,
      date: todayDateStr,
      status: "present",
      clockInTime: "08:45:00",
      clockOutTime: null,
      workMinutes: 0,
      lateMinutes: 0,
      undertimeMinutes: 0,
      locationName: yangonHq.name,
      source: "mobile_geo",
    },
    {
      orgId: acmeOrg.id,
      userId: hrUser.id,
      branchId: yangonHq.id,
      date: todayDateStr,
      status: "present",
      clockInTime: "08:50:00",
      clockOutTime: null,
      workMinutes: 0,
      lateMinutes: 0,
      undertimeMinutes: 0,
      locationName: yangonHq.name,
      source: "mobile_geo",
    },
    {
      orgId: acmeOrg.id,
      userId: empMayThu.id,
      branchId: yangonHq.id,
      date: todayDateStr,
      status: "present",
      clockInTime: "08:59:00",
      clockOutTime: null,
      workMinutes: 0,
      lateMinutes: 0,
      undertimeMinutes: 0,
      locationName: yangonHq.name,
      source: "mobile_geo",
    },
    {
      orgId: acmeOrg.id,
      userId: financeUser.id,
      branchId: yangonHq.id,
      date: todayDateStr,
      status: "remote",
      clockInTime: "09:00:00",
      clockOutTime: null,
      workMinutes: 0,
      lateMinutes: 0,
      undertimeMinutes: 0,
      locationName: "Remote Check-In (Yangon)",
      source: "mobile_geo",
    },
    {
      orgId: acmeOrg.id,
      userId: empKyawZin.id,
      branchId: yangonHq.id,
      date: todayDateStr,
      status: "present",
      clockInTime: "08:52:00",
      clockOutTime: null,
      workMinutes: 0,
      lateMinutes: 0,
      undertimeMinutes: 0,
      locationName: yangonHq.name,
      source: "mobile_geo",
    },
    {
      orgId: acmeOrg.id,
      userId: employee.id,
      branchId: yangonHq.id,
      date: yesterdayDateStr,
      status: "present",
      clockInTime: "08:58:00",
      clockOutTime: "17:30:00",
      workMinutes: 512,
      lateMinutes: 0,
      undertimeMinutes: 0,
      locationName: yangonHq.name,
      source: "mobile_geo",
    },
  ]);

  // Raw physical punch audit log
  await db.insert(schema.attendancePunches).values([
    {
      orgId: acmeOrg.id,
      userId: employee.id,
      branchId: yangonHq.id,
      punchType: "check_in",
      punchTime: new Date("2026-11-20T08:58:00Z"),
      latitude: "16.8409100",
      longitude: "96.1735100",
      distanceMeters: 12,
      isOutsideGeofence: false,
      isMockLocation: false,
      deviceId: "Pixel-8-Pro-9812",
    },
  ]);

  // 11. Insert Pay Run & Payslip (MMK Currency)
  const [payRun] = await db
    .insert(schema.payRuns)
    .values({
      orgId: acmeOrg.id,
      month: 10,
      year: currentYear,
      cutoffDate: `${currentYear}-10-25`,
      payDate: `${currentYear}-10-31`,
      totalGross: "2618077.00",
      totalDeductions: "48000.00",
      totalNet: "2570077.00",
      totalSsbEmployer: "9000.00",
      totalSsbEmployee: "6000.00",
      totalTax: "42000.00",
      status: "approved",
      approvedBy: ceo.id,
    })
    .returning();

  const [payslip] = await db
    .insert(schema.payslips)
    .values({
      orgId: acmeOrg.id,
      payRunId: payRun.id,
      userId: employee.id,
      month: 10,
      year: currentYear,
      monthName: `October ${currentYear}`,
      payDate: `${currentYear}-10-31`,
      baseSalary: "2200000.00",
      allowances: "200000.00",
      overtimeHours: "10.00",
      overtimePay: "218077.00",
      claimsReimbursement: "45000.00",
      grossEarnings: "2663077.00",
      ssbEmployee: "6000.00", // Myanmar SSB 2% capped at 6,000 MMK
      ssbEmployer: "9000.00", // Myanmar SSB 3% capped at 9,000 MMK
      incomeTax: "42000.00",
      loanInstallment: "0.00",
      totalDeductions: "48000.00",
      netPay: "2615077.00",
      currency: "MMK",
      status: "Paid",
      bankName: "KBZ Bank",
      bankAccountMasked: "•••• •••• •••• 6789",
    })
    .returning();

  await db.insert(schema.payslipItems).values([
    {
      payslipId: payslip.id,
      name: "Basic Salary",
      amount: "2200000.00",
      category: "Earning",
    },
    {
      payslipId: payslip.id,
      name: "Transport & Housing Allowance",
      amount: "200000.00",
      category: "Earning",
    },
    {
      payslipId: payslip.id,
      name: "Overtime (10 hrs @ 2.0x)",
      amount: "218077.00",
      category: "Earning",
    },
    {
      payslipId: payslip.id,
      name: "Myanmar Social Security (SSB 2%)",
      amount: "6000.00",
      category: "Deduction",
    },
    {
      payslipId: payslip.id,
      name: "Personal Income Tax Withholding",
      amount: "42000.00",
      category: "Deduction",
    },
  ]);

  // 12. Insert Announcements
  await db.insert(schema.announcements).values([
    {
      orgId: acmeOrg.id,
      authorityGroup: "Managing Director's Office (MD)",
      authorityCode: "MD",
      directiveNo: "DIR-2026-08",
      title: "FY2027 Q4 Business Goals and Security Audit Schedule",
      summary:
        "ဒါရိုက်တာဘုတ်အဖွဲ့မှ စတုတ္ထသုံးလပတ် လုပ်ငန်းပန်းတိုင်များကို အတည်ပြုပြီးဖြစ်ပါသည်။ လာမည့်အပတ်တွင် လုံခြုံရေးဆိုင်ရာ စံနှုန်းစစ်ဆေးမှုများ စတင်ပါမည်။",
      fullBody:
        "ဒါရိုက်တာဘုတ်အဖွဲ့မှ FY2027 စတုတ္ထသုံးလပတ် လုပ်ငန်းပန်းတိုင်များနှင့် နည်းပညာအခြေခံအဆောက်အအုံဆိုင်ရာ လမ်းပြမြေပုံများကို တရားဝင်အတည်ပြုလိုက်ပြီ ဖြစ်ပါသည်။\n\nဌာနခွဲအသီးသီးမှ တာဝန်ရှိသူများအနေဖြင့် နိုဝင်ဘာလကုန်တွင် သက်ဆိုင်ရာ လုပ်ငန်းစီမံချက်များကို အပြီးသတ်ညှိနှိုင်းဆောင်ရွက်ကြရန် ညွှန်ကြားအပ်ပါသည်။",
      date: "Nov 15, 2026",
      issuer: "Dr. Arthur Vance (Managing Director)",
      priority: "Urgent",
    },
    {
      orgId: acmeOrg.id,
      authorityGroup: "Human Resources Department (HR)",
      authorityCode: "HR",
      directiveNo: "DIR-2026-07",
      title: "Annual Leave Transfer and Public Holiday Announcement",
      summary:
        "နိုဝင်ဘာ ၂၆ နှင့် ၂၇ ရက်များတွင် ရုံးပိတ်ပါမည်။ ခွင့်ရက်လက်ကျန် လွှဲပြောင်းလိုသူများ ဒီဇင်ဘာ ၁၅ ရက်မတိုင်မီ စာရင်းတင်ပြရပါမည်။",
      fullBody:
        "လာမည့် နိုဝင်ဘာ ၂၆ နှင့် ၂၇ ရက်တို့တွင် ရုံးချုပ်အား တရားဝင် ပိတ်ထားမည်ဖြစ်ပြီး အရေးပေါ် အင်ဂျင်နီယာအဖွဲ့သာ အလှည့်ကျ တာဝန်ထမ်းဆောင်ပါမည်။\n\nနှစ်ကုန်ခွင့်ရက် လွှဲပြောင်းခွင့်ရှိသူများ (အများဆုံး ၅ ရက်) အနေဖြင့် ဒီဇင်ဘာ ၁၅ ရက်မတိုင်မီ HR Portal မှတစ်ဆင့် လျှောက်ထားအတည်ပြုချက် ရယူကြပါရန် အသိပေးအပ်ပါသည်။",
      date: "Nov 12, 2026",
      issuer: "Elena Rostova (HR Operations Lead)",
      priority: "Standard",
    },
  ]);

  console.log("✓ Multi-tenant seed completed successfully!");
  console.log(`
===========================================================
  WORK HUB LOCAL DATABASE SEED CREDENTIALS
===========================================================
  PostgreSQL Port : 5432 (Localhost / Docker)
  Database        : omni_hr
  Username        : postgres
  Password        : password123

  [Test Accounts - All passwords: 'password123']
  1. Platform SuperAdmin       : superadmin@omnihr.com (Role: superadmin, Org: Global)
  2. Organization Administrator: orgadmin@omnihr.com (Role: org_admin, isOrgAdmin: true)
  3. Managing Director (Board) : director@omnihr.com (Role: director)
  4. Chief Executive Officer   : ceo@omnihr.com (Role: c_level)
  5. IT & Operations Admin     : admin@omnihr.com (Role: admin)
  6. HR Compliance Lead        : hr@omnihr.com (Role: hr)
  7. Finance & Payroll         : finance@omnihr.com (Role: finance)
  8. Engineering Team Lead     : manager@omnihr.com (Role: manager)
  9. Senior Software Engineer  : employee@omnihr.com (Role: employee)

  [Offices Seeded]
  - Office 1 (Yangon HQ)     : M Tower (16.8236000, 96.1309000, Radius: 200m)
  - Office 2 (Mandalay)      : 73rd Street (21.9750000, 96.0836000, Radius: 200m)
  - Office 3 (Naypyitaw)     : Railway Station Call Center (19.8355000, 96.1965000, Radius: 200m)
  - Office 4 (Ops & Dev)     : Housing 2 Solution Hub (19.805327347734696, 96.15392109048683, Radius: 200m)
===========================================================
  `);

  await client.end();
  process.exit(0);
}

seed().catch((err) => {
  console.error("Seeding failed:", err);
  process.exit(1);
});
