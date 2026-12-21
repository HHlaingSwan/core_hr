import fs from "node:fs/promises";
import path from "node:path";
import { db } from "../db/index.js";
import {
  activityLogs,
  type ActivityLogSensitivity,
  type ActivityLogSource,
} from "../db/schema/activity-logs.js";
import { config } from "../config/index.js";

const LOG_BASE_DIR = path.resolve(process.cwd(), "logs");

const SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|token|auth(orization)?|cookie|api[-_]?key|credential|private[-_]?key|ssn|cvv/i;

const SENSITIVE_SIGNAL_PATTERN =
  /payroll|salary|payslip|bank|tax|ssb|password|reset[-_ ]?password|temp[-_ ]?password|role|permission|rbac|export|import|override|delete|deactivate|terminate|impersonate|audit|platform|org[-_ ]?admin|bulk/i;

export interface ActivityLogInput {
  orgId?: string | null;
  actorId?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  source: ActivityLogSource;
  sensitivity?: ActivityLogSensitivity;
  module?: string | null;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  buttonLabel?: string | null;
  pagePath?: string | null;
  httpMethod?: string | null;
  statusCode?: number | null;
  durationMs?: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | null;
  createdAt?: Date;
}

/**
 * Formats a Date into `YYYY/Mon/DD` in the configured application timezone
 * (e.g. `2026/Dec/21`), so log folders roll over cleanly every local day.
 */
export function formatDailyLogSubpath(date: Date = new Date()): {
  year: string;
  month: string;
  day: string;
  relativeDir: string;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: config.appTimezone || "Asia/Yangon",
    year: "numeric",
    month: "short",
    day: "2-digit",
  });

  const parts = formatter.formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "Jan";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";

  return {
    year,
    month,
    day,
    relativeDir: path.join(year, month, day),
  };
}

export function classifyActivitySensitivity(input: {
  action?: string | null;
  module?: string | null;
  buttonLabel?: string | null;
  pagePath?: string | null;
  resourceType?: string | null;
}): ActivityLogSensitivity {
  const combined = [
    input.module,
    input.action,
    input.buttonLabel,
    input.pagePath,
    input.resourceType,
  ]
    .filter(Boolean)
    .join(" ");

  return SENSITIVE_SIGNAL_PATTERN.test(combined) ? "sensitive" : "standard";
}

export function extractModuleFromPath(urlPath: string): string {
  const clean = urlPath.split("?")[0].replace(/^\/api\/?/, "");
  const firstSegment = clean.split("/").filter(Boolean)[0];
  return firstSegment || "general";
}

export function sanitizeMetadata(
  value: unknown,
  depth = 0,
): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  if (depth > 3) return null;

  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>).slice(0, 25);

  for (const [key, val] of entries) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    if (val === undefined || val === null) continue;
    if (typeof val === "string") {
      out[key] = val.length > 300 ? `${val.slice(0, 300)}...` : val;
    } else if (typeof val === "number" || typeof val === "boolean") {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = val.slice(0, 10).map((item) =>
        typeof item === "string"
          ? item.slice(0, 120)
          : typeof item === "number" || typeof item === "boolean"
            ? item
            : "[Object]",
      );
    } else if (typeof val === "object") {
      out[key] = sanitizeMetadata(val, depth + 1);
    }
  }

  return Object.keys(out).length > 0 ? out : null;
}

async function appendEntriesToDailyFiles(
  entries: Array<ActivityLogInput & { sensitivity: ActivityLogSensitivity; createdAt: Date }>,
): Promise<void> {
  if (entries.length === 0) return;

  // Group entries by daily folder (in case a batch spans midnight)
  const byDir = new Map<
    string,
    { allLines: string[]; sensitiveLines: string[] }
  >();

  for (const entry of entries) {
    const { relativeDir } = formatDailyLogSubpath(entry.createdAt);
    const dirPath = path.join(LOG_BASE_DIR, relativeDir);
    let bucket = byDir.get(dirPath);
    if (!bucket) {
      bucket = { allLines: [], sensitiveLines: [] };
      byDir.set(dirPath, bucket);
    }

    const line = JSON.stringify({
      timestamp: entry.createdAt.toISOString(),
      source: entry.source,
      sensitivity: entry.sensitivity,
      orgId: entry.orgId ?? null,
      actorId: entry.actorId ?? null,
      actorEmail: entry.actorEmail ?? null,
      actorRole: entry.actorRole ?? null,
      module: entry.module ?? null,
      action: entry.action,
      resourceType: entry.resourceType ?? null,
      resourceId: entry.resourceId ?? null,
      buttonLabel: entry.buttonLabel ?? null,
      pagePath: entry.pagePath ?? null,
      httpMethod: entry.httpMethod ?? null,
      statusCode: entry.statusCode ?? null,
      durationMs: entry.durationMs ?? null,
      ipAddress: entry.ipAddress ?? null,
      userAgent: entry.userAgent ?? null,
      ...(entry.metadata ? { metadata: entry.metadata } : {}),
    });

    bucket.allLines.push(line);
    if (entry.sensitivity === "sensitive") {
      bucket.sensitiveLines.push(line);
    }
  }

  for (const [dirPath, bucket] of byDir.entries()) {
    await fs.mkdir(dirPath, { recursive: true });
    if (bucket.allLines.length > 0) {
      await fs.appendFile(
        path.join(dirPath, "all-activity.log"),
        `${bucket.allLines.join("\n")}\n`,
        "utf8",
      );
    }
    if (bucket.sensitiveLines.length > 0) {
      await fs.appendFile(
        path.join(dirPath, "sensitive.log"),
        `${bucket.sensitiveLines.join("\n")}\n`,
        "utf8",
      );
    }
  }
}

/**
 * Persists one or more activity log entries to BOTH PostgreSQL (`activity_logs`)
 * and daily log files (`logs/YYYY/Mon/DD/all-activity.log` + `sensitive.log`).
 * Errors are caught so logging never breaks user requests.
 */
export async function recordActivityLogs(
  inputs: ActivityLogInput | ActivityLogInput[],
): Promise<void> {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  if (list.length === 0) return;

  const normalized = list.map((item) => {
    const sensitivity =
      item.sensitivity ??
      classifyActivitySensitivity({
        action: item.action,
        module: item.module,
        buttonLabel: item.buttonLabel,
        pagePath: item.pagePath,
        resourceType: item.resourceType,
      });

    return {
      ...item,
      sensitivity,
      metadata: sanitizeMetadata(item.metadata),
      createdAt: item.createdAt ?? new Date(),
    };
  });

  const dbValues = normalized.map((item) => ({
    orgId: item.orgId || null,
    actorId: item.actorId || null,
    actorEmail: item.actorEmail || null,
    actorRole: item.actorRole || null,
    source: item.source,
    sensitivity: item.sensitivity,
    module: item.module || null,
    action: item.action.slice(0, 200),
    resourceType: item.resourceType ? item.resourceType.slice(0, 100) : null,
    resourceId: item.resourceId ? item.resourceId.slice(0, 120) : null,
    buttonLabel: item.buttonLabel ? item.buttonLabel.slice(0, 200) : null,
    pagePath: item.pagePath ? item.pagePath.slice(0, 300) : null,
    httpMethod: item.httpMethod || null,
    statusCode: item.statusCode ?? null,
    durationMs: item.durationMs ?? null,
    ipAddress: item.ipAddress ? item.ipAddress.slice(0, 80) : null,
    userAgent: item.userAgent ? item.userAgent.slice(0, 300) : null,
    metadata: item.metadata,
    createdAt: item.createdAt,
  }));

  const [dbResult, fileResult] = await Promise.allSettled([
    db.insert(activityLogs).values(dbValues),
    appendEntriesToDailyFiles(normalized),
  ]);

  if (dbResult.status === "rejected") {
    console.warn(
      "[ActivityLog] DB write failed:",
      dbResult.reason instanceof Error ? dbResult.reason.message : dbResult.reason,
    );
  }
  if (fileResult.status === "rejected") {
    console.warn(
      "[ActivityLog] File write failed:",
      fileResult.reason instanceof Error
        ? fileResult.reason.message
        : fileResult.reason,
    );
  }
}
