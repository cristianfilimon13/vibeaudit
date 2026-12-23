import { describe, it, expect, vi } from "vitest";

import { Prisma } from "@/generated/prisma";
import { isSlugUniqueViolation, withSlugRetry } from "@/lib/slug/retry";
import {
  adapterUniqueViolationMeta,
  foreignKnownRequestError,
} from "../../fixtures/prisma-errors";

// Under @prisma/adapter-pg a P2002 has no `meta.target`: the columns sit in
// `meta.driverAdapterError.cause.constraint.fields`. In `next dev` the error can
// also come from another copy of the Prisma runtime. A slug race must still be
// recognized, or withSlugRetry never retries it.

function adapterError(constraint: string, fields: string[]) {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "7",
    meta: adapterUniqueViolationMeta("Project", constraint, fields),
  });
}

describe("isSlugUniqueViolation", () => {
  it("recognizes a slug violation in the driver-adapter shape", () => {
    expect(
      isSlugUniqueViolation(adapterError("projects_userId_slug_key", ['"userId"', "slug"])),
    ).toBe(true);
  });

  it("recognizes a slug violation from another Prisma runtime copy", () => {
    expect(
      isSlugUniqueViolation(
        foreignKnownRequestError(
          "P2002",
          adapterUniqueViolationMeta("Project", "projects_userId_slug_key", ['"userId"', "slug"]),
        ),
      ),
    ).toBe(true);
  });

  it("still recognizes the legacy meta.target shape", () => {
    const error = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "7",
      meta: { target: ["userId", "slug"] },
    });
    expect(isSlugUniqueViolation(error)).toBe(true);
  });

  it("does not take a name violation for a slug race", () => {
    expect(
      isSlugUniqueViolation(adapterError("projects_live_user_name_key", ['"userId"', "name"])),
    ).toBe(false);
  });

  it("does not take a non-P2002 error for a slug race", () => {
    expect(isSlugUniqueViolation(foreignKnownRequestError("P2025"))).toBe(false);
    expect(isSlugUniqueViolation(new Error("slug"))).toBe(false);
  });
});

describe("withSlugRetry", () => {
  it("retries a slug race in the driver-adapter shape", async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(adapterError("projects_userId_slug_key", ['"userId"', "slug"]))
      .mockResolvedValueOnce("created");

    await expect(withSlugRetry(fn)).resolves.toBe("created");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not retry a name violation", async () => {
    const nameError = adapterError("projects_live_user_name_key", ['"userId"', "name"]);
    const fn = vi.fn<() => Promise<string>>().mockRejectedValue(nameError);

    await expect(withSlugRetry(fn)).rejects.toBe(nameError);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
