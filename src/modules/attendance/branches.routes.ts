import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, asc } from "drizzle-orm";
import { db } from "../../db/index.js";
import { officeLocations } from "../../db/schema/attendance.js";
import { organizations } from "../../db/schema/organizations.js";
import { authorizeRoleOrPermission } from "../../middleware/auth.js";
import { cacheService } from "../../services/cache.service.js";
import { findMatchingBranchByIp, normalizeIp, sanitizeAllowedIps } from "../../utils/ip-match.js";
import { getOrgVerificationSettings } from "./attendance.helpers.js";

export const branchesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // 1. Get Organization Branches / Offices for Map & Geofence
  app.get<{ Querystring: { includeInactive?: string } }>("/branches", async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply
        .status(400)
        .send({ message: "No organization associated with user" });
    }

    const includeInactive = request.query?.includeInactive === "true";

    const branches = await db
      .select()
      .from(officeLocations)
      .where(
        includeInactive
          ? eq(officeLocations.orgId, orgId)
          : and(
              eq(officeLocations.orgId, orgId),
              eq(officeLocations.isActive, true),
            ),
      );

    return reply.send(branches);
  });

  // 1a. Detect Caller's Current IP (for Office Wi-Fi IP setup)

  app.get("/verification-settings", async (request, reply) => {
    const verification = await getOrgVerificationSettings(request.user.orgId);
    return reply.send(verification);
  });

  app.put<{
    Body: {
      gpsCheck?: boolean;
      wifiIpCheck?: boolean;
    };
  }>(
    "/verification-settings",
    {
      preHandler: [
        authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"]),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply
          .status(400)
          .send({ message: "Organization context is required" });
      }
      const updates: Partial<{
        gpsCheck: boolean;
        wifiIpCheck: boolean;
        updatedAt: Date;
      }> = { updatedAt: new Date() };
      if (typeof request.body?.gpsCheck === "boolean") {
        updates.gpsCheck = request.body.gpsCheck;
      }
      if (typeof request.body?.wifiIpCheck === "boolean") {
        updates.wifiIpCheck = request.body.wifiIpCheck;
      }
      const [updated] = await db
        .update(organizations)
        .set(updates)
        .where(eq(organizations.id, orgId))
        .returning({
          gpsCheck: organizations.gpsCheck,
          wifiIpCheck: organizations.wifiIpCheck,
        });
      if (!updated) {
        return reply.status(404).send({ message: "Organization not found" });
      }
      await cacheService.del(`omni:org:verification:${orgId}`);
      return reply.send({
        message: "Verification settings updated",
        gpsCheck: updated.gpsCheck,
        wifiIpCheck: updated.wifiIpCheck,
      });
    },
  );

  app.get("/my-ip", async (request, reply) => {
    const verification = await getOrgVerificationSettings(request.user.orgId);
    const ip = normalizeIp(request.ip);
    let ipMatched = false;
    let matchedBranchName: string | null = null;
    if (verification.wifiIpCheck && request.user.orgId) {
      const branches = await db
        .select()
        .from(officeLocations)
        .where(
          and(
            eq(officeLocations.orgId, request.user.orgId),
            eq(officeLocations.isActive, true),
          ),
        );
      const matched = await findMatchingBranchByIp(ip, branches);
      ipMatched = Boolean(matched);
      matchedBranchName = matched?.name ?? null;
    }
    return reply.send({
      ip,
      wifiIpCheck: verification.wifiIpCheck,
      gpsCheck: verification.gpsCheck,
      ipMatched,
      matchedBranchName,
    });
  });

  // 1b. Create Office Branch & Geofence (HR / Admin)
  app.post<{
    Body: {
      name: string;
      code?: string;
      latitude: string | number;
      longitude: string | number;
      radiusMeters?: number;
      address?: string;
      allowedIps?: string[];
    };
  }>(
    "/branches",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { name, code, latitude, longitude, radiusMeters = 200, address, allowedIps } = request.body || {};
      if (!name?.trim() || latitude === undefined || longitude === undefined || !address?.trim()) {
        return reply.status(400).send({ message: "name, latitude, longitude, and address are required" });
      }

      const [created] = await db
        .insert(officeLocations)
        .values({
          orgId,
          name: name.trim(),
          code: code?.trim() || null,
          latitude: String(latitude),
          longitude: String(longitude),
          radiusMeters: Math.max(20, Math.min(5000, Number(radiusMeters) || 200)),
          address: address?.trim() || null,
          allowedIps: sanitizeAllowedIps(allowedIps),
          isActive: true,
        })
        .returning();

      return reply.status(201).send(created);
    },
  );

  // 1c. Update Office Branch & Geofence
  app.put<{
    Params: { id: string };
    Body: {
      name?: string;
      code?: string;
      latitude?: string | number;
      longitude?: string | number;
      radiusMeters?: number;
      address?: string;
      allowedIps?: string[];
      isActive?: boolean;
    };
  }>(
    "/branches/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      const { id } = request.params;
      const body = request.body || {};

      const [existing] = await db
        .select()
        .from(officeLocations)
        .where(and(eq(officeLocations.id, id), orgId ? eq(officeLocations.orgId, orgId) : undefined))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Branch not found" });
      }

      const [updated] = await db
        .update(officeLocations)
        .set({
          name: body.name?.trim() ?? existing.name,
          code: body.code !== undefined ? body.code?.trim() || null : existing.code,
          latitude: body.latitude !== undefined ? String(body.latitude) : existing.latitude,
          longitude: body.longitude !== undefined ? String(body.longitude) : existing.longitude,
          radiusMeters:
            body.radiusMeters !== undefined
              ? Math.max(20, Math.min(5000, Number(body.radiusMeters) || 200))
              : existing.radiusMeters,
          address: body.address !== undefined ? body.address?.trim() || null : existing.address,
          allowedIps:
            body.allowedIps !== undefined
              ? sanitizeAllowedIps(body.allowedIps)
              : existing.allowedIps,
          isActive: typeof body.isActive === "boolean" ? body.isActive : existing.isActive,
        })
        .where(eq(officeLocations.id, id))
        .returning();

      return reply.send(updated);
    },
  );

  // 1d. Deactivate Office Branch
  app.delete<{ Params: { id: string } }>(
    "/branches/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      const { id } = request.params;
      const [updated] = await db
        .update(officeLocations)
        .set({ isActive: false })
        .where(and(eq(officeLocations.id, id), orgId ? eq(officeLocations.orgId, orgId) : undefined))
        .returning();

      if (!updated) {
        return reply.status(404).send({ message: "Branch not found" });
      }
      return reply.send({ message: "Branch deactivated", id: updated.id });
    },
  );

  // 1d-2. Resolve shortened Google Maps URLs to coordinates (SSRF-safe allowlist)
  app.post<{ Body: { url?: string } }>(
    "/resolve-map-link",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const rawUrl = request.body?.url?.trim();
      if (!rawUrl) {
        return reply.status(400).send({ message: "URL is required" });
      }

      const ALLOWED_HOSTS = new Set([
        "maps.app.goo.gl",
        "goo.gl",
        "www.google.com",
        "google.com",
        "maps.google.com",
      ]);

      const extractCoords = (targetUrl: string): { latitude: number; longitude: number } | null => {
        const patterns = [
          /@(-?\d+\.\d+),(-?\d+\.\d+)/,
          /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/,
          /[?&](?:q|ll|query)=(-?\d+\.\d+),(-?\d+\.\d+)/,
        ];
        for (const pattern of patterns) {
          const match = targetUrl.match(pattern);
          if (match) {
            const latitude = Number(match[1]);
            const longitude = Number(match[2]);
            if (
              Number.isFinite(latitude) &&
              Number.isFinite(longitude) &&
              latitude >= -90 &&
              latitude <= 90 &&
              longitude >= -180 &&
              longitude <= 180
            ) {
              return { latitude, longitude };
            }
          }
        }
        return null;
      };

      let currentUrl = rawUrl;
      for (let hop = 0; hop < 4; hop++) {
        let parsed: URL;
        try {
          parsed = new URL(currentUrl);
        } catch {
          return reply.status(400).send({ message: "Invalid map URL" });
        }

        if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
          return reply.status(400).send({ message: "Only Google Maps links are supported" });
        }

        const direct = extractCoords(currentUrl);
        if (direct) {
          return reply.send({ ...direct, resolvedUrl: currentUrl });
        }

        const res = await fetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          headers: { "User-Agent": "WorkHub-MapResolver/1.0" },
        });
        const location = res.headers.get("location");
        if (!location) {
          break;
        }
        currentUrl = new URL(location, currentUrl).toString();
      }

      const finalCoords = extractCoords(currentUrl);
      if (!finalCoords) {
        return reply.status(422).send({ message: "Could not extract coordinates from that Google Maps link" });
      }
      return reply.send({ ...finalCoords, resolvedUrl: currentUrl });
    },
  );
};
