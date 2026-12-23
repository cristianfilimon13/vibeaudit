import { describe, expect, it } from "vitest";

import {
  GITHUB_TOKEN_PREFIXES,
  githubTokenPrefix,
  redactAndCapFindingBody,
  redactSecrets,
  redactThenCap,
} from "@/lib/audit/secret-redaction";

// The PAT and OAuth fixtures share the same 36-character synthetic body.
const githubTokenBody = "aB12cD".repeat(6);

describe("redactSecrets", () => {
  it("redacts each secret family inside a multi-line markdown blob", () => {
    const input = [
      "## Findings",
      "Production key xkeysib-super-secret-value is committed.",
      "Rotate sk-live-secret-now immediately.",
      "GitHub PAT ghp_abcd1234efgh5678 leaked, also github_pat_AB12cd34_EF leaked.",
      "Cal.com key cal_live_zzz999 in source.",
      "JWT_SECRET=supersecretvalue lives in the env file.",
      "DB at postgres://audit_user:secret@db.internal:5432/app",
    ].join("\n");

    const { value, changed } = redactSecrets(input);

    expect(changed).toBe(true);
    expect(value).not.toBeNull();
    const out = value!;

    // API keys keep the provider prefix (with its delimiter), body redacted.
    expect(out).toContain("xkeysib-***REDACTED***");
    expect(out).toContain("sk-***REDACTED***");
    expect(out).toContain("ghp_***REDACTED***");
    expect(out).toContain("github_pat_***REDACTED***");
    expect(out).toContain("cal_live_***REDACTED***");

    // Env assignments: full mask (no leading chars of the secret).
    expect(out).toContain("JWT_SECRET=***REDACTED***");

    // Connection strings: full mask of credentials AND host.
    expect(out).toContain("postgres://***REDACTED***@***REDACTED***");

    // No raw secret value survives anywhere.
    expect(out).not.toContain("super-secret-value");
    expect(out).not.toContain("live-secret-now");
    expect(out).not.toContain("abcd1234efgh5678");
    expect(out).not.toContain("supersecretvalue");
    expect(out).not.toContain("audit_user");
    expect(out).not.toContain("db.internal");
  });

  it("masks env assignments fully, removing the leading two characters", () => {
    const { value, changed } = redactSecrets("PRIVATE_KEY=absolutely-private");
    expect(changed).toBe(true);
    expect(value).toBe("PRIVATE_KEY=***REDACTED***");
    expect(value).not.toContain("ab***REDACTED***");
  });

  it("masks connection-string credentials and host fully", () => {
    const { value, changed } = redactSecrets(
      "Database URL postgres://audit_user:secret@db.internal:5432/app"
    );
    expect(changed).toBe(true);
    expect(value).toContain("postgres://***REDACTED***@***REDACTED***");
    expect(value).not.toContain("au***REDACTED***");
    expect(value).not.toContain("audit_user");
  });

  it("leaves placeholders untouched and reports changed=false", () => {
    const input = "API_KEY=your-api-key\nDB_SECRET=changeme\nTOKEN=example-token";
    const { value, changed } = redactSecrets(input);
    expect(changed).toBe(false);
    expect(value).toBe(input);
  });

  it("returns { value: null, changed: false } for null input", () => {
    expect(redactSecrets(null)).toEqual({ value: null, changed: false });
  });

  it("does not report changed=false when a secret was masked", () => {
    expect(redactSecrets("nothing secret here").changed).toBe(false);
    expect(redactSecrets("ghp_abcd1234efgh5678").changed).toBe(true);
  });
});

describe("redactSecrets — edge cases", () => {
  it("is a fixed point: re-redacting already-redacted text never leaks or double-mangles", () => {
    // The reparse/continue path reads `markdownRaw` (already redacted) and runs
    // the auditor again, so redactSecrets sees its own output. The redacted form
    // must be stable — re-running it produces byte-identical text.
    const blob = [
      "Rotate sk-live-secretvalue123 now.",
      "GitHub ghp_abcd1234efgh5678 leaked.",
      "JWT_SECRET=supersecretvalue in env.",
      "DB postgres://app_user:hunter2@db.internal:5432/app",
    ].join("\n");

    const once = redactSecrets(blob);
    expect(once.changed).toBe(true);

    const twice = redactSecrets(once.value);
    expect(twice.value).toBe(once.value); // fixed point — no further mutation
    expect(twice.value).not.toContain("secretvalue123");
    expect(twice.value).not.toContain("abcd1234efgh5678");
    expect(twice.value).not.toContain("supersecretvalue");
    expect(twice.value).not.toContain("hunter2");
    // The REDACTED marker is inert — no pattern re-matches inside it.
    expect(twice.value).toContain("ghp_***REDACTED***");
  });

  it("fully masks a line where the env-assignment value is itself a prefixed API key", () => {
    // The api-key mask (the body) lies inside the env-assignment mask (the
    // whole value). The union is masked, so the prefix must not survive.
    const { value, changed } = redactSecrets("API_KEY=sk-live-realsecretvalue123");
    expect(changed).toBe(true);
    expect(value).toBe("API_KEY=***REDACTED***");
    expect(value).not.toContain("realsecretvalue123");
    expect(value).not.toContain("sk-***REDACTED***"); // env mask wins, prefix gone
  });

  it("masks connection-string credentials and host but keeps the trailing db path", () => {
    const { value, changed } = redactSecrets(
      "mongodb://admin:p4ssw0rd@cluster.mongo.net:27017/production"
    );
    expect(changed).toBe(true);
    expect(value).toContain("mongodb://***REDACTED***@***REDACTED***");
    expect(value).not.toContain("admin");
    expect(value).not.toContain("p4ssw0rd");
    expect(value).not.toContain("cluster.mongo.net");
    // The database name after the host is not a credential — it survives.
    expect(value).toContain("/production");
  });

  it("redacts every occurrence when the same secret appears multiple times", () => {
    const { value, changed } = redactSecrets(
      "First: ghp_abcd1234efgh5678. Again: ghp_abcd1234efgh5678."
    );
    expect(changed).toBe(true);
    expect(value).not.toContain("abcd1234efgh5678");
    expect(value).toBe("First: ghp_***REDACTED***. Again: ghp_***REDACTED***.");
  });

  it.each([
    ['DB_PASSWORD="hunter2plaintext"', 'DB_PASSWORD="***REDACTED***"'],
    ['API_KEY="abc123def456"', 'API_KEY="***REDACTED***"'],
    ["SECRET='s3cr3tvalue42'", "SECRET='***REDACTED***'"],
  ])("masks a quoted env-assignment value without a known prefix: %s", (input, expected) => {
    expect(redactSecrets(input)).toEqual({ value: expected, changed: true });
  });

  it("returns { value: null, changed: false } for undefined input", () => {
    expect(redactSecrets(undefined)).toEqual({ value: null, changed: false });
  });
});

describe("redactSecrets — quoted env values", () => {
  it.each([
    ["spaces", 'export DB_PASSWORD="correct horse battery staple" # prod', " # prod"],
    ["the other quote", `export DB_PASSWORD="it's hunter2"`, ""],
    ["an escaped quote", String.raw`export DB_PASSWORD="hun\"ter2 pass" # prod`, " # prod"],
    ["an escaped backslash at the end", String.raw`export DB_PASSWORD="hunter2\\" or "b"`, ' or "b"'],
    ["a backslash before the last quote", String.raw`export DB_PASSWORD="hunter2\"`, ""],
    ["an API key", 'export DB_PASSWORD="sk-live-hunter2 and more"', ""],
    ["a connection string", 'export DB_PASSWORD="postgres://admin:hunter2@db.internal/app"', ""],
    ["another assignment", `export DB_PASSWORD="hunter2 TOKEN='inner value' tail"`, ""],
  ])("masks the whole value when it holds %s", (_name, input, after) => {
    expect(redactSecrets(input)).toEqual({
      value: `export DB_PASSWORD="***REDACTED***"${after}`,
      changed: true,
    });
  });

  it("masks every quoted value of a line", () => {
    expect(redactSecrets(`A_TOKEN="one two" B_SECRET='three four' C_API_KEY=five`)).toEqual({
      value: `A_TOKEN="***REDACTED***" B_SECRET='***REDACTED***' C_API_KEY=***REDACTED***`,
      changed: true,
    });
  });

  it.each(['"', "'"])("masks an adjacent assignment in %s quotes after a bare value", (quote) => {
    const input = `TOKEN=demo;DB_PASSWORD=${quote}private demo${quote}`;
    expect(redactSecrets(input)).toEqual({
      value: `TOKEN=***REDACTED***;DB_PASSWORD=${quote}***REDACTED***${quote}`,
      changed: true,
    });
  });

  it("keeps a placeholder in one shell statement from exempting the next", () => {
    expect(redactSecrets("TOKEN=example;DB_PASSWORD=private;SECRET='hidden value'").value).toBe(
      "TOKEN=example;DB_PASSWORD=***REDACTED***;SECRET='***REDACTED***'"
    );
  });

  it("keeps masking the tail of a bare value that contains a semicolon", () => {
    expect(redactSecrets("TOKEN=demo;still-private").value).toBe("TOKEN=***REDACTED***");
  });

  it("is a fixed point on a quoted value", () => {
    const once = redactSecrets(`DB_PASSWORD="correct horse" SECRET='s3cr3t value'`).value;

    expect(once).toBe(`DB_PASSWORD="***REDACTED***" SECRET='***REDACTED***'`);
    expect(redactSecrets(once).value).toBe(once);
  });

  it.each([
    ['API_KEY="your-api-key"'],
    ['API_KEY="<token>"'],
    ['API_KEY="<your token here>"'],
    ['DB_PASSWORD="changeme"'],
    ["DB_PASSWORD='changeme'"],
    ['TOKEN="example-token"'],
    ['API_KEY=""'],
    ["API_KEY=''"],
  ])("leaves the placeholder %s untouched", (input) => {
    expect(redactSecrets(input)).toEqual({ value: input, changed: false });
  });

  it.each([
    ['API_KEY="<tok3n>"', 'API_KEY="***REDACTED***"'],
    ['API_KEY="<token>hunter2"', 'API_KEY="***REDACTED***"'],
    // The unquoted form keeps the output it had.
    ["API_KEY=<token>", "API_KEY=***REDACTED***"],
  ])("masks %s, which is not a quoted placeholder", (input, expected) => {
    expect(redactSecrets(input)).toEqual({ value: expected, changed: true });
  });

  it("masks the whole value when the placeholder word sits inside an API key", () => {
    expect(redactSecrets('PASSWORD="prefix sk-example suffix-secret"')).toEqual({
      value: 'PASSWORD="***REDACTED***"',
      changed: true,
    });
  });

  it.each(["my example passphrase", "notchangeme!", "this-is-your-password", "your-real-passphrase"])(
    "masks a quoted passphrase containing a placeholder word in %s",
    (value) => {
      expect(redactSecrets('SECRET="' + value + '"')).toEqual({
        value: 'SECRET="***REDACTED***"',
        changed: true,
      });
    }
  );

  it.each(["`", ",", ")", "]", "."])("recognizes a literal final backslash before %s and long prose", (separator) => {
    const suffix = separator + " more text".repeat(60);
    expect(redactSecrets("PASSWORD='fake\\'" + suffix).value).toBe("PASSWORD='***REDACTED***'" + suffix);
  });

  it("keeps a literal final backslash inside a single-quoted credential before a long comment", () => {
    const comment = " # " + "demo".repeat(160);
    expect(redactSecrets("PASSWORD='keep private\\'" + comment).value).toBe("PASSWORD='***REDACTED***'" + comment);
  });

  it("masks the outer value as well as the embedded secrets in a longer example", () => {
    expect(
      redactSecrets(`SECRET="example: TOKEN=s3cr3tvalue42 DB_PASSWORD='correct horse'"`)
    ).toEqual({
      value: 'SECRET="***REDACTED***"',
      changed: true,
    });
  });

  it("masks a value that comes after a quote that is never closed", () => {
    expect(redactSecrets(`A_TOKEN='x B_SECRET="hunter2 pass"`)).toEqual({
      value: `A_TOKEN='x B_SECRET="***REDACTED***"`,
      changed: true,
    });
    // The opening quote of B_SECRET closes A_TOKEN; B_SECRET is still read.
    expect(redactSecrets(`A_TOKEN="x B_SECRET="hunter2 pass"`).value).not.toContain("hunter2");
  });

  // A lowercase name matches ordinary code, and a false positive cannot be undone.
  it.each([['api_key="abc123def456"'], ["password='hunter2'"], ['PATH="/usr/bin:/bin"']])(
    "leaves %s untouched: no uppercase name with a keyword",
    (input) => {
      expect(redactSecrets(input)).toEqual({ value: input, changed: false });
    }
  );

  // The evidence backfill reads a window of the redacted file by line number.
  it.each([
    ["LF", 'DB_PASSWORD="\nconst a = "b";\nAPI_KEY="abc123\ndef456"'],
    ["CRLF", 'DB_PASSWORD="\r\nconst a = "b";\r\nAPI_KEY="abc123\r\ndef456"'],
    ["a backslash before the LF", 'API_KEY="abc123\\\ndef456"'],
  ])("never masks across a line break, so the line count stays (%s)", (_name, input) => {
    expect(redactSecrets(input)).toEqual({ value: input, changed: false });
  });
});

describe("redactSecrets — AWS and Stripe keys", () => {
  // The prefix and the body are apart, so no secret scanner takes a fixture for
  // a real key.
  const AWS_BODY = "Q7ZX2M4K9PLT3VBN";
  const STRIPE_BODY = "51H8xAbCdEfGhIjKlMnOpQrSt";

  it.each([["AKIA"], ["ASIA"]])("masks an %s access key and keeps the prefix", (prefix) => {
    expect(AWS_BODY).toHaveLength(16);
    expect(redactSecrets(`key ${prefix}${AWS_BODY}, in clear`)).toEqual({
      value: `key ${prefix}***REDACTED***, in clear`,
      changed: true,
    });
  });

  it.each([
    ["15 characters", `AKIA${AWS_BODY.slice(1)}`],
    ["17 characters", `AKIA${AWS_BODY}X`],
    ["a lowercase character", `AKIA${AWS_BODY.slice(1)}x`],
    ["a letter before it", `XAKIA${AWS_BODY}`],
  ])("leaves AKIA with %s untouched: not an access key", (_name, input) => {
    expect(redactSecrets(input)).toEqual({ value: input, changed: false });
  });

  it.each([["sk_live_"], ["rk_live_"]])("masks a %s key and keeps the prefix", (prefix) => {
    expect(redactSecrets(`stripe(${prefix}${STRIPE_BODY})`)).toEqual({
      value: `stripe(${prefix}***REDACTED***)`,
      changed: true,
    });
  });

  it("leaves a Stripe test key untouched", () => {
    const input = `stripe(sk_test_${STRIPE_BODY})`;
    expect(redactSecrets(input)).toEqual({ value: input, changed: false });
  });

  it("masks the keys under a name without a keyword, quoted or not", () => {
    expect(redactSecrets(`AWS_ACCESS_KEY_ID="AKIA${AWS_BODY}"`).value).toBe(
      'AWS_ACCESS_KEY_ID="AKIA***REDACTED***"'
    );
    expect(redactSecrets(`STRIPE=sk_live_${STRIPE_BODY}`).value).toBe(
      "STRIPE=sk_live_***REDACTED***"
    );
  });
});

describe("redactSecrets — linear time on adversarial input", () => {
  // One file in the audited repo reaches this function. A pattern that
  // backtracks quadratically turns a 256 KiB file into tens of seconds of
  // blocked worker; the bounded patterns finish in milliseconds.
  const SIZE = 262_144;
  it("scans a chain of overlapping bare values once and finds the final quoted value", () => {
    const input = `${"TOKEN=".repeat(Math.ceil(SIZE / 6))}SECRET="private demo"`;
    const started = performance.now();
    const { value } = redactSecrets(input);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(value?.includes("private")).toBe(false);
  }, 5_000);

  // The GitHub prefixes whose body has no `_`: a body that ends in `_` never matches.
  const GITHUB_BODIES = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]
    .map((prefix) => ` ${prefix}${"a".repeat(64)}_`)
    .join("");

  // `@/` after the repeated scheme makes the connection-string pattern try a
  // userinfo at every `a://`: only the 512-character bound keeps that linear.
  it.each([
    ["repeated TOKEN, with no `=`", "TOKEN".repeat(Math.ceil(SIZE / 5)).slice(0, SIZE)],
    ["repeated `a://`", "a://".repeat(SIZE / 4)],
    ["repeated `a://`, then `@/`", `${"a://".repeat(SIZE / 4 - 1)}@/`],
    // Each prefix starts a match, and each body ends in `_`, where the closing
    // word boundary fails: the body is scanned and given back once per start.
    [
      "repeated GitHub token bodies that end in `_`",
      GITHUB_BODIES.repeat(Math.ceil(SIZE / GITHUB_BODIES.length)),
    ],
  ])("redacts %s in under 1 s", (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(SIZE - 2);

    const started = performance.now();
    const { value, changed } = redactSecrets(input);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(1_000);
    expect(changed).toBe(false);
    expect(value).toBe(input);
  }, 5_000);

  // Each opening quote starts a scan for its closing quote. No input closes a
  // quote inside the 512-character bound.
  const MIB = 1_048_576;
  const fill = (unit: string) => unit.repeat(Math.ceil(MIB / unit.length));

  it.each([
    ["one quote that is never closed", `API_KEY="${"a".repeat(MIB)}`],
    ["one quote, then backslashes", `API_KEY="${"\\".repeat(MIB)}`],
    ["a quote opened on every line", fill('API_KEY="\n')],
    ["a quote that closes past the bound, again and again", fill(`API_KEY="${"a ".repeat(257)}`)],
    ["both quotes open in every window", fill(`TOKEN="${"a ".repeat(130)}TOKEN='${"a ".repeat(130)}`)],
  ])("reads 1 MiB of %s in under 100 ms", (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(MIB);

    // The fastest of five runs: the other test files share the CPU, and a slow
    // pattern is slow every time.
    const runsMs = Array.from({ length: 5 }, () => {
      const started = performance.now();
      redactSecrets(input);
      return performance.now() - started;
    });

    expect(Math.min(...runsMs)).toBeLessThan(100);
    const { value, changed } = redactSecrets(input);
    expect(changed).toBe(false);
    expect(value === input).toBe(true);
  }, 10_000);
});

describe("redactSecrets — GitHub token prefixes", () => {
  it.each([["gho_"], ["ghu_"], ["ghs_"], ["ghr_"]])(
    "masks the body of a %s token and keeps the prefix",
    (prefix) => {
      const input = `git said: auth failed for ${prefix}16C7e42F292c6912E7710c838347Ae178B4a here`;

      expect(redactSecrets(input)).toEqual({
        value: `git said: auth failed for ${prefix}***REDACTED*** here`,
        changed: true,
      });
    }
  );

  it.each([
    [`ghp_${githubTokenBody}`, "ghp_***REDACTED***"],
    ["github_pat_11ABCDEFG0_abcdefXYZ123", "github_pat_***REDACTED***"],
  ])("keeps the redacted form of %s", (input, expected) => {
    expect(redactSecrets(input)).toEqual({ value: expected, changed: true });
  });

  // A prefix added to the list must reach the pattern too.
  it.each(GITHUB_TOKEN_PREFIXES.map((prefix) => [prefix]))(
    "redacts a token with the listed prefix %s",
    (prefix) => {
      expect(redactSecrets(`${prefix}AbCd1234EfGh5678`)).toEqual({
        value: `${prefix}***REDACTED***`,
        changed: true,
      });
    }
  );

  it("lists the six GitHub token prefixes", () => {
    expect([...GITHUB_TOKEN_PREFIXES].sort()).toEqual(
      ["github_pat_", "gho_", "ghp_", "ghr_", "ghs_", "ghu_"].sort()
    );
  });

  it.each([
    ["github_pat_11ABCDEFG0_abc", "github_pat_"],
    ["ghp_abcd1234", "ghp_"],
    ["gho_abcd1234", "gho_"],
    ["ghu_abcd1234", "ghu_"],
    ["ghs_abcd1234", "ghs_"],
    ["ghr_abcd1234", "ghr_"],
  ])("githubTokenPrefix(%s) is %s", (value, prefix) => {
    expect(githubTokenPrefix(value)).toBe(prefix);
  });

  it.each([["sk-ant-abc"], ["ghx_abcd1234"], ["xyzghs_abcd"], [""], ["GHS_abcd1234"]])(
    "githubTokenPrefix(%s) is null",
    (value) => {
      expect(githubTokenPrefix(value)).toBeNull();
    }
  );
});

describe("redactSecrets — realistic secrets keep their redacted form", () => {
  // Outputs pinned from the redaction before the length bounds: bounding the
  // backtracking parts must not change what a realistic secret turns into.
  it.each([
    [
      "ANTHROPIC key in config: sk-ant-api03-Xk9pL2mN8qR4tV6wY1zA3bC5dE7fG9hJ-kLmNoPqRsTuVwXyZ012345_abcDEF-AA",
      "ANTHROPIC key in config: sk-***REDACTED***",
    ],
    [
      `Workflow uses ghp_${githubTokenBody} to push tags`,
      "Workflow uses ghp_***REDACTED*** to push tags",
    ],
    [
      "DATABASE_PASSWORD=Pr0d!Passw0rd#2024 is set in the production config",
      "DATABASE_PASSWORD=***REDACTED*** is set in the production config",
    ],
    [
      "Connect with postgres://user:pass@host/db before running migrations",
      "Connect with postgres://***REDACTED***@***REDACTED***/db before running migrations",
    ],
    [
      `export GITHUB_TOKEN=gho_${githubTokenBody}`,
      "export GITHUB_TOKEN=***REDACTED***",
    ],
  ])("%s", (input, expected) => {
    expect(redactSecrets(input)).toEqual({ value: expected, changed: true });
  });
});

describe("redactSecrets — documented length limits", () => {
  it("redacts an env name with exactly 128 characters before the keyword, not 129", () => {
    const at128 = `${"A".repeat(128)}TOKEN=s3cr3tvalue42`;
    const at129 = `${"A".repeat(129)}TOKEN=s3cr3tvalue42`;

    expect(redactSecrets(at128)).toEqual({
      value: `${"A".repeat(128)}TOKEN=***REDACTED***`,
      changed: true,
    });
    expect(redactSecrets(at129)).toEqual({ value: at129, changed: false });
  });

  it("redacts an env name with exactly 128 characters after the keyword, not 129", () => {
    const at128 = `TOKEN${"B".repeat(128)}=s3cr3tvalue42`;
    const at129 = `TOKEN${"B".repeat(129)}=s3cr3tvalue42`;

    expect(redactSecrets(at128)).toEqual({
      value: `TOKEN${"B".repeat(128)}=***REDACTED***`,
      changed: true,
    });
    expect(redactSecrets(at129)).toEqual({ value: at129, changed: false });
  });

  it("redacts a connection string with a 512-character userinfo, not 513", () => {
    const at512 = `postgres://${"u".repeat(512)}@db.internal/app`;
    const at513 = `postgres://${"u".repeat(513)}@db.internal/app`;

    expect(redactSecrets(at512)).toEqual({
      value: "postgres://***REDACTED***@***REDACTED***/app",
      changed: true,
    });
    expect(redactSecrets(at513).changed).toBe(false);
  });

  it.each([['"'], ["'"]])("redacts a value of 512 characters between %s quotes, not 513", (quote) => {
    const at512 = `API_KEY=${quote}${"v".repeat(512)}${quote}`;
    const at513 = `API_KEY=${quote}${"v".repeat(513)}${quote}`;

    expect(redactSecrets(at512)).toEqual({
      value: `API_KEY=${quote}***REDACTED***${quote}`,
      changed: true,
    });
    expect(redactSecrets(at513)).toEqual({ value: at513, changed: false });
  });

  it.each(['"', "'"])("leaves an over-limit %s value with an escaped quote intact", (quote) => {
    const body = `ab\\${quote}${"x".repeat(509)}`;
    expect(body).toHaveLength(513);
    const input = `TOKEN=${quote}${body}${quote}`;
    expect(redactSecrets(input)).toEqual({ value: input, changed: false });
  });

  it.each(['"', "'"])("masks a literal backslash before %s and a long dotenv comment in every field", (quote) => {
    for (const prefix of ["#", " # ", "\t# ", "# another \\" + quote + "word"]) {
      const comment = prefix + "note ".repeat(160);
      const input = "PASSWORD=" + quote + "keep private\\" + quote + comment;
      const masked = "PASSWORD=" + quote + "***REDACTED***" + quote + comment;
      expect(redactAndCapFindingBody({ description: input, codeSnippet: input, suggestion: input })).toEqual({
        description: masked,
        codeSnippet: masked,
        suggestion: masked,
        redactionApplied: true,
      });
    }
  });

  it("allows a trailing backslash at the length limit before a line break", () => {
    const input = `TOKEN="${"x".repeat(511)}\\"\r\nnext line`;
    expect(redactSecrets(input).value).toBe('TOKEN="***REDACTED***"\r\nnext line');
  });

  // The 512-character bound counts the userinfo as written. A mask that ran
  // first would grow it (a 1-character secret becomes `***REDACTED***`) and
  // push a userinfo inside the bound past it, leaving the user in clear.
  it.each([
    ["sk-a"],
    ["ghp_a"],
    ["github_pat_a"],
    ["xkeysib-a"],
    ["cal_live_a"],
    ["sk_live_a"],
    ["A_TOKEN=x'"],
    ["A_TOKEN='x'"],
  ])(
    "redacts a 505-character userinfo that ends in `%s`",
    (tail) => {
      const userinfo = `admin_user:${"p".repeat(505 - 11 - 1 - tail.length)}-${tail}`;
      expect(userinfo).toHaveLength(505);

      expect(redactSecrets(`postgres://${userinfo}@db.internal:5432/app`)).toEqual({
        value: "postgres://***REDACTED***@***REDACTED***/app",
        changed: true,
      });
    }
  );

  it("redacts a connection string with a 32-letter scheme, not 33", () => {
    const at32 = `${"a".repeat(32)}://admin_user:hunter2pass@db.internal:5432/app`;
    const at33 = `${"a".repeat(33)}://admin_user:hunter2pass@db.internal:5432/app`;

    expect(redactSecrets(at32)).toEqual({
      value: `${"a".repeat(32)}://***REDACTED***@***REDACTED***/app`,
      changed: true,
    });
    expect(redactSecrets(at33)).toEqual({ value: at33, changed: false });
  });
});

// Every pattern runs on the text as written, and the masks apply in one pass.
// With one pass after another, a mask changes what the next pattern sees: a
// connection-string mask that ran first cut the env name out of the host and
// left the end of its value in clear.
describe("redactSecrets — overlapping secrets", () => {
  it.each([["SECRET"], ["TOKEN"], ["PASSWORD"], ["API_KEY"], ["PRIVATE_KEY"]])(
    "masks an env value whose name sits in a connection-string host (%s)",
    (keyword) => {
      expect(redactSecrets(`https://user:pass@api.internal?${keyword}=prefix/suffix`)).toEqual({
        value: "https://***REDACTED***@***REDACTED***",
        changed: true,
      });
    }
  );

  // The placeholder check reads the env value with the API-key and
  // connection-string spans already masked. On the value as written, the
  // placeholder word inside the key (`sk-example`) exempted the whole value,
  // and only the key body was masked: `prefix/` and `/suffix-secret` stayed in
  // clear.
  const ENV_KEYWORDS = ["SECRET", "TOKEN", "PASSWORD", "API_KEY", "PRIVATE_KEY"];
  const KEY_PREFIXES = [
    "sk-",
    "ghp_",
    "github_pat_",
    "xkeysib-",
    "cal_live_",
    "sk_live_",
    "rk_live_",
  ];
  const PLACEHOLDERS = ["example", "changeme", "your-key"];
  const PLACEHOLDER_IN_KEY = ENV_KEYWORDS.flatMap((keyword) =>
    KEY_PREFIXES.flatMap((prefix) =>
      PLACEHOLDERS.map((placeholder) => [keyword, `${prefix}${placeholder}`])
    )
  );

  it.each(PLACEHOLDER_IN_KEY)(
    "masks the whole %s value when a placeholder word sits inside the API key %s",
    (keyword, key) => {
      expect(redactSecrets(`${keyword}=prefix/${key}/suffix-secret`)).toEqual({
        value: `${keyword}=***REDACTED***`,
        changed: true,
      });
    }
  );

  it("masks the whole env value when a placeholder word sits inside a connection string", () => {
    expect(redactSecrets("DB_PASSWORD=postgres://example:hunter2@db.internal/app")).toEqual({
      value: "DB_PASSWORD=***REDACTED***",
      changed: true,
    });
  });
});

describe("redactThenCap", () => {
  it("masks an sk- key that crosses the cap, leaving no unmasked piece of it", () => {
    const input = `${"x".repeat(90)} sk-ant-abcdefghijklmnopqrstuvwxyz0123456789`;

    const out = redactThenCap(input, 100);

    expect(out).toBe(`${"x".repeat(90)} sk-***RED`);
    expect(out).not.toContain("ant-");
    expect(out).not.toContain("abcdef");
  });

  it("masks a connection string cut before its `@`", () => {
    // A cut before redaction would leave `postgres://admin_user:hun` with no
    // `@`, which no pattern matches, so the head of the credential would leak.
    const input = `${"x".repeat(70)} postgres://admin_user:hunter2pass@db.internal:5432/app`;

    const out = redactThenCap(input, 96);

    expect(out).toHaveLength(96);
    expect(out).not.toContain("admin_user");
    expect(out).not.toContain("hun");
    expect(out.endsWith(" postgres://***REDACTED***")).toBe(true);
  });

  it("returns short text redacted and whole", () => {
    expect(redactThenCap("JWT_SECRET=supersecretvalue", 8_000)).toBe("JWT_SECRET=***REDACTED***");
    expect(redactThenCap("nothing secret here", 8_000)).toBe("nothing secret here");
  });
});
