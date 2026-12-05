import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { config } from "../config/index.js";
import { getPostgresSslOption } from "./pg-options.js";

async function runMigration() {
  const migrationClient = postgres(config.databaseUrl, {
    max: 1,
    ssl: getPostgresSslOption(config.databaseUrl),
  });
  const db = drizzle(migrationClient);

  console.log("Running migrations on PostgreSQL database...");
  await migrate(db, { migrationsFolder: "./src/db/migrations" });
  console.log("Migrations applied successfully to PostgreSQL database!");

  await migrationClient.end();
  process.exit(0);
}

runMigration().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
