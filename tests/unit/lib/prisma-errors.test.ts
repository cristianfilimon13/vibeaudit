import { describe, it, expect } from "vitest";

import { Prisma } from "@/generated/prisma";
import { isPrismaKnownError, uniqueViolationFields } from "@/lib/prisma-errors";
import {
  adapterUniqueIndexViolationMeta,
  adapterUniqueViolationMeta,
  foreignKnownRequestError,
} from "../../fixtures/prisma-errors";

function known(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError(`boom ${code}`, {
    code,
    clientVersion: "7",
    meta,
  });
}

describe("isPrismaKnownError", () => {
  it("accepts an error of this module's class", () => {
    expect(isPrismaKnownError(known("P2025"))).toBe(true);
  });

  it("accepts an error from another Prisma runtime copy", () => {
    const foreign = foreignKnownRequestError("P2025");
    expect(foreign).not.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(isPrismaKnownError(foreign)).toBe(true);
  });

  it("checks the code when one is given", () => {
    expect(isPrismaKnownError(known("P2002"), "P2002")).toBe(true);
    expect(isPrismaKnownError(known("P2002"), "P2025")).toBe(false);
  });

  it("refuses other errors", () => {
    expect(isPrismaKnownError(new Error("P2002"), "P2002")).toBe(false);
    expect(isPrismaKnownError({ name: "PrismaClientKnownRequestError", code: "P2002" })).toBe(
      false,
    );
    expect(
      isPrismaKnownError(new Prisma.PrismaClientValidationError("bad", { clientVersion: "7" })),
    ).toBe(false);
    expect(isPrismaKnownError(null)).toBe(false);
  });
});

describe("uniqueViolationFields", () => {
  it("reads and unquotes the driver-adapter fields", () => {
    const error = known(
      "P2002",
      adapterUniqueViolationMeta("Project", "projects_live_user_name_key", ['"userId"', "name"]),
    );
    expect(uniqueViolationFields(error)).toEqual(["userId", "name"]);
  });

  it("reads meta.target", () => {
    expect(uniqueViolationFields(known("P2002", { target: ["userId", "slug"] }))).toEqual([
      "userId",
      "slug",
    ]);
  });

  it("reads the fields of an error from another Prisma runtime copy", () => {
    const foreign = foreignKnownRequestError(
      "P2002",
      adapterUniqueViolationMeta("Project", "projects_userId_slug_key", ['"userId"', "slug"]),
    );
    expect(uniqueViolationFields(foreign)).toEqual(["userId", "slug"]);
  });

  it("reads the columns from a default index name when the adapter names only the index", () => {
    const error = known(
      "P2002",
      adapterUniqueIndexViolationMeta("Project", "projects", "projects_userId_slug_key"),
    );
    expect(uniqueViolationFields(error)).toEqual(["userId", "slug"]);
  });

  it("reads the columns of a partial index that has its own name", () => {
    const error = known(
      "P2002",
      adapterUniqueIndexViolationMeta("Project", "projects", "projects_live_user_name_key"),
    );
    expect(uniqueViolationFields(error)).toEqual(["userId", "name"]);
  });

  it("reads the index columns of an error from another Prisma runtime copy", () => {
    const foreign = foreignKnownRequestError(
      "P2002",
      adapterUniqueIndexViolationMeta("AuditRun", "audit_runs", "audit_runs_projectId_slug_key"),
    );
    expect(uniqueViolationFields(foreign)).toEqual(["projectId", "slug"]);
  });

  it("is empty for an index name it cannot read", () => {
    expect(
      uniqueViolationFields(
        known("P2002", adapterUniqueIndexViolationMeta("Project", "projects", "projects_odd_idx")),
      ),
    ).toEqual([]);
    expect(
      uniqueViolationFields(
        known("P2002", adapterUniqueIndexViolationMeta("Project", "projects", "other_slug_key")),
      ),
    ).toEqual([]);
  });

  it("is empty when the violation names no columns", () => {
    expect(uniqueViolationFields(known("P2002"))).toEqual([]);
    expect(
      uniqueViolationFields(
        known("P2002", { driverAdapterError: { cause: { kind: "UniqueConstraintViolation" } } }),
      ),
    ).toEqual([]);
  });

  it("is empty for anything but a P2002", () => {
    expect(uniqueViolationFields(known("P2025", { target: ["id"] }))).toEqual([]);
    expect(uniqueViolationFields(new Error("unique"))).toEqual([]);
  });
});
