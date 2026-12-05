import { db, client } from "./index.js";
import * as schema from "./schema/index.js";
import { fetchMyanmarGazetteHolidays } from "../modules/leaves/holidaySync.service.js";
import { eq, and } from "drizzle-orm";

async function syncHolidays() {
  const targetYear = process.argv[2] ? parseInt(process.argv[2], 10) : new Date().getFullYear();

  console.log("================================================================================");
  console.log(`  🇲🇲 WORK HUB: Syncing Myanmar Gazette Public Holidays (${targetYear})`);
  console.log("================================================================================");

  try {
    // 1. Fetch holidays from GitHub feed (or fallback)
    const holidays = await fetchMyanmarGazetteHolidays(targetYear);
    console.log(`Fetched ${holidays.length} holiday day entries.`);

    // 2. Fetch all organizations
    const orgs = await db.select({ id: schema.organizations.id, name: schema.organizations.name }).from(schema.organizations);
    if (orgs.length === 0) {
      console.log("ℹ️ No organizations found in database. Run seed first: npm run db:seed");
      return;
    }

    console.log(`Syncing holidays across ${orgs.length} organization(s)...`);

    for (const org of orgs) {
      let insertedCount = 0;

      for (const h of holidays) {
        // Check if holiday already exists for this org on this date
        const [existing] = await db
          .select({ id: schema.publicHolidays.id })
          .from(schema.publicHolidays)
          .where(
            and(
              eq(schema.publicHolidays.orgId, org.id),
              eq(schema.publicHolidays.date, h.date)
            )
          )
          .limit(1);

        if (!existing) {
          await db.insert(schema.publicHolidays).values({
            orgId: org.id,
            name: h.name,
            date: h.date,
            year: h.year,
            isSubstitute: false,
          });
          insertedCount++;
        }
      }

      console.log(`✓ [${org.name}] Synced ${insertedCount} new holiday(s) for ${targetYear}`);
    }

    console.log("--------------------------------------------------------------------------------");
    console.log("✨ Myanmar Gazette Public Holidays synchronization completed successfully.");
    console.log("================================================================================");
  } finally {
    await client.end();
  }
}

syncHolidays().catch((err) => {
  console.error("❌ Holiday sync failed:", err);
  process.exit(1);
});
