import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import bcrypt from "bcryptjs";
import { and, eq, isNull } from "drizzle-orm";
import { config } from "../config/index.js";
import * as schema from "./schema/index.js";
import { getPostgresSslOption } from "./pg-options.js";

/**
 * Dedicated, standalone CLI provisioning script for Platform SuperAdmin.
 * Runs independently of demo seed data and never promotes an existing tenant user.
 */
async function provisionSuperAdmin() {
  const targetEmail = process.env.SUPERADMIN_EMAIL?.trim();
  const targetPassword = process.env.SUPERADMIN_PASSWORD;
  if (!targetEmail) {
    throw new Error("SUPERADMIN_EMAIL must be set.");
  }
  if (!targetPassword || !targetPassword.trim()) {
    throw new Error("SUPERADMIN_PASSWORD must be set.");
  }

  const client = postgres(config.databaseUrl, {
    max: 1,
    ssl: getPostgresSslOption(config.databaseUrl),
  });
  const db = drizzle(client, { schema });

  try {
    console.log("Checking Platform SuperAdmin account status...");

    const [existing] = await db
      .select({
        id: schema.users.id,
        role: schema.users.role,
        orgId: schema.users.orgId,
      })
      .from(schema.users)
      .where(eq(schema.users.email, targetEmail))
      .limit(1);

    if (
      existing &&
      (existing.role !== "superadmin" || existing.orgId !== null)
    ) {
      throw new Error(
        "The specified email belongs to a non-platform-superadmin account.",
      );
    }

    const passwordHash = await bcrypt.hash(targetPassword, 10);

    if (existing) {
      const [updated] = await db
        .update(schema.users)
        .set({
          isOrgAdmin: false,
          passwordHash,
          active: true,
          mustChangePassword: false,
          designation: "SaaS Platform SuperAdmin",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.users.id, existing.id),
            eq(schema.users.role, "superadmin"),
            isNull(schema.users.orgId),
          ),
        )
        .returning({ email: schema.users.email });

      if (!updated) {
        throw new Error(
          "The account changed during provisioning; no update was made.",
        );
      }
      console.log(`✓ Platform SuperAdmin updated: ${updated.email}`);
    } else {
      const [created] = await db
        .insert(schema.users)
        .values({
          orgId: null,
          isOrgAdmin: false,
          employeeCode: "PLATFORM-SA-0001",
          name: "Global Platform SuperAdmin",
          email: targetEmail,
          passwordHash,
          role: "superadmin",
          designation: "SaaS Platform SuperAdmin",
          employmentType: "Platform",
          active: true,
          mustChangePassword: false,
        })
        .returning({ email: schema.users.email });

      console.log(`✓ Platform SuperAdmin created: ${created.email}`);
    }
  } finally {
    await client.end();
  }
}

provisionSuperAdmin().catch((err) => {
  console.error(
    "SuperAdmin provisioning error:",
    err instanceof Error ? err.message : "Unknown error",
  );
  process.exitCode = 1;
});
