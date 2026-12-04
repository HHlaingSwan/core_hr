import { describe, expect, it, vi } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";

const mockState = vi.hoisted(() => ({ role: "employee" }));

vi.mock("../src/db/index", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            { role: mockState.role, roleId: null, isOrgAdmin: false },
          ],
        }),
        innerJoin: () => ({
          where: async () => [],
        }),
      }),
    }),
  },
}));

import { authorize, hasRoleOrPermission } from "../src/middleware/auth";

describe("legacy role authorization", () => {
  it.each([
    ["finance", "payroll"],
    ["payroll", "finance"],
  ])("allows %s through the %s alias in both guards", async (role, allowed) => {
    mockState.role = role;
    expect(await hasRoleOrPermission("user-1", [allowed], [])).toBe(true);

    const reply = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
    };
    await authorize([allowed])(
      { user: { role } } as FastifyRequest,
      reply as unknown as FastifyReply
    );
    expect(reply.status).not.toHaveBeenCalled();
    expect(reply.send).not.toHaveBeenCalled();
  });

  it("denies unrelated roles in both guards", async () => {
    mockState.role = "employee";
    expect(await hasRoleOrPermission("user-1", ["payroll"], [])).toBe(false);

    const reply = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
    };
    await authorize(["payroll"])(
      { user: { role: "employee" } } as FastifyRequest,
      reply as unknown as FastifyReply
    );
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ error: "Forbidden" })
    );
  });

  it("does not grant platform superadmin access through an alias", async () => {
    const reply = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
    };
    await authorize(["superadmin"])(
      { user: { role: "finance" } } as FastifyRequest,
      reply as unknown as FastifyReply
    );
    expect(reply.status).toHaveBeenCalledWith(403);
  });
});
