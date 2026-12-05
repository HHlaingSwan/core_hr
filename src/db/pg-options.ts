/**
 * Returns postgres.js SSL options when connecting to Render / TLS-enforced
 * PostgreSQL instances, and undefined for local development or Docker Postgres.
 */
export function getPostgresSslOption(
  databaseUrl: string,
): { rejectUnauthorized: false } | undefined {
  const lower = databaseUrl.toLowerCase();
  if (lower.includes("sslmode=disable")) {
    return undefined;
  }
  if (
    lower.includes("sslmode=require") ||
    lower.includes(".render.com")
  ) {
    return { rejectUnauthorized: false };
  }

  try {
    const parsed = new URL(databaseUrl);
    const host = parsed.hostname.toLowerCase();
    const isLocalHost =
      host === "localhost" || host === "127.0.0.1" || host === "postgres" || host === "db";
    if (process.env.NODE_ENV === "production" && !isLocalHost) {
      return { rejectUnauthorized: false };
    }
  } catch {
    // Fallback if URL parsing fails
  }

  return undefined;
}
