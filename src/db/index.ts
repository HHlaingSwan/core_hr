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

// PostgreSQL connection pool
const client = postgres(config.databaseUrl, {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 15,
  ssl: getPostgresSslOption(config.databaseUrl),
});

export const db = drizzle(client, {
  schema,
  logger: new AppQueryLogger(),
});
export { client };
