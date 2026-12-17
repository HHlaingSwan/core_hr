import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { config } from "../config/index.js";
import * as schema from "./schema/index.js";
import { getPostgresSslOption } from "./pg-options.js";
import { Logger } from "drizzle-orm";

export const SLOW_QUERY_THRESHOLD_MS = 100;

export class AppQueryLogger implements Logger {
  public readonly thresholdMs: number;

  constructor(thresholdMs = SLOW_QUERY_THRESHOLD_MS) {
    this.thresholdMs = thresholdMs;
  }

  logQuery(query: string, params: unknown[]): void {
    if (process.env.DEBUG_SQL === "true" || process.env.NODE_ENV === "development") {
      const cleanSql = query.replace(/\s+/g, " ").trim();
      // Tag query for diagnostics
      if (process.env.DEBUG_SQL === "true") {
        console.log(`🔍 [SQL] ${cleanSql}`);
        if (params && params.length > 0) {
          console.log(`   [Params]`, JSON.stringify(params));
        }
      }
    }
  }
}

/**
 * Executes an asynchronous database query while tracking execution latency.
 * Logs a structured warning whenever execution time exceeds SLOW_QUERY_THRESHOLD_MS (100ms).
 */
export async function trackQueryTime<T>(label: string, queryFn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await queryFn();
  } finally {
    const elapsed = performance.now() - start;
    if (elapsed >= SLOW_QUERY_THRESHOLD_MS) {
      console.warn(
        `⚠️ [Slow Query Warning] ${label} completed in ${elapsed.toFixed(2)}ms (threshold: ${SLOW_QUERY_THRESHOLD_MS}ms)`
      );
    }
  }
}

function resolvePreparedStatements(databaseUrl: string, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  try {
    const parsed = new URL(databaseUrl);
    // Transaction-mode poolers (e.g. PgBouncer / Supabase Supavisor on 6543) do not support prepared statements
    if (parsed.port === "6543") return false;
  } catch {
    // Fallback to default
  }
  return true;
}

// PostgreSQL connection pool
const client = postgres(config.databaseUrl, {
  max: 10,
  idle_timeout: 20,
  max_lifetime: 60 * 30,
  connect_timeout: 15,
  prepare: resolvePreparedStatements(config.databaseUrl, config.dbPrepare),
  connection: {
    statement_timeout: 30000,
    idle_in_transaction_session_timeout: 30000,
  },
  ssl: getPostgresSslOption(config.databaseUrl),
});

export const db = drizzle(client, {
  schema,
  logger: new AppQueryLogger(),
});
export { client };
