import { describe, it, expect } from "vitest";
import {
  projectCreateSchema,
  projectSourceUpdateSchema,
  projectUpdateSchema,
} from "@/lib/schemas/project";
import { findingUpdateSchema } from "@/lib/schemas/finding";
import { auditRunTriggerSchema } from "@/lib/schemas/audit-run";
import { acceptedRiskCreateSchema, acceptedRiskUpdateSchema } from "@/lib/schemas/accepted-risk";
import { promptConfigUpdateSchema } from "@/lib/schemas/prompt-config";
import { auditExportQuerySchema } from "@/lib/schemas/audit-export";
import { githubTokenSchema } from "@/lib/schemas/user";

describe("projectCreateSchema", () => {
  it("validates valid input", () => {
    const result = projectCreateSchema.safeParse({
      name: "My Project",
      repoPath: "/path/to/repo",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.repoType).toBe("filesystem");
      expect(result.data.branch).toBe("main");
      expect(result.data.autoStartFirstAudit).toBe(true);
      expect(result.data.useByok).toBe(false);
      expect(result.data.confirmDuplicate).toBe(false);
    }
  });

  it("rejects empty name", () => {
    const result = projectCreateSchema.safeParse({
      name: "",
      repoPath: "/path",
    });
    expect(result.success).toBe(false);
  });

  // The wizard's engine picker: the same OpenRouter rule as the run trigger.
  it("accepts an engine for the first run", () => {
    const result = projectCreateSchema.safeParse({
      name: "My Project",
      repoPath: "/path/to/repo",
      engine: "codex_cli",
    });
    expect(result.success).toBe(true);
  });

  it("accepts OpenRouter with a known model", () => {
    const result = projectCreateSchema.safeParse({
      name: "My Project",
      repoPath: "/path/to/repo",
      engine: "openrouter",
      engineModel: "x-ai/grok-4.6",
    });
    expect(result.success).toBe(true);
  });

  it("rejects OpenRouter without a model or with an unknown one", () => {
    for (const engineModel of [undefined, "acme/unknown-model"]) {
      const result = projectCreateSchema.safeParse({
        name: "My Project",
        repoPath: "/path/to/repo",
        engine: "openrouter",
        engineModel,
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects an unknown engine", () => {
    const result = projectCreateSchema.safeParse({
      name: "My Project",
      repoPath: "/path/to/repo",
      engine: "local_llm",
    });
    expect(result.success).toBe(false);
  });

  it("rejects missing repoPath", () => {
    const result = projectCreateSchema.safeParse({
      name: "Project",
    });
    expect(result.success).toBe(false);
  });

  it("rejects name over 200 chars", () => {
    const result = projectCreateSchema.safeParse({
      name: "a".repeat(201),
      repoPath: "/path",
    });
    expect(result.success).toBe(false);
  });

  it("accepts github_pat repoType", () => {
    const result = projectCreateSchema.safeParse({
      name: "Project",
      repoPath: "https://github.com/org/repo",
      repoType: "github_pat",
    });
    expect(result.success).toBe(true);
  });

  it("rejects legacy github repoType", () => {
    const result = projectCreateSchema.safeParse({
      name: "Project",
      repoPath: "https://github.com/org/repo",
      repoType: "github",
    });
    expect(result.success).toBe(false);
  });

  it("rejects invalid repoType", () => {
    const result = projectCreateSchema.safeParse({
      name: "Project",
      repoPath: "/path",
      repoType: "svn",
    });
    expect(result.success).toBe(false);
  });

  it("accepts optional description", () => {
    const result = projectCreateSchema.safeParse({
      name: "Project",
      repoPath: "/path",
      description: "A description",
    });
    expect(result.success).toBe(true);
  });

  it("rejects description over 2000 chars", () => {
    const result = projectCreateSchema.safeParse({
      name: "Project",
      repoPath: "/path",
      description: "a".repeat(2001),
    });
    expect(result.success).toBe(false);
  });

  it("accepts the new optional create fields", () => {
    const result = projectCreateSchema.safeParse({
      name: "Project",
      repoPath: "https://github.com/org/repo",
      repoType: "github_pat",
      autoStartFirstAudit: false,
      useByok: true,
      monthlyUsdCap: 25,
      confirmDuplicate: true,
      sizeKb: 500_000,
    });
    expect(result.success).toBe(true);
  });

  it("rejects repositories over the 2 GB limit", () => {
    const result = projectCreateSchema.safeParse({
      name: "Huge repo",
      repoPath: "https://github.com/org/repo",
      repoType: "github_pat",
      sizeKb: 3_000_000,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe("Repository exceeds 2 GB limit");
  });
});

describe("projectSourceUpdateSchema", () => {
  it("accepts github_app with installation metadata", () => {
    const result = projectSourceUpdateSchema.safeParse({
      repoType: "github_app",
      repoPath: "https://github.com/org/repo",
      installationId: "inst_1",
      githubRepoId: "123456",
    });
    expect(result.success).toBe(true);
  });

  it("rejects github_app without installationId", () => {
    const result = projectSourceUpdateSchema.safeParse({
      repoType: "github_app",
      repoPath: "https://github.com/org/repo",
    });
    expect(result.success).toBe(false);
  });

  it("rejects non-GitHub URLs for remote sources", () => {
    const result = projectSourceUpdateSchema.safeParse({
      repoType: "github_pat",
      repoPath: "https://gitlab.com/org/repo",
    });
    expect(result.success).toBe(false);
  });
});

describe("projectUpdateSchema", () => {
  it("validates empty object (all optional)", () => {
    const result = projectUpdateSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("validates partial update", () => {
    const result = projectUpdateSchema.safeParse({ name: "New Name" });
    expect(result.success).toBe(true);
  });

  it("allows nullable description", () => {
    const result = projectUpdateSchema.safeParse({ description: null });
    expect(result.success).toBe(true);
  });
});

describe("findingUpdateSchema", () => {
  it("accepts OPEN status", () => {
    expect(findingUpdateSchema.safeParse({ status: "OPEN" }).success).toBe(true);
  });

  it("rejects the removed ACCEPTED status (merged into ACCEPTED_RISK)", () => {
    expect(findingUpdateSchema.safeParse({ status: "ACCEPTED" }).success).toBe(false);
  });

  it("accepts FALSE_POSITIVE status", () => {
    expect(findingUpdateSchema.safeParse({ status: "FALSE_POSITIVE" }).success).toBe(true);
  });

  it("accepts ACCEPTED_RISK with acceptedRiskId", () => {
    expect(
      findingUpdateSchema.safeParse({ status: "ACCEPTED_RISK", acceptedRiskId: "risk-123" }).success
    ).toBe(true);
  });

  it("rejects ACCEPTED_RISK without acceptedRiskId", () => {
    expect(findingUpdateSchema.safeParse({ status: "ACCEPTED_RISK" }).success).toBe(false);
  });

  it("accepts RESOLVED status", () => {
    expect(findingUpdateSchema.safeParse({ status: "RESOLVED" }).success).toBe(true);
  });

  it("rejects invalid status", () => {
    expect(findingUpdateSchema.safeParse({ status: "INVALID" }).success).toBe(false);
  });

  it("rejects empty object", () => {
    expect(findingUpdateSchema.safeParse({}).success).toBe(false);
  });
});

describe("acceptedRiskCreateSchema", () => {
  it("accepts valid input", () => {
    const result = acceptedRiskCreateSchema.safeParse({
      title: "SQL injection in legacy endpoints",
      domains: ["SECURITY"],
    });
    expect(result.success).toBe(true);
  });

  it("accepts with all optional fields", () => {
    const result = acceptedRiskCreateSchema.safeParse({
      title: "Known dep vuln",
      description: "Tracked in issue #42",
      domains: ["SECURITY", "ARCHITECTURE"],
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects empty title", () => {
    expect(acceptedRiskCreateSchema.safeParse({ title: "", domains: ["SECURITY"] }).success).toBe(false);
  });

  it("rejects empty domains array", () => {
    expect(acceptedRiskCreateSchema.safeParse({ title: "Risk", domains: [] }).success).toBe(false);
  });

  it("rejects missing domains", () => {
    expect(acceptedRiskCreateSchema.safeParse({ title: "Risk" }).success).toBe(false);
  });
});

describe("acceptedRiskUpdateSchema", () => {
  it("accepts empty object (all optional)", () => {
    expect(acceptedRiskUpdateSchema.safeParse({}).success).toBe(true);
  });

  it("accepts nullable description", () => {
    expect(acceptedRiskUpdateSchema.safeParse({ description: null }).success).toBe(true);
  });

  it("accepts nullable expiresAt", () => {
    expect(acceptedRiskUpdateSchema.safeParse({ expiresAt: null }).success).toBe(true);
  });
});

describe("promptConfigUpdateSchema", () => {
  it("accepts a string userContent", () => {
    expect(promptConfigUpdateSchema.safeParse({ userContent: "custom prompt" }).success).toBe(true);
  });

  it("accepts null userContent (reset to adapted)", () => {
    expect(promptConfigUpdateSchema.safeParse({ userContent: null }).success).toBe(true);
  });

  it("rejects missing userContent", () => {
    expect(promptConfigUpdateSchema.safeParse({}).success).toBe(false);
  });
});

describe("auditExportQuerySchema", () => {
  it("accepts an audit domain", () => {
    const result = auditExportQuerySchema.safeParse({ domain: "SECURITY" });
    expect(result.success).toBe(true);
  });

  it("accepts a missing (optional) domain", () => {
    const result = auditExportQuerySchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("rejects an unknown domain", () => {
    const result = auditExportQuerySchema.safeParse({ domain: "NOPE" });
    expect(result.success).toBe(false);
  });

  it("parses a comma-separated severity list into severity order, without duplicates", () => {
    const result = auditExportQuerySchema.safeParse({ severity: "LOW,CRITICAL,LOW" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.severity).toEqual(["CRITICAL", "LOW"]);
    }
  });

  it("accepts a missing (optional) severity list", () => {
    const result = auditExportQuerySchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.severity).toBeUndefined();
    }
  });

  it.each(["NOPE", "", "CRITICAL,", "critical"])(
    "rejects the severity list %j",
    (severity) => {
      const result = auditExportQuerySchema.safeParse({ severity });
      expect(result.success).toBe(false);
    },
  );
});

describe("auditRunTriggerSchema", () => {
  it("defaults triggeredBy to manual", () => {
    const result = auditRunTriggerSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.triggeredBy).toBe("manual");
    }
  });

  it("accepts scheduled trigger", () => {
    const result = auditRunTriggerSchema.safeParse({ triggeredBy: "scheduled" });
    expect(result.success).toBe(true);
  });

  it("rejects invalid trigger type", () => {
    const result = auditRunTriggerSchema.safeParse({ triggeredBy: "cron" });
    expect(result.success).toBe(false);
  });

  it("accepts optional branch override", () => {
    const result = auditRunTriggerSchema.safeParse({ branch: "feature/x" });
    expect(result.success).toBe(true);
  });

  it("accepts all supported audit engines", () => {
    for (const engine of ["claude_api", "claude_cli", "codex_cli"]) {
      const result = auditRunTriggerSchema.safeParse({ engine });
      expect(result.success).toBe(true);
    }
  });

  it("rejects unsupported audit engines", () => {
    const result = auditRunTriggerSchema.safeParse({ engine: "local_llm" });
    expect(result.success).toBe(false);
  });

  it("rejects branch with shell metacharacters", () => {
    const result = auditRunTriggerSchema.safeParse({ branch: "main; rm -rf /" });
    expect(result.success).toBe(false);
  });

  it("rejects branch with whitespace", () => {
    const result = auditRunTriggerSchema.safeParse({ branch: "main branch" });
    expect(result.success).toBe(false);
  });

  it("rejects branch overrides that start with a dash", () => {
    const result = auditRunTriggerSchema.safeParse({ branch: "-x" });
    expect(result.success).toBe(false);
  });

  it("rejects branch overrides that start with a slash", () => {
    const result = auditRunTriggerSchema.safeParse({ branch: "/x" });
    expect(result.success).toBe(false);
  });

  it("rejects branch overrides with parent traversal segments", () => {
    const result = auditRunTriggerSchema.safeParse({ branch: "a/../b" });
    expect(result.success).toBe(false);
  });
});

describe("projectCreateSchema (github sources)", () => {
  it("accepts a full github URL with .git suffix", () => {
    const result = projectCreateSchema.safeParse({
      name: "Example Repo",
      repoPath: "https://github.com/example-org/example-repo.git",
      repoType: "github_pat",
    });
    expect(result.success).toBe(true);
  });

  it("accepts a github URL without .git suffix", () => {
    const result = projectCreateSchema.safeParse({
      name: "Example Repo",
      repoPath: "https://github.com/example-org/example-repo",
      repoType: "github_pat",
    });
    expect(result.success).toBe(true);
  });

  it("accepts github_app with an installation id", () => {
    const result = projectCreateSchema.safeParse({
      name: "Example Repo",
      repoPath: "https://github.com/example-org/example-repo",
      repoType: "github_app",
      installationId: "inst_1",
      githubRepoId: "123",
    });
    expect(result.success).toBe(true);
  });

  it("rejects github_app without an installation id", () => {
    const result = projectCreateSchema.safeParse({
      name: "Example Repo",
      repoPath: "https://github.com/example-org/example-repo",
      repoType: "github_app",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a non-github URL for github_pat repoType", () => {
    const result = projectCreateSchema.safeParse({
      name: "Example Repo",
      repoPath: "https://gitlab.com/me/repo",
      repoType: "github_pat",
    });
    expect(result.success).toBe(false);
  });

  it("still accepts any path for filesystem repoType", () => {
    const result = projectCreateSchema.safeParse({
      name: "Local",
      repoPath: "/tmp/whatever",
      repoType: "filesystem",
    });
    expect(result.success).toBe(true);
  });
});

describe("githubTokenSchema", () => {
  it("accepts a classic ghp_ token", () => {
    const result = githubTokenSchema.safeParse({
      token: "ghp_" + "a".repeat(40),
    });
    expect(result.success).toBe(true);
  });

  it("accepts a fine-grained github_pat_ token", () => {
    const result = githubTokenSchema.safeParse({
      token: "github_pat_" + "a".repeat(50),
    });
    expect(result.success).toBe(true);
  });

  it("rejects a token without known prefix", () => {
    const result = githubTokenSchema.safeParse({
      token: "xxx_" + "a".repeat(40),
    });
    expect(result.success).toBe(false);
  });

  it("rejects a too-short token", () => {
    const result = githubTokenSchema.safeParse({ token: "ghp_short" });
    expect(result.success).toBe(false);
  });
});
