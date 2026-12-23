import { describe, expect, it, vi, beforeEach } from "vitest";

import { AuditDomain } from "@/generated/prisma";
import type { ProjectConfig } from "@/lib/schemas/project-config";

// Execution phases must never schedule zero domains: stored `auditPhases`
// that name only inactive domains fall back to the default. runner.ts pulls in
// a large dependency graph at import time (Claude clients, simple-git, etc.);
// mock the leaf modules the phase-derivation code path actually touches so we
// can import the pure helpers under test (same pattern as
// runner-phase-allSettled.test.ts).

const mockLogWarn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: (...args: unknown[]) => mockLogWarn(...args),
    error: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

// The module under test's only DB choke point for "which domains are active
// today" — each test controls it directly instead of going through a real
// AuditPrompt table.
const mockGetActiveDomains = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: (...args: unknown[]) => mockGetActiveDomains(...args),
}));

import { DEFAULT_AUDIT_PHASES, getProjectPhases } from "@/lib/audit/runner";

const LEGACY_16: AuditDomain[] = [
  AuditDomain.SECURITY,
  AuditDomain.ARCHITECTURE,
  AuditDomain.PERFORMANCE,
  AuditDomain.TESTING,
  AuditDomain.BUSINESS_RULES,
  AuditDomain.DEPENDENCIES,
  AuditDomain.DEVOPS,
  AuditDomain.CODE_QUALITY,
  AuditDomain.API_DOCUMENTATION,
  AuditDomain.ACCESSIBILITY,
  AuditDomain.ERROR_HANDLING,
  AuditDomain.DATA_MANAGEMENT,
  AuditDomain.SCALABILITY,
  AuditDomain.INTEGRATIONS,
  AuditDomain.LOGGING,
  AuditDomain.SYSTEM_GUIDE,
];

function config(phases?: AuditDomain[][]): ProjectConfig {
  if (!phases) return {};
  return { auditPhases: { phases, detectedAt: new Date().toISOString() } };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("DEFAULT_AUDIT_PHASES", () => {
  it("keeps the 6 hand-tuned phases of the 16 domains (snapshot)", () => {
    expect(DEFAULT_AUDIT_PHASES).toEqual([
      [AuditDomain.ARCHITECTURE],
      [AuditDomain.SECURITY, AuditDomain.CODE_QUALITY],
      [AuditDomain.PERFORMANCE, AuditDomain.SCALABILITY, AuditDomain.ERROR_HANDLING],
      [AuditDomain.TESTING, AuditDomain.DEVOPS, AuditDomain.DEPENDENCIES],
      [
        AuditDomain.BUSINESS_RULES,
        AuditDomain.API_DOCUMENTATION,
        AuditDomain.ACCESSIBILITY,
        AuditDomain.DATA_MANAGEMENT,
      ],
      [AuditDomain.INTEGRATIONS, AuditDomain.LOGGING, AuditDomain.SYSTEM_GUIDE],
    ]);
    expect(DEFAULT_AUDIT_PHASES.flat()).toHaveLength(16);
    expect(new Set(DEFAULT_AUDIT_PHASES.flat())).toEqual(new Set(LEGACY_16));
  });
});

describe("getProjectPhases", () => {
  it("returns DEFAULT_AUDIT_PHASES when no phases are stored", async () => {
    mockGetActiveDomains.mockResolvedValue(LEGACY_16);

    const phases = await getProjectPhases(config());

    expect(phases).toEqual(DEFAULT_AUDIT_PHASES);
    expect(phases.flat()).toHaveLength(16);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("returns the stored phases unchanged when they overlap the active set", async () => {
    mockGetActiveDomains.mockResolvedValue(LEGACY_16);
    const stored: AuditDomain[][] = [[AuditDomain.SECURITY], [AuditDomain.ARCHITECTURE]];

    const phases = await getProjectPhases(config(stored));

    expect(phases).toEqual(stored);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("THE GUARD: falls back to the default (not the stale stored phases) + logs a warning when stored auditPhases have zero overlap with the active set", async () => {
    const inactive = [AuditDomain.SYSTEM_GUIDE, AuditDomain.LOGGING];
    mockGetActiveDomains.mockResolvedValue(
      LEGACY_16.filter((domain) => !inactive.includes(domain))
    );

    const phases = await getProjectPhases(
      config([[AuditDomain.SYSTEM_GUIDE], [AuditDomain.LOGGING]])
    );

    expect(phases).toEqual(DEFAULT_AUDIT_PHASES);
    expect(phases.flat().length).toBeGreaterThan(0);
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    expect(mockLogWarn.mock.calls[0][0]).toContain("zero overlap");
  });

  it("treats an empty active domain set as the default (defensive — should not happen in practice)", async () => {
    mockGetActiveDomains.mockResolvedValue([]);

    const phases = await getProjectPhases(config());

    expect(phases).toEqual(DEFAULT_AUDIT_PHASES);
  });
});
