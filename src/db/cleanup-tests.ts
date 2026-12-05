import { db, client } from "./index.js";
import * as schema from "./schema/index.js";
import { ilike, or, and, eq } from "drizzle-orm";

async function cleanupTests() {
  console.log("==================================================");
  console.log("  WORK HUB: Purging #UNITTEST# Records from Database");
  console.log("==================================================");

  try {
    // 1. Delete test expense claims
    const deletedClaims = await db
      .delete(schema.expenseClaims)
      .where(
        or(
          ilike(schema.expenseClaims.title, "%#UNITTEST#%"),
          ilike(schema.expenseClaims.notes, "%#UNITTEST#%"),
        ),
      )
      .returning({
        id: schema.expenseClaims.id,
        title: schema.expenseClaims.title,
      });
    console.log(
      `[expense_claims]               Deleted ${deletedClaims.length} row(s)`,
    );

    // 2. Delete test attendance regularizations
    const deletedRegularizations = await db
      .delete(schema.attendanceRegularizations)
      .where(ilike(schema.attendanceRegularizations.reason, "%#UNITTEST#%"))
      .returning({ id: schema.attendanceRegularizations.id });
    console.log(
      `[attendance_regularizations]  Deleted ${deletedRegularizations.length} row(s)`,
    );

    // 3. Delete test attendance punches
    const deletedPunches = await db
      .delete(schema.attendancePunches)
      .where(ilike(schema.attendancePunches.note, "%#UNITTEST#%"))
      .returning({ id: schema.attendancePunches.id });
    console.log(
      `[attendance_punches]          Deleted ${deletedPunches.length} row(s)`,
    );

    // 4. Delete test attendance daily summary records
    const deletedRecords = await db
      .delete(schema.attendanceRecords)
      .where(
        or(
          ilike(schema.attendanceRecords.note, "%#UNITTEST#%"),
          ilike(schema.attendanceRecords.regularizeReason, "%#UNITTEST#%"),
        ),
      )
      .returning({ id: schema.attendanceRecords.id });
    console.log(
      `[attendance_records]          Deleted ${deletedRecords.length} row(s)`,
    );

    // 5. Delete test custom roles (never delete system default)
    const deletedRoles = await db
      .delete(schema.roles)
      .where(
        and(
          ilike(schema.roles.name, "%#UNITTEST#%"),
          eq(schema.roles.isSystemDefault, false),
        ),
      )
      .returning({ id: schema.roles.id, name: schema.roles.name });
    console.log(
      `[roles]                       Deleted ${deletedRoles.length} row(s)`,
    );

    // 6. Delete test users (cascades to leave_balances, refresh_tokens, etc.)
    const deletedUsers = await db
      .delete(schema.users)
      .where(
        or(
          ilike(schema.users.name, "%#UNITTEST#%"),
          ilike(schema.users.name, "%RBAC%"),
          ilike(schema.users.email, "%unittest%"),
          ilike(schema.users.email, "%rabc%"),
          ilike(schema.users.employeeCode, "%UNITTEST%"),
        ),
      )
      .returning({ id: schema.users.id, email: schema.users.email });
    console.log(
      `[users] (and cascaded tables) Deleted ${deletedUsers.length} row(s)`,
    );

    console.log("--------------------------------------------------");
    console.log("✓ Cleanup finished: All #UNITTEST# data purged.");
    console.log("==================================================");
  } finally {
    await client.end();
  }
}

cleanupTests().catch((err) => {
  console.error("❌ Cleanup failed:", err);
  process.exit(1);
});
