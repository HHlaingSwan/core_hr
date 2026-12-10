import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";

const mockData = vi.hoisted(() => ({
  members: [
    {
      id: "org-admin-1",
      employeeCode: "ADMIN-001",
      name: "System Org Admin",
      email: "orgadmin@example.com",
      avatarUrl: null,
      role: "org_admin",
      roleId: null,
      isOrgAdmin: true,
      branchId: null,
      departmentId: null,
      departmentName: null,
      designation: "Organization Admin",
      orgRank: 1,
      managerId: null,
      managerName: null,
      active: true,
    },
    {
      id: "emp-1",
      employeeCode: "EMP-001",
      name: "Alice CEO",
      email: "alice@example.com",
      avatarUrl: null,
      role: "admin",
      roleId: null,
      isOrgAdmin: false,
      branchId: null,
      departmentId: null,
      departmentName: "Executive",
      designation: "CEO",
      orgRank: 1,
      managerId: "org-admin-1",
      managerName: "System Org Admin",
      active: true,
    },
    {
      id: "emp-2",
      employeeCode: "EMP-002",
      name: "Bob Engineer",
      email: "bob@example.com",
      avatarUrl: null,
      role: "employee",
      roleId: null,
      isOrgAdmin: false,
      branchId: null,
      departmentId: null,
      departmentName: "Engineering",
      designation: "Software Engineer",
      orgRank: 3,
      managerId: "emp-1",
      managerName: "Alice CEO",
      active: true,
    },
  ],
}));

vi.mock("../src/middleware/auth.js", async () => {
  const actual = await vi.importActual<typeof import("../src/middleware/auth.js")>(
    "../src/middleware/auth.js"
  );
  return {
    ...actual,
    authenticate: async (request: FastifyRequest, _reply: FastifyReply) => {
      request.user = {
        userId: "emp-1",
        email: "alice@example.com",
        role: "admin",
        name: "Alice CEO",
        orgId: "org-1",
        isOrgAdmin: false,
      };
    },
  };
});

vi.mock("../src/db/index.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => {
          const result: unknown[] & { orderBy?: () => Promise<unknown[]> } = [];
          result.orderBy = async () => mockData.members;
          return result;
        },
        innerJoin: () => ({
          where: async () => [],
        }),
      }),
    }),
  },
}));

import { employeesRoutes } from "../src/modules/employees/employees.routes.js";

describe("GET /api/employees/org-chart", () => {
  it("excludes orgadmin accounts even when active employees report to them", async () => {
    const app = Fastify();
    await app.register(employeesRoutes, { prefix: "/api/employees" });
    await app.ready();

    const res = await app.inject({
      method: "GET",
      url: "/api/employees/org-chart",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      count: number;
      employees: Array<{
        id: string;
        isOrgAdmin: boolean;
        managerId: string | null;
        managerName: string | null;
      }>;
    };

    expect(body.count).toBe(2);
    expect(body.employees.map((e) => e.id)).toEqual(["emp-1", "emp-2"]);
    expect(body.employees.some((e) => e.isOrgAdmin)).toBe(false);

    const alice = body.employees.find((e) => e.id === "emp-1");
    expect(alice?.managerId).toBeNull();
    expect(alice?.managerName).toBeNull();

    const bob = body.employees.find((e) => e.id === "emp-2");
    expect(bob?.managerId).toBe("emp-1");
    expect(bob?.managerName).toBe("Alice CEO");

    await app.close();
  });
});
