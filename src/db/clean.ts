import { sql } from "drizzle-orm";
import { db, client } from "./index.js";
import { redis } from "./redis.js";

/**
 * Truncates all application tables in the public schema (preserving Drizzle
 * migration history) and flushes the Redis cache if available.
 */
async function cleanDatabase() {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_DB_CLEAN !== "true") {
    throw new Error(
      "Refusing to clean database in production. Set ALLOW_DB_CLEAN=true to override.",
    );
  }

  console.log("==================================================");
  console.log("  WORK HUB: Cleaning All Database Data");
  console.log("==================================================");

  try {
    const tables = await db.execute<{ tablename: string }>(sql`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
        AND tablename <> '__drizzle_migrations'
      ORDER BY tablename ASC
    `);

    const tableNames = tables.map((row) => row.tablename);

    if (tableNames.length === 0) {
      console.log("ℹ️ No application tables found in public schema.");
    } else {
      const quotedTables = tableNames
        .map((name) => `"${name.replace(/"/g, '""')}"`)
        .join(", ");

      await db.transaction(async (tx) => {
        await tx.execute(
          sql.raw(`TRUNCATE TABLE ${quotedTables} RESTART IDENTITY CASCADE`),
        );
      });

      console.log(`✓ Truncated ${tableNames.length} table(s) with RESTART IDENTITY CASCADE.`);
    }

    // Flush Redis cache/queues if Redis is reachable
    try {
      if (redis.status === "wait") {
        await redis.connect();
      }
      if (redis.status === "ready") {
        await redis.flushdb();
        console.log("✓ Flushed Redis database.");
      }
    } catch (redisErr) {
      console.warn(
        `ℹ️ Skipping Redis flush (${redisErr instanceof Error ? redisErr.message : "unavailable"}).`,
      );
    }

    console.log("==================================================");
    console.log("✓ Database clean completed.");
    console.log("==================================================");
  } finally {
    await Promise.allSettled([client.end(), redis.quit()]);
  }
}

cleanDatabase().catch((err) => {
  console.error("❌ Database clean failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
