import { describe, expect, it } from "vitest";

import {
  serializeGithubInstallation,
  serializeGithubInstallations,
} from "@/lib/github/installation-serialization";

describe("serializeGithubInstallation", () => {
  it("converts installationId and accountId BigInts to strings so JSON.stringify works", () => {
    const row = {
      id: "row-1",
      installationId: 12345678901234n,
      accountId: 98765432109876n,
      accountLogin: "vibeaudit-co",
      accountType: "Organization",
    };

    const serialized = serializeGithubInstallation(row);

    expect(serialized.installationId).toBe("12345678901234");
    expect(serialized.accountId).toBe("98765432109876");
    expect(() => JSON.stringify(serialized)).not.toThrow();
  });

  it("serializes a list and keeps non-BigInt fields untouched", () => {
    const rows = [
      {
        id: "row-1",
        installationId: 1n,
        accountId: 2n,
        accountLogin: "octocat",
        accountType: "User",
      },
    ];

    const [serialized] = serializeGithubInstallations(rows);

    expect(serialized.installationId).toBe("1");
    expect(serialized.accountId).toBe("2");
    expect(serialized.accountLogin).toBe("octocat");
  });

  it("handles null/undefined ids without throwing", () => {
    const row = {
      id: "row-1",
      installationId: null,
      accountId: null,
      accountLogin: "x",
      accountType: "User",
    };

    const serialized = serializeGithubInstallation(row);

    expect(serialized.installationId).toBeNull();
    expect(serialized.accountId).toBeNull();
  });
});
