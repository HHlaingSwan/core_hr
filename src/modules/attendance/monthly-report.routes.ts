import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, asc, desc, gte, lte, inArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  attendanceRecords,
  officeLocations,
  shifts,
  shiftAssignments,
} from "../../db/schema/attendance.js";
import { users } from "../../db/schema/users.js";
import { leaveRequests, publicHolidays } from "../../db/schema/leaves.js";
import { overtimeRecords, expenseClaims } from "../../db/schema/claims.js";
import { employeeLoans } from "../../db/schema/payroll.js";
import { organizations } from "../../db/schema/organizations.js";
import { authorizeRoleOrPermission } from "../../middleware/auth.js";
import { DEFAULT_SHIFT_CONFIG, getNowInTimezone, formatTimeString } from "./attendance.helpers.js";

export const monthlyReportRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // 15. Whole-Month Org Attendance & Final Salary Calculation Report (HR / Admin / Finance / Payroll)
  app.get<{
    Querystring: {
      month?: string;
      branchId?: string;
      departmentId?: string;
      search?: string;
      taxRate?: string;
      ssbEmployeeRate?: string;
      ssbEmployerRate?: string;
      ssbCap?: string;
      includeDaily?: string;
    };
  }>(
    "/monthly-report",
    {
      preHandler: [
        authorizeRoleOrPermission(
          ["admin", "hr", "finance", "payroll", "c_level"],
          ["attendance:view", "payroll:process", "employees:salary:view"],
        ),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }

      const nowLocal = getNowInTimezone();
      const todayStr = nowLocal.date;
      const defaultMonth = todayStr.slice(0, 7);
      const month =
        request.query?.month && /^\d{4}-\d{2}$/.test(request.query.month)
          ? request.query.month
          : defaultMonth;

      const [yearNum, monthNum] = month.split("-").map(Number);
      const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
      const startDate = `${month}-01`;
      const endDate = `${month}-${String(lastDay).padStart(2, "0")}`;

      const branchIdFilter = request.query?.branchId?.trim() || undefined;
      const departmentIdFilter = request.query?.departmentId?.trim() || undefined;
      const searchFilter = request.query?.search?.trim().toLowerCase() || "";
      const includeDaily = request.query?.includeDaily !== "false";

      const parseNumParam = (val: string | undefined, fallback: number, min = 0, max = 100000000) => {
        if (val === undefined || val === "") return fallback;
        const n = Number(val);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
      };

      const taxRatePct = parseNumParam(request.query?.taxRate, 0, 0, 50);
      const ssbEmployeeRatePct = parseNumParam(request.query?.ssbEmployeeRate, 2, 0, 20);
      const ssbEmployerRatePct = parseNumParam(request.query?.ssbEmployerRate, 3, 0, 20);
      const ssbCap = parseNumParam(request.query?.ssbCap, 300000, 0, 100000000);

      const userConditions = [
        eq(users.orgId, orgId),
        eq(users.active, true),
        eq(users.isOrgAdmin, false),
      ];
      if (branchIdFilter) userConditions.push(eq(users.branchId, branchIdFilter));
      if (departmentIdFilter) userConditions.push(eq(users.departmentId, departmentIdFilter));

      const [
        orgRows,
        orgEmployeesRaw,
        orgBranches,
        orgShifts,
        monthRecords,
        monthLeaves,
        monthHolidays,
        monthOvertime,
        monthClaims,
        activeLoans,
      ] = await Promise.all([
        db
          .select({ currency: organizations.currency, name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, orgId))
          .limit(1),
        db
          .select({
            id: users.id,
            employeeCode: users.employeeCode,
            name: users.name,
            email: users.email,
            branchId: users.branchId,
            departmentId: users.departmentId,
            departmentName: users.departmentName,
            designation: users.designation,
            baseSalary: users.baseSalary,
            allowances: users.allowances,
            bankName: users.bankName,
            bankAccountNumber: users.bankAccountNumber,
          })
          .from(users)
          .where(and(...userConditions))
          .orderBy(asc(users.employeeCode)),
        db
          .select({ id: officeLocations.id, name: officeLocations.name })
          .from(officeLocations)
          .where(eq(officeLocations.orgId, orgId)),
        db
          .select({
            id: shifts.id,
            name: shifts.name,
            startTime: shifts.startTime,
            endTime: shifts.endTime,
            workingDays: shifts.workingDays,
            isDefault: shifts.isDefault,
          })
          .from(shifts)
          .where(eq(shifts.orgId, orgId)),
        db
          .select()
          .from(attendanceRecords)
          .where(
            and(
              eq(attendanceRecords.orgId, orgId),
              gte(attendanceRecords.date, startDate),
              lte(attendanceRecords.date, endDate),
            ),
          )
          .orderBy(asc(attendanceRecords.date)),
        db
          .select({
            userId: leaveRequests.userId,
            leaveType: leaveRequests.leaveType,
            startDate: leaveRequests.startDate,
            endDate: leaveRequests.endDate,
            isHalfDay: leaveRequests.isHalfDay,
            daysCount: leaveRequests.daysCount,
            status: leaveRequests.status,
          })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.orgId, orgId),
              inArray(leaveRequests.status, ["approved", "sent_payroll", "completed"]),
              lte(leaveRequests.startDate, endDate),
              gte(leaveRequests.endDate, startDate),
            ),
          ),
        db
          .select({
            branchId: publicHolidays.branchId,
            date: publicHolidays.date,
            name: publicHolidays.name,
          })
          .from(publicHolidays)
          .where(
            and(
              eq(publicHolidays.orgId, orgId),
              gte(publicHolidays.date, startDate),
              lte(publicHolidays.date, endDate),
            ),
          ),
        db
          .select({
            userId: overtimeRecords.userId,
            hours: overtimeRecords.hours,
            rateMultiplier: overtimeRecords.rateMultiplier,
          })
          .from(overtimeRecords)
          .where(
            and(
              eq(overtimeRecords.orgId, orgId),
              inArray(overtimeRecords.status, ["approved", "payroll_ready", "paid"]),
              gte(overtimeRecords.date, startDate),
              lte(overtimeRecords.date, endDate),
            ),
          ),
        db
          .select({
            userId: expenseClaims.userId,
            amount: expenseClaims.amount,
          })
          .from(expenseClaims)
          .where(
            and(
              eq(expenseClaims.orgId, orgId),
              inArray(expenseClaims.status, ["Approved", "Reimbursed"]),
              gte(expenseClaims.expenseDate, startDate),
              lte(expenseClaims.expenseDate, endDate),
            ),
          ),
        db
          .select({
            userId: employeeLoans.userId,
            monthlyInstallment: employeeLoans.monthlyInstallment,
            remainingBalance: employeeLoans.remainingBalance,
          })
          .from(employeeLoans)
          .where(and(eq(employeeLoans.orgId, orgId), eq(employeeLoans.status, "Active"))),
      ]);

      const orgEmployees = searchFilter
        ? orgEmployeesRaw.filter(
            (e) =>
              e.name.toLowerCase().includes(searchFilter) ||
              e.employeeCode.toLowerCase().includes(searchFilter) ||
              (e.departmentName || "").toLowerCase().includes(searchFilter),
          )
        : orgEmployeesRaw;

      const empIds = orgEmployees.map((e) => e.id);
      const userShiftRows =
        empIds.length > 0
          ? await db
              .select({
                userId: shiftAssignments.userId,
                shiftId: shiftAssignments.shiftId,
                effectiveFrom: shiftAssignments.effectiveFrom,
              })
              .from(shiftAssignments)
              .where(
                and(
                  inArray(shiftAssignments.userId, empIds),
                  lte(shiftAssignments.effectiveFrom, endDate),
                ),
              )
              .orderBy(desc(shiftAssignments.effectiveFrom))
          : [];

      const branchMap = new Map(orgBranches.map((b) => [b.id, b.name]));
      const shiftMap = new Map(orgShifts.map((s) => [s.id, s]));
      const defaultShift = orgShifts.find((s) => s.isDefault) || orgShifts[0] || {
        id: null,
        name: "Standard Shift",
        startTime: DEFAULT_SHIFT_CONFIG.startTime,
        endTime: DEFAULT_SHIFT_CONFIG.endTime,
        workingDays: DEFAULT_SHIFT_CONFIG.workingDays,
      };

      const latestShiftByUser = new Map<string, typeof defaultShift>();
      for (const row of userShiftRows) {
        if (!latestShiftByUser.has(row.userId)) {
          const found = shiftMap.get(row.shiftId);
          if (found) latestShiftByUser.set(row.userId, found);
        }
      }

      const recordsByUser = new Map<string, Map<string, (typeof monthRecords)[number]>>();
      for (const rec of monthRecords) {
        let userMap = recordsByUser.get(rec.userId);
        if (!userMap) {
          userMap = new Map();
          recordsByUser.set(rec.userId, userMap);
        }
        userMap.set(rec.date, rec);
      }

      const leavesByUser = new Map<string, typeof monthLeaves>();
      for (const lv of monthLeaves) {
        const list = leavesByUser.get(lv.userId) || [];
        list.push(lv);
        leavesByUser.set(lv.userId, list);
      }

      const otByUser = new Map<string, typeof monthOvertime>();
      for (const ot of monthOvertime) {
        const list = otByUser.get(ot.userId) || [];
        list.push(ot);
        otByUser.set(ot.userId, list);
      }

      const claimsByUser = new Map<string, number>();
      for (const c of monthClaims) {
        claimsByUser.set(c.userId, (claimsByUser.get(c.userId) || 0) + (parseFloat(c.amount) || 0));
      }

      const loansByUser = new Map<string, number>();
      for (const l of activeLoans) {
        const rem = parseFloat(l.remainingBalance) || 0;
        const inst = parseFloat(l.monthlyInstallment) || 0;
        const due = Math.min(rem, inst);
        if (due > 0) {
          loansByUser.set(l.userId, (loansByUser.get(l.userId) || 0) + due);
        }
      }

      const dowKeys = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
      const monthDates: Array<{ date: string; day: number; dow: string }> = [];
      for (let d = 1; d <= lastDay; d++) {
        const dateStr = `${month}-${String(d).padStart(2, "0")}`;
        const dow = dowKeys[new Date(Date.UTC(yearNum, monthNum - 1, d)).getUTCDay()];
        monthDates.push({ date: dateStr, day: d, dow });
      }

      const currency = orgRows[0]?.currency || "MMK";

      const totals = {
        employeeCount: orgEmployees.length,
        totalPresentDays: 0,
        totalLateDays: 0,
        totalHalfDays: 0,
        totalRemoteDays: 0,
        totalPaidLeaveDays: 0,
        totalUnpaidLeaveDays: 0,
        totalAbsentDays: 0,
        totalWorkHours: 0,
        totalLateMinutes: 0,
        totalUndertimeMinutes: 0,
        totalOvertimeHours: 0,
        totalBaseSalary: 0,
        totalAllowances: 0,
        totalOvertimePay: 0,
        totalClaimsReimbursement: 0,
        totalGrossEarnings: 0,
        totalLateDeduction: 0,
        totalUndertimeDeduction: 0,
        totalAbsentDeduction: 0,
        totalUnpaidLeaveDeduction: 0,
        totalAttendanceDeduction: 0,
        totalSsbEmployee: 0,
        totalSsbEmployer: 0,
        totalIncomeTax: 0,
        totalLoanInstallment: 0,
        totalDeductions: 0,
        totalNetPay: 0,
      };

      const employeesReport = orgEmployees.map((emp) => {
        const empShift = latestShiftByUser.get(emp.id) || defaultShift;
        const workingDaysSet = new Set(
          (empShift.workingDays?.length ? empShift.workingDays : DEFAULT_SHIFT_CONFIG.workingDays).map((d) =>
            d.toLowerCase(),
          ),
        );

        const holidayMap = new Map<string, string>();
        for (const h of monthHolidays) {
          if (!h.branchId || h.branchId === emp.branchId) {
            holidayMap.set(h.date, h.name);
          }
        }

        const empRecords = recordsByUser.get(emp.id);
        const empLeaves = leavesByUser.get(emp.id) || [];

        let workingDaysInMonth = 0;
        let presentDays = 0;
        let lateDays = 0;
        let halfDays = 0;
        let remoteDays = 0;
        let paidLeaveDays = 0;
        let unpaidLeaveDays = 0;
        let absentDays = 0;
        let holidayDays = 0;
        let weekendDays = 0;
        let upcomingDays = 0;
        let totalWorkMinutes = 0;
        let totalLateMinutes = 0;
        let totalUndertimeMinutes = 0;
        let attendanceOvertimeMinutes = 0;

        const daily: Array<{
          date: string;
          day: number;
          dow: string;
          status: string;
          clockInTime: string | null;
          clockOutTime: string | null;
          workHours: number;
          lateMinutes: number;
          undertimeMinutes: number;
          note: string | null;
        }> = [];

        for (const { date: dateStr, day, dow } of monthDates) {
          const isHoliday = holidayMap.has(dateStr);
          const isScheduledDay = workingDaysSet.has(dow) && !isHoliday;
          if (isScheduledDay) workingDaysInMonth += 1;

          const rec = empRecords?.get(dateStr);
          const matchingLeave = empLeaves.find((l) => l.startDate <= dateStr && l.endDate >= dateStr);

          let dayStatus = "weekend";
          let note: string | null = rec?.note || rec?.regularizeReason || null;

          if (rec) {
            totalWorkMinutes += rec.workMinutes || 0;
            totalLateMinutes += rec.lateMinutes || 0;
            totalUndertimeMinutes += rec.undertimeMinutes || 0;
            attendanceOvertimeMinutes += rec.overtimeMinutes || 0;

            if (rec.status === "remote") {
              if (rec.approvalStatus === "rejected") {
                dayStatus = "absent";
                if (isScheduledDay) absentDays += 1;
              } else {
                dayStatus = "remote";
                remoteDays += 1;
              }
            } else if (rec.status === "late") {
              dayStatus = "late";
              lateDays += 1;
            } else if (rec.status === "half_day") {
              dayStatus = "half_day";
              halfDays += 1;
            } else if (rec.status === "on_leave") {
              const isUnpaid = Boolean(
                matchingLeave && matchingLeave.leaveType.toLowerCase().includes("unpaid"),
              );
              dayStatus = isUnpaid ? "unpaid_leave" : "on_leave";
              const weight = matchingLeave?.isHalfDay ? 0.5 : 1;
              if (isUnpaid) unpaidLeaveDays += weight;
              else paidLeaveDays += weight;
            } else if (rec.status === "absent") {
              dayStatus = "absent";
              absentDays += 1;
            } else {
              dayStatus = "present";
              presentDays += 1;
            }
          } else if (matchingLeave && isScheduledDay) {
            const isUnpaid = matchingLeave.leaveType.toLowerCase().includes("unpaid");
            const weight = matchingLeave.isHalfDay ? 0.5 : 1;
            dayStatus = isUnpaid ? "unpaid_leave" : "on_leave";
            note = `${matchingLeave.leaveType} Leave${matchingLeave.isHalfDay ? " (Half-Day)" : ""}`;
            if (isUnpaid) unpaidLeaveDays += weight;
            else paidLeaveDays += weight;
          } else if (isHoliday) {
            dayStatus = "holiday";
            holidayDays += 1;
            note = holidayMap.get(dateStr) || "Public Holiday";
          } else if (!workingDaysSet.has(dow)) {
            dayStatus = "weekend";
            weekendDays += 1;
          } else if (dateStr > todayStr) {
            dayStatus = "upcoming";
            upcomingDays += 1;
          } else {
            dayStatus = "absent";
            absentDays += 1;
          }

          if (includeDaily) {
            daily.push({
              date: dateStr,
              day,
              dow,
              status: dayStatus,
              clockInTime: formatTimeString(rec?.clockInTime) || null,
              clockOutTime: formatTimeString(rec?.clockOutTime) || null,
              workHours: rec ? Number(((rec.workMinutes || 0) / 60).toFixed(2)) : 0,
              lateMinutes: rec?.lateMinutes || 0,
              undertimeMinutes: rec?.undertimeMinutes || 0,
              note,
            });
          }
        }

        const baseSalary = Math.round(parseFloat(emp.baseSalary || "0") || 0);
        const allowances = Math.round(parseFloat(emp.allowances || "0") || 0);
        const divisorDays = workingDaysInMonth > 0 ? workingDaysInMonth : 26;
        const dailyRate = baseSalary / divisorDays;
        const hourlyRate = dailyRate / 8;
        const minuteRate = hourlyRate / 60;

        const empOtList = otByUser.get(emp.id) || [];
        const approvedOtHours = empOtList.reduce((sum, o) => sum + (parseFloat(o.hours) || 0), 0);
        const overtimePay = Math.round(
          empOtList.reduce(
            (sum, o) => sum + (parseFloat(o.hours) || 0) * hourlyRate * (parseFloat(o.rateMultiplier) || 2),
            0,
          ),
        );
        const claimsReimbursement = Math.round(claimsByUser.get(emp.id) || 0);
        const grossEarnings = Math.round(baseSalary + allowances + overtimePay + claimsReimbursement);

        const lateDeduction = Math.round(totalLateMinutes * minuteRate);
        const undertimeDeduction = Math.round(totalUndertimeMinutes * minuteRate);
        const absentDeduction = Math.round((absentDays + halfDays * 0.5) * dailyRate);
        const unpaidLeaveDeduction = Math.round(unpaidLeaveDays * dailyRate);
        const totalAttendanceDeduction =
          lateDeduction + undertimeDeduction + absentDeduction + unpaidLeaveDeduction;

        const ssbWage = Math.min(grossEarnings, ssbCap);
        const ssbEmployee =
          grossEarnings > 0 ? Math.round(ssbWage * (ssbEmployeeRatePct / 100)) : 0;
        const ssbEmployer =
          grossEarnings > 0 ? Math.round(ssbWage * (ssbEmployerRatePct / 100)) : 0;
        const incomeTax = Math.round(grossEarnings * (taxRatePct / 100));
        const loanInstallment = Math.round(loansByUser.get(emp.id) || 0);

        const totalDeductions = Math.round(
          totalAttendanceDeduction + ssbEmployee + incomeTax + loanInstallment,
        );
        const netPay = Math.max(0, grossEarnings - totalDeductions);
        const workHours = Number((totalWorkMinutes / 60).toFixed(2));
        const overtimeHours = Number(
          (approvedOtHours > 0 ? approvedOtHours : attendanceOvertimeMinutes / 60).toFixed(2),
        );

        totals.totalPresentDays += presentDays;
        totals.totalLateDays += lateDays;
        totals.totalHalfDays += halfDays;
        totals.totalRemoteDays += remoteDays;
        totals.totalPaidLeaveDays += paidLeaveDays;
        totals.totalUnpaidLeaveDays += unpaidLeaveDays;
        totals.totalAbsentDays += absentDays;
        totals.totalWorkHours = Number((totals.totalWorkHours + workHours).toFixed(2));
        totals.totalLateMinutes += totalLateMinutes;
        totals.totalUndertimeMinutes += totalUndertimeMinutes;
        totals.totalOvertimeHours = Number((totals.totalOvertimeHours + overtimeHours).toFixed(2));
        totals.totalBaseSalary += baseSalary;
        totals.totalAllowances += allowances;
        totals.totalOvertimePay += overtimePay;
        totals.totalClaimsReimbursement += claimsReimbursement;
        totals.totalGrossEarnings += grossEarnings;
        totals.totalLateDeduction += lateDeduction;
        totals.totalUndertimeDeduction += undertimeDeduction;
        totals.totalAbsentDeduction += absentDeduction;
        totals.totalUnpaidLeaveDeduction += unpaidLeaveDeduction;
        totals.totalAttendanceDeduction += totalAttendanceDeduction;
        totals.totalSsbEmployee += ssbEmployee;
        totals.totalSsbEmployer += ssbEmployer;
        totals.totalIncomeTax += incomeTax;
        totals.totalLoanInstallment += loanInstallment;
        totals.totalDeductions += totalDeductions;
        totals.totalNetPay += netPay;

        return {
          userId: emp.id,
          employeeCode: emp.employeeCode,
          employeeName: emp.name,
          email: emp.email,
          branchId: emp.branchId,
          branchName: (emp.branchId && branchMap.get(emp.branchId)) || "Unassigned",
          departmentId: emp.departmentId,
          departmentName: emp.departmentName || "General",
          designation: emp.designation || "Staff",
          shiftName: empShift.name,
          bankName: emp.bankName || null,
          bankAccountNumber: emp.bankAccountNumber || null,
          attendance: {
            workingDaysInMonth,
            presentDays,
            lateDays,
            halfDays,
            remoteDays,
            paidLeaveDays,
            unpaidLeaveDays,
            absentDays,
            holidayDays,
            weekendDays,
            upcomingDays,
            workedDays: Number((presentDays + lateDays + remoteDays + halfDays * 0.5).toFixed(1)),
            payableDays: Number(
              Math.max(0, workingDaysInMonth - absentDays - unpaidLeaveDays - halfDays * 0.5).toFixed(1),
            ),
            totalWorkHours: workHours,
            totalLateMinutes,
            totalUndertimeMinutes,
            overtimeHours,
          },
          salary: {
            currency,
            baseSalary,
            allowances,
            dailyRate: Math.round(dailyRate),
            hourlyRate: Math.round(hourlyRate),
            overtimePay,
            claimsReimbursement,
            grossEarnings,
            lateDeduction,
            undertimeDeduction,
            absentDeduction,
            unpaidLeaveDeduction,
            totalAttendanceDeduction,
            ssbEmployee,
            ssbEmployer,
            incomeTax,
            loanInstallment,
            totalDeductions,
            netPay,
          },
          ...(includeDaily ? { daily } : {}),
        };
      });

      return reply.send({
        month,
        startDate,
        endDate,
        daysInMonth: lastDay,
        currency,
        config: {
          taxRatePct,
          ssbEmployeeRatePct,
          ssbEmployerRatePct,
          ssbCap,
        },
        totals,
        employees: employeesReport,
      });
    },
  );
};
