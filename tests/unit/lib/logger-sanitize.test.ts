import { describe, it, expect } from "vitest";
import { log, sanitizeText, scrubSecretsFromText } from "@/lib/logger";

// Mirror of the sanitize logic in src/lib/logger.ts so we can unit-test the
// contract without wrestling with Winston's transport pipeline. Its string
// branch is the source's own `sanitizeText`. The logger test below verifies
// the wired-up logger doesn't throw on a top-level sensitive meta key (e.g.
// `email`).

function sanitize(obj: unknown): unknown {
  if (typeof obj === "string") {
    return sanitizeText(obj);
  }
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const lk = k.toLowerCase();
      if (
        lk.includes("password") ||
        lk.includes("secret") ||
        lk.includes("token") ||
        lk.includes("api_key") ||
        lk.includes("apikey")
      ) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitize(v);
      }
    }
    return out;
  }
  return obj;
}

describe("sanitize (logger PII masking contract)", () => {
  it("masks an email substring inside a plain string value", () => {
    expect(sanitize("hello foo@bar.com world")).toBe(
      "hello f***o@bar.com world"
    );
  });

  it("masks emails on object values (top-level)", () => {
    expect(sanitize({ email: "user@example.com" })).toEqual({
      email: "u***r@example.com",
    });
  });

  it("redacts password keys regardless of case", () => {
    expect(sanitize({ password: "secret123" })).toEqual({
      password: "[REDACTED]",
    });
    expect(sanitize({ Password: "secret123" })).toEqual({
      Password: "[REDACTED]",
    });
  });

  it("redacts apiKey / api_key / token / secret keys", () => {
    expect(sanitize({ apiKey: "k_xyz" })).toEqual({ apiKey: "[REDACTED]" });
    expect(sanitize({ api_key: "k_xyz" })).toEqual({ api_key: "[REDACTED]" });
    expect(sanitize({ accessToken: "t" })).toEqual({
      accessToken: "[REDACTED]",
    });
    expect(sanitize({ clientSecret: "s" })).toEqual({
      clientSecret: "[REDACTED]",
    });
  });

  it("recurses into nested objects", () => {
    expect(
      sanitize({
        user: { email: "deep@example.com", token: "leak-me" },
        ok: true,
      })
    ).toEqual({
      user: { email: "d***p@example.com", token: "[REDACTED]" },
      ok: true,
    });
  });

  it("preserves non-string, non-object values", () => {
    expect(sanitize(42)).toBe(42);
    expect(sanitize(null)).toBe(null);
    expect(sanitize(true)).toBe(true);
  });

  it("masks short local-part emails (<=2 chars)", () => {
    expect(sanitize("a@b.com")).toBe("a***@b.com");
  });
});

// H-m1: exercise the REAL (unexported) source `sanitize` via the wired-up logger.
// We capture what the Console transport actually emits to stdout/stderr so the
// assertion fails if the source stops scrubbing secret-shaped VALUES — the mirror
// above can't catch a regression in the source itself.
describe("logger scrubs secret-shaped values under innocuous keys (source wiring)", () => {
  // Winston's Console transport writes to `console._stdout`/`console._stderr`
  // (see node_modules/winston/lib/winston/transports/console.js), not directly to
  // process.stdout — patch those so we capture the formatted line synchronously.
  function captureLog(fn: () => void, stream: "stdout" | "stderr"): string {
    const key = stream === "stdout" ? "_stdout" : "_stderr";
    const target = (console as unknown as Record<string, NodeJS.WriteStream>)[key];
    const original = target.write.bind(target);
    let captured = "";
    // @ts-expect-error - test-only monkeypatch of the write signature
    target.write = (chunk: unknown) => {
      captured += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    };
    try {
      fn();
    } finally {
      target.write = original;
    }
    return captured;
  }

  it("masks an API key passed under an innocuous `data` key", () => {
    const out = captureLog(
      () => log.info("event", { data: "sk-ant-abc123def456" }),
      "stdout"
    );
    expect(out).toContain("sk-***REDACTED***");
    expect(out).not.toContain("abc123def456");
  });

  it("masks a Bearer token embedded in an innocuous string value", () => {
    const out = captureLog(
      () =>
        log.warn("event", {
          note: "Authorization: Bearer eyJhbg.payload.sig",
        }),
      "stderr"
    );
    expect(out).toContain("Bearer ***REDACTED***");
    expect(out).not.toContain("eyJhbg.payload.sig");
  });

  // The connection-string bound counts the userinfo as written. An email mask
  // run first would grow a 1-character password (`x@` → `x***@`) and push a
  // 512-character userinfo past the bound, leaving the user in clear.
  it("masks a connection string with a 512-character userinfo that ends in an email-like `x@`", () => {
    const userinfo = `admin_${"u".repeat(504)}:x`;
    expect(userinfo).toHaveLength(512);

    const out = captureLog(
      () => log.info("event", { note: `postgres://${userinfo}@db.internal:5432/app` }),
      "stdout"
    );

    expect(out).toContain("postgres://***REDACTED***@***REDACTED***/app");
    expect(out).not.toContain("admin_");
  });

  // The email mask runs on the text as written, like the secret patterns. A
  // secret mask applied first hides the email from the email pattern
  // (`alice-sk-prod@` becomes `alice-sk-***REDACTED***@`, which it no longer
  // matches) and leaves the local part in clear.
  it.each([["sk-prod"], ["ghp_prod"], ["github_pat_prod"], ["xkeysib-prod"], ["cal_live_prod"]])(
    "masks an email whose local part ends in `%s`",
    (key) => {
      const out = captureLog(
        () => log.info("event", { note: `contact alice-${key}@example.com` }),
        "stdout"
      );

      expect(out).toContain("contact ***REDACTED***@example.com");
      expect(out).not.toContain("alice");
    }
  );

  it("masks the whole env value when a placeholder word sits inside an API key", () => {
    const out = captureLog(
      () => log.info("event", { note: "PASSWORD=prefix/sk-example/suffix-secret" }),
      "stdout"
    );

    expect(out).toContain("PASSWORD=***REDACTED***");
    expect(out).not.toContain("suffix-secret");
    expect(sanitizeText("PASSWORD=prefix/sk-example/suffix-secret")).toBe("PASSWORD=***REDACTED***");
  });

  it("masks an email whose domain holds an API key", () => {
    const out = captureLog(
      () => log.info("event", { note: "contact alice@sk-prod.example.com" }),
      "stdout"
    );

    expect(out).toContain("contact a***e@sk-***REDACTED***.example.com");
  });
});

describe("scrubSecretsFromText caps the scan on oversized values (R4)", () => {
  it("truncates very large strings while still redacting a secret in the kept head", () => {
    const out = scrubSecretsFromText(
      `sk-ant-leadingsecret123456 ${"x".repeat(300_000)}`
    );
    // Bounded output (head + marker), not the full ~300KB input.
    expect(out.length).toBeLessThan(300_000);
    expect(out).toContain("truncated");
    // Head secret still redacted; the raw body is never emitted.
    expect(out).toContain("sk-***REDACTED***");
    expect(out).not.toContain("leadingsecret123456");
  });

  it("drops the tail entirely — a secret past the cap is never emitted", () => {
    const out = scrubSecretsFromText(`${"y".repeat(300_000)}sk-ant-tailsecret999`);
    expect(out).not.toContain("tailsecret999");
  });

  it("drops a secret straddling the cap boundary whole (cut on the whitespace before it)", () => {
    // Internal cap is 256_000. Size the prefix so "DB_PASSWORD=topleak" sits at
    // the tail end of the window and "secret" spills past the cap. The cut
    // lands on the last whitespace of the window, so the whole assignment goes
    // with the dropped tail and no fragment of it is emitted.
    const CAP = 256_000;
    const headToken = "DB_PASSWORD=topleak"; // 19 chars; value spills past the cap
    const input = `${"A".repeat(CAP - headToken.length - 1)} DB_PASSWORD=topleaksecret`;

    const out = scrubSecretsFromText(input);

    expect(out).not.toContain("DB_PASSWORD");
    expect(out).not.toContain("topleak");
    expect(out).toContain("…[+26 chars truncated]");
  });

  it("hides quoted credentials despite a placeholder word or a long trailing comment", () => {
    const comment = " # " + "note ".repeat(160);
    const text = "SECRET='long example passphrase' PASSWORD='keep private\\'" + comment;
    for (const clean of [scrubSecretsFromText, sanitizeText]) {
      expect(clean(text)).toBe("SECRET='***REDACTED***' PASSWORD='***REDACTED***'" + comment);
    }
  });

  it.each(['"', "'"])("scrubs a literal backslash before %s and a long dotenv comment", (quote) => {
    for (const gap of ["", " ", "\t"]) {
      const comment = gap + "# " + "note ".repeat(160);
      const input = "PASSWORD=" + quote + "keep private\\" + quote + comment;
      for (const clean of [scrubSecretsFromText, sanitizeText]) {
        expect(clean(input)).toBe("PASSWORD=" + quote + "***REDACTED***" + quote + comment);
      }
    }
  });

  it.each(["", "TOKEN=demo;"])("drops a quoted assignment straddling the cap after %j", (prefix) => {
    const CAP = 256_000;
    const kept = prefix + 'DB_PASSWORD="correct horse ba';
    const head = "A".repeat(CAP - kept.length - 1);
    const input = `${head} ${kept}ttery staple" contact foo@bar.com`;
    expect(input.slice(0, CAP).endsWith(` ${kept}`)).toBe(true);

    const marker = `A…[+${input.length - head.length} chars truncated]`;
    for (const out of [scrubSecretsFromText(input), sanitizeText(input)]) {
      expect(out.slice(-marker.length)).toBe(marker);
      expect(out.includes("correct")).toBe(false);
      expect(out.includes("DB_PASSWORD")).toBe(false);
    }
  });
});

describe("sanitizeText finds emails in linear time", () => {
  // `sanitize()` runs on every string value of every log call. An email
  // pattern that retries every start inside a long run of local-part
  // characters takes tens of seconds on one value just under the cap; the
  // linear scan finishes in milliseconds.
  const SIZE = 200_000;

  it.each([
    ["a run of local-part characters with no `@`", "a".repeat(SIZE)],
    ["an `@` before a domain run with no final label", `a@${"a.".repeat(SIZE / 2)}`],
  ])("leaves %s unchanged in under 1 s", (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(SIZE);

    const started = performance.now();
    const out = sanitizeText(input);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(1_000);
    expect(out).toBe(input);
  }, 5_000);

  it("masks an email at the end of a long run of local-part characters", () => {
    expect(sanitizeText(`${"a".repeat(SIZE)}b@example.com`)).toBe("a***b@example.com");
  });
});

describe("log API does not throw on top-level and nested sensitive meta", () => {
  it("accepts top-level email meta key", () => {
    expect(() =>
      log.info("test_event", { email: "abc@def.com" })
    ).not.toThrow();
  });

  it("accepts mixed safe + sensitive keys", () => {
    expect(() =>
      log.info("test_event", { email: "x@y.com", token: "shouldnotleak" })
    ).not.toThrow();
  });

  it("accepts nested meta", () => {
    expect(() =>
      log.warn("nested", {
        user: { email: "deep@example.com", apiKey: "k" },
      })
    ).not.toThrow();
  });
});
