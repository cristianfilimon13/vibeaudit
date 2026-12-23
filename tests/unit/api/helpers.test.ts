import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
    auth: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

import { Prisma } from "@/generated/prisma";
import { prismaErrorResponse } from "@/lib/api/helpers";
import { foreignKnownRequestError } from "../../fixtures/prisma-errors";

function knownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError(`boom ${code}`, {
    code,
    clientVersion: "7",
  });
}

describe("prismaErrorResponse", () => {
  it("maps P2025 (record not found) to 404", () => {
    expect(prismaErrorResponse(knownError("P2025")).status).toBe(404);
  });

  it("maps P2002 (unique constraint) to 409", () => {
    expect(prismaErrorResponse(knownError("P2002")).status).toBe(409);
  });

  it("maps P2003 (foreign key) to 409", () => {
    expect(prismaErrorResponse(knownError("P2003")).status).toBe(409);
  });

  it("maps an unmapped Prisma code to 500", () => {
    expect(prismaErrorResponse(knownError("P2010")).status).toBe(500);
  });

  it("maps a plain (non-Prisma) Error to 500", () => {
    expect(prismaErrorResponse(new Error("oops")).status).toBe(500);
  });
});

// In `next dev` the PrismaClient cached on globalThis can come from another
// bundle's copy of the Prisma runtime, so its errors are not instances of this
// module's Prisma.PrismaClientKnownRequestError. The mapping must still hold.
describe("prismaErrorResponse — error from another Prisma runtime copy", () => {
  it("the fixture really is another class", () => {
    expect(foreignKnownRequestError("P2002")).not.toBeInstanceOf(
      Prisma.PrismaClientKnownRequestError,
    );
  });

  it("maps P2002 to 409, not 500", () => {
    expect(prismaErrorResponse(foreignKnownRequestError("P2002")).status).toBe(409);
  });

  it("maps P2025 to 404, not 500", () => {
    expect(prismaErrorResponse(foreignKnownRequestError("P2025")).status).toBe(404);
  });

  it("maps P2003 to 409, not 500", () => {
    expect(prismaErrorResponse(foreignKnownRequestError("P2003")).status).toBe(409);
  });
});
