import { describe, expect, it } from "vitest";

import { scrubSecretsFromText } from "@/lib/logger";
import { sanitizeText } from "@/lib/log-scrub";

describe("scrubSecretsFromText", () => {
  it("redacts API key patterns (keeps provider prefix)", () => {
    expect(scrubSecretsFromText("sk-ant-abc123rest")).toBe("sk-***REDACTED***");
    expect(scrubSecretsFromText("token ghp_abcd1234efgh5678 leaked")).toContain(
      "ghp_***REDACTED***"
    );
    expect(scrubSecretsFromText("token ghp_abcd1234efgh5678 leaked")).not.toContain(
      "abcd1234efgh5678"
    );
  });

  it("redacts env-assignment secrets (full mask)", () => {
    expect(scrubSecretsFromText("DB_PASSWORD=hunter2")).toBe("DB_PASSWORD=***REDACTED***");
    expect(scrubSecretsFromText("JWT_SECRET=supersecretvalue")).toBe(
      "JWT_SECRET=***REDACTED***"
    );
    expect(scrubSecretsFromText("JWT_SECRET=supersecretvalue")).not.toContain(
      "supersecretvalue"
    );
  });

  it("redacts connection-string credentials", () => {
    const out = scrubSecretsFromText("postgres://audit_user:secret@db.internal:5432/app");
    expect(out).toContain("postgres://***REDACTED***@***REDACTED***");
    expect(out).not.toContain("secret@db.internal");
  });

  it("redacts Bearer tokens (log-only, more aggressive than at-rest)", () => {
    const out = scrubSecretsFromText("Authorization: Bearer eyJhbGciOiJ.payload.sig");
    expect(out).toContain("Bearer ***REDACTED***");
    expect(out).not.toContain("eyJhbGciOiJ.payload.sig");
  });

  it("masks a token even when its label is also the preceding Bearer token", () => {
    expect(scrubSecretsFromText("Bearer bEaReR\tprivate.value (401)")).toBe(
      "Bearer ***REDACTED***\t***REDACTED*** (401)"
    );
  });

  // The Bearer mask runs on the text as written. An API-key mask applied first
  // cut the token at its `*` and left the rest of it in clear.
  it("masks a whole Bearer token that holds an API key", () => {
    const out = scrubSecretsFromText("Authorization: Bearer sk-abc.def");
    expect(out).toBe("Authorization: Bearer ***REDACTED***");
  });

  it("masks the whole env value when a placeholder word sits inside an API key", () => {
    expect(scrubSecretsFromText("PASSWORD=prefix/sk-example/suffix-secret")).toBe(
      "PASSWORD=***REDACTED***"
    );
  });

  it("redacts quoted env values and AWS and Stripe keys", () => {
    expect(scrubSecretsFromText(`DB_PASSWORD="correct horse" SECRET='s3cr3t value'`)).toBe(
      `DB_PASSWORD="***REDACTED***" SECRET='***REDACTED***'`
    );
    expect(
      scrubSecretsFromText(`id AKIA${"Q7ZX2M4K9PLT3VBN"} key sk_live_${"51H8xAbCdEfGhIj"}`)
    ).toBe("id AKIA***REDACTED*** key sk_live_***REDACTED***");
  });

  it("leaves secret-free text untouched", () => {
    expect(scrubSecretsFromText("worker started on port 3135")).toBe(
      "worker started on port 3135"
    );
  });
});

describe("scrubSecretsFromText on a value over the 256 000-character cap", () => {
  const CAP = 256_000;

  it.each([499, 512])("masks a quoted value of length %i ending in a backslash at the cut", (size) => {
    const secret = "s".repeat(size - 1) + "\\";
    const input = (' PASSWORD="' + secret + '"').padStart(CAP - 1, "x") + " " + "z".repeat(32);
    for (const scrub of [scrubSecretsFromText, sanitizeText]) {
      const end = scrub(input).slice(-600);
      expect(end).not.toContain(secret);
      expect(end).toContain('PASSWORD="***REDACTED***"');
      expect(end).toContain("chars truncated]");
    }
  });

  it("never emits a Bearer token that crosses the cap", () => {
    const token = [
      Buffer.from('{"typ":"JWT","alg":"HS256"}').toString("base64url"),
      Buffer.from('{"sub":"fixture"}').toString("base64url"),
      "synthetic-signature",
    ].join(".");
    const label = "Authorization: Bearer ";
    const headFiller = "word ".repeat(Math.floor((CAP - label.length - 20) / 5));
    const head = `${headFiller}${label}`;
    const tail = " trailing".repeat(Math.ceil((300_000 - head.length - token.length) / 9));
    const input = `${head}${token}${tail}`.slice(0, 300_000);
    expect(head.length).toBeLessThan(CAP);
    expect(head.length + token.length).toBeGreaterThan(CAP);

    const out = scrubSecretsFromText(input);

    expect(out).not.toContain(token);
    expect(out).not.toContain(token.slice(0, 8));
    expect(out).toContain("chars truncated]");
    expect(out.length).toBeLessThanOrEqual(CAP + 40);
  });

  // A cut at a character position, before redaction, would split the
  // connection string before its `@`: no pattern matches the fragment, and the
  // user and the start of the password would reach the log in clear.
  it("never emits part of a connection string whose `@` falls past the cap", () => {
    const connection = "postgres://admin_user:hunter2secret@db.internal:5432/app";
    const headFiller = "word ".repeat(Math.floor((CAP - 30) / 5));
    const tail = " trailing".repeat(Math.ceil((300_000 - headFiller.length) / 9));
    const input = `${headFiller}${connection}${tail}`.slice(0, 300_000);
    // The cap falls inside the password, past the user.
    expect(headFiller.length + connection.indexOf("hunter2") + "hunter2".length).toBeLessThan(CAP);
    expect(headFiller.length + connection.indexOf("@")).toBeGreaterThan(CAP);

    const out = scrubSecretsFromText(input);

    expect(out).not.toContain("admin_user");
    expect(out).not.toContain("hunter2");
    expect(out).toContain("chars truncated]");
    expect(out.length).toBeLessThanOrEqual(CAP + 40);
  });

  it("returns only the truncation marker when the window has no whitespace", () => {
    const out = scrubSecretsFromText("y".repeat(300_000));

    expect(out).toBe("…[+300000 chars truncated]");
  });

  // A quoted value can hold whitespace, so the last whitespace of the window
  // can sit inside it. A cut there drops the closing quote: no pattern matches
  // the rest, and the start of the password reaches the log in clear.
  describe("when the cap falls inside a quoted assignment", () => {
    /** A long text where `secret` crosses the cap: `kept` is its part before it. */
    function across(secret: string, kept: string) {
      const head = `${"word ".repeat(50_000)}${"w".repeat(CAP - 250_000 - kept.length - 1)}`;
      const input = `${head} ${secret}${" trailing".repeat(5_000)}`;
      expect(secret.startsWith(kept)).toBe(true);
      expect(input.slice(0, CAP)).toBe(`${head} ${kept}`);
      return { input, cutAtHead: `${head}…[+${input.length - head.length} chars truncated]` };
    }

    it.each([
      [
        "double quotes",
        'DB_PASSWORD="correct horse battery staple"',
        'DB_PASSWORD="correct horse batt',
      ],
      [
        "single quotes",
        "DB_PASSWORD='correct horse battery staple'",
        "DB_PASSWORD='correct horse batt",
      ],
      [
        "double quotes immediately after a bare assignment",
        'TOKEN=demo;DB_PASSWORD="private demo"',
        'TOKEN=demo;DB_PASSWORD="private de',
      ],
      [
        "single quotes immediately after a bare assignment",
        "TOKEN=demo;DB_PASSWORD='private demo'",
        "TOKEN=demo;DB_PASSWORD='private de",
      ],
      [
        "only the closing quote past the cap",
        'DB_PASSWORD="correct horse battery staple"',
        'DB_PASSWORD="correct horse battery staple',
      ],
      // The last whitespace before the inner assignment is inside the outer one.
      [
        "an assignment inside another",
        `A_SECRET='first part B_TOKEN="second part" third part'`,
        `A_SECRET='first part B_TOKEN="second pa`,
      ],
      // A cut right before the name would split the connection string before its `@`.
      [
        "an assignment glued to a connection string",
        'postgres://admin_user:hunter2,API_KEY="x@db.internal/app second part"',
        'postgres://admin_user:hunter2,API_KEY="x@db.internal/app second pa',
      ],
    ])("cuts on the whitespace before the assignment: %s", (_name, secret, kept) => {
      const { input, cutAtHead } = across(secret, kept);

      // A plain boolean: a failed `toBe` would print a 256 000-character diff.
      const out = scrubSecretsFromText(input);
      expect(out.slice(-80)).toBe(cutAtHead.slice(-80));
      expect(out === cutAtHead).toBe(true);
    });

    it("keeps and masks a quoted assignment that ends before the cap", () => {
      const { input } = across(
        'DB_PASSWORD="correct horse" then more text',
        'DB_PASSWORD="correct horse" then mo'
      );

      const out = scrubSecretsFromText(input);

      expect(out.slice(-80)).toContain(' DB_PASSWORD="***REDACTED***" then…[+');
      expect(out.includes("correct")).toBe(false);
    });
  });
});
