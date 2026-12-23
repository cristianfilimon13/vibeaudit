import { describe, expect, it } from "vitest";

import { redactSecrets } from "@/lib/audit/secret-redaction";

/**
 * SECURITY GUARDIAN — secrets must never reach any served or exported surface.
 *
 * This used to be a characterization test documenting a leak: the old `secret`
 * refinement phase masked only the per-Finding fields (into
 * `sourceMetadata.redactedFields`) and left `AuditResult.markdownRaw` verbatim,
 * so the export shipped the secret in cleartext.
 *
 * Redaction now runs at the write boundary (`runDomain` → `redactSecrets`),
 * destroying the secret in place before the first DB write. These tests now
 * assert the secret is ABSENT at rest. The compiled export renderer and route
 * tests cover the served download path using these already-redacted values.
 */
describe("secrets are redacted at the write boundary", () => {
  it("destroys the secret in markdown + finding fields before persistence", () => {
    const SECRET = "ghp_abcd1234efgh5678ijkl9012mnop3456qrst";

    // What the auditor emitted — the secret quoted in both the report body and
    // a structured finding.
    const auditorMarkdown = [
      "## Findings",
      "### H-01: Hardcoded credential",
      "```ts",
      `const token = '${SECRET}';`,
      "```",
    ].join("\n");
    const findingDescription = `Hardcoded GitHub token ${SECRET} in source.`;
    const findingCodeSnippet = `const token = '${SECRET}';`;

    // `runDomain` applies `redactSecrets` to each before the first DB write.
    const persistedMarkdown = redactSecrets(auditorMarkdown);
    const persistedDescription = redactSecrets(findingDescription);
    const persistedCodeSnippet = redactSecrets(findingCodeSnippet);

    // At rest: none of the persisted values contains the secret, and the
    // provider prefix survives as a rotation aid.
    for (const field of [
      persistedMarkdown,
      persistedDescription,
      persistedCodeSnippet,
    ]) {
      expect(field.changed).toBe(true);
      expect(field.value).not.toContain(SECRET);
      expect(field.value).toContain("ghp_***REDACTED***");
    }

    // Read surfaces serve these persisted values, so none can reconstruct the
    // destroyed secret.
    expect(persistedMarkdown.value).not.toContain(SECRET);
    expect(persistedDescription.value).not.toContain(SECRET);
    expect(persistedCodeSnippet.value).not.toContain(SECRET);
  });

  it("masks connection-string and env-assignment secrets fully at rest", () => {
    const CONNECTION = "postgres://app_user:hunter2@db.internal:5432/app";
    const ENV = "JWT_SECRET=supersecretvalue";
    const auditorMarkdown = `Database: ${CONNECTION}\nEnv: ${ENV}`;

    const { value, changed } = redactSecrets(auditorMarkdown);

    expect(changed).toBe(true);
    expect(value).not.toContain("app_user");
    expect(value).not.toContain("hunter2");
    expect(value).not.toContain("supersecretvalue");
    expect(value).toContain("postgres://***REDACTED***@***REDACTED***");
    expect(value).toContain("JWT_SECRET=***REDACTED***");
  });
});
