import { db, client } from "./index.js";
import * as schema from "./schema/index.js";
import { ilike, or, and, eq } from "drizzle-orm";

async function auditTests() {
  console.log(
    "================================================================================",
  );
  console.log("  🔍 WORK HUB: Test Data Audit (#UNITTEST#)");
  console.log(
    "  Scans database tables for test-created records. Does NOT delete anything.",
  );
  console.log(
    "================================================================================",
  );

  let totalCount = 0;

  try {
    // 1. Audit Users
    const testUsers = await db
      .select({
        id: schema.users.id,
        employeeCode: schema.users.employeeCode,
        name: schema.users.name,
        email: schema.users.email,
        role: schema.users.role,
        department: schema.users.departmentName,
      })
      .from(schema.users)
      .where(
        or(
          ilike(schema.users.name, "%#UNITTEST#%"),
          ilike(schema.users.name, "%RBAC%"),
          ilike(schema.users.email, "%unittest%"),
          ilike(schema.users.email, "%rabc%"),
          ilike(schema.users.employeeCode, "%UNITTEST%"),
        ),
      );

    if (testUsers.length > 0) {
      console.log(`\n📋 [users] (${testUsers.length} test record(s) found):`);
      console.table(testUsers);
      totalCount += testUsers.length;
    } else {
      console.log("\n📋 [users] (0 test records found)");
    }

    // 2. Audit Expense Claims
    const testClaims = await db
      .select({
        id: schema.expenseClaims.id,
        title: schema.expenseClaims.title,
        amount: schema.expenseClaims.amount,
        currency: schema.expenseClaims.currency,
        date: schema.expenseClaims.expenseDate,
        status: schema.expenseClaims.status,
      })
      .from(schema.expenseClaims)
      .where(
        or(
          ilike(schema.expenseClaims.title, "%#UNITTEST#%"),
          ilike(schema.expenseClaims.notes, "%#UNITTEST#%"),
        ),
      );

    if (testClaims.length > 0) {
      console.log(
        `\n📋 [expense_claims] (${testClaims.length} test record(s) found):`,
      );
      console.table(testClaims);
      totalCount += testClaims.length;
    } else {
      console.log("📋 [expense_claims] (0 test records found)");
    }

    // 3. Audit Attendance Regularizations
    const testRegularizations = await db
      .select({
        id: schema.attendanceRegularizations.id,
        date: schema.attendanceRegularizations.date,
        clockIn: schema.attendanceRegularizations.requestedClockIn,
        clockOut: schema.attendanceRegularizations.requestedClockOut,
        reason: schema.attendanceRegularizations.reason,
        status: schema.attendanceRegularizations.status,
      })
      .from(schema.attendanceRegularizations)
      .where(ilike(schema.attendanceRegularizations.reason, "%#UNITTEST#%"));

    if (testRegularizations.length > 0) {
      console.log(
        `\n📋 [attendance_regularizations] (${testRegularizations.length} test record(s) found):`,
      );
      console.table(testRegularizations);
      totalCount += testRegularizations.length;
    } else {
      console.log("📋 [attendance_regularizations] (0 test records found)");
    }

    // 4. Audit Attendance Punches
    const testPunches = await db
      .select({
        id: schema.attendancePunches.id,
        type: schema.attendancePunches.punchType,
        time: schema.attendancePunches.punchTime,
        note: schema.attendancePunches.note,
      })
      .from(schema.attendancePunches)
      .where(ilike(schema.attendancePunches.note, "%#UNITTEST#%"));

    if (testPunches.length > 0) {
      console.log(
        `\n📋 [attendance_punches] (${testPunches.length} test record(s) found):`,
      );
      console.table(testPunches);
      totalCount += testPunches.length;
    } else {
      console.log("📋 [attendance_punches] (0 test records found)");
    }

    // 5. Audit Attendance Records
    const testRecords = await db
      .select({
        id: schema.attendanceRecords.id,
        date: schema.attendanceRecords.date,
        clockIn: schema.attendanceRecords.clockInTime,
        clockOut: schema.attendanceRecords.clockOutTime,
        status: schema.attendanceRecords.status,
        note: schema.attendanceRecords.note,
      })
      .from(schema.attendanceRecords)
      .where(
        or(
          ilike(schema.attendanceRecords.note, "%#UNITTEST#%"),
          ilike(schema.attendanceRecords.regularizeReason, "%#UNITTEST#%"),
        ),
      );

    if (testRecords.length > 0) {
      console.log(
        `\n📋 [attendance_records] (${testRecords.length} test record(s) found):`,
      );
      console.table(testRecords);
      totalCount += testRecords.length;
    } else {
      console.log("📋 [attendance_records] (0 test records found)");
    }

    // 6. Audit Custom Roles
    const testRoles = await db
      .select({
        id: schema.roles.id,
        name: schema.roles.name,
        description: schema.roles.description,
        isSystemDefault: schema.roles.isSystemDefault,
      })
      .from(schema.roles)
      .where(
        and(
          ilike(schema.roles.name, "%#UNITTEST#%"),
          eq(schema.roles.isSystemDefault, false),
        ),
      );

    if (testRoles.length > 0) {
      console.log(`\n📋 [roles] (${testRoles.length} test record(s) found):`);
      console.table(testRoles);
      totalCount += testRoles.length;
    } else {
      console.log("📋 [roles] (0 test records found)");
    }

    console.log(
      "\n--------------------------------------------------------------------------------",
    );
    if (totalCount > 0) {
      console.log(
        `Summary: Total of ${totalCount} test record(s) currently in the database.`,
      );
      console.log("👉 To delete these test records, run: npm run test:cleanup");
    } else {
      console.log(
        "✨ Summary: Database is completely clean! 0 test records found.",
      );
    }
    console.log(
      "================================================================================",
    );
  } finally {
    await client.end();
  }
}

auditTests().catch((err) => {
  console.error("❌ Audit failed:", err);
  process.exit(1);
});
