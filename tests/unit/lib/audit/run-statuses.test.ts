import { describe, expect, it } from "vitest";

import type { AuditRunStatus } from "@/generated/prisma";
import {
  ACTIVE_AUDIT_STATUSES,
  CLONE_BUSY_RUN_STATUSES,
  OPAQUE_PROGRESS_STATUSES,
  PREPARING_STATUSES,
  PROGRESS_TRACKED_STATUSES,
  RUN_SLOT_STATUSES,
  TERMINAL_AUDIT_STATUSES,
  isActiveStatus,
  isPreparingStatus,
  isProgressTrackedStatus,
  isRunSlotStatus,
  isTerminalStatus,
  statusLabel,
} from "@/lib/audit/run-statuses";

const ALL_STATUSES: AuditRunStatus[] = [
  "PREPARING_CLONE",
  "PREPARING_INDEX",
  "PREPARING_PROMPTS",
  "PENDING",
  "RUNNING",
  "PARSING",
  "REFINING",
  "RECONCILING",
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "PREPARING_CHECKLIST",
  "AWAITING_CHECKLIST_APPROVAL",
];

describe("run-statuses constants", () => {
  it("PREPARING_STATUSES covers exactly the four pre-audit phases", () => {
    expect(PREPARING_STATUSES).toEqual([
      "PREPARING_CLONE",
      "PREPARING_INDEX",
      "PREPARING_PROMPTS",
      "PREPARING_CHECKLIST",
    ]);
  });

  it("ACTIVE_AUDIT_STATUSES is the union of preparing + in-flight audit phases", () => {
    expect(ACTIVE_AUDIT_STATUSES).toEqual([
      "PREPARING_CLONE",
      "PREPARING_INDEX",
      "PREPARING_PROMPTS",
      "PREPARING_CHECKLIST",
      "PENDING",
      "RUNNING",
      "PARSING",
      "REFINING",
      "RECONCILING",
    ]);
  });

  // The approval wait is not active for the watchdog.
  it("ACTIVE_AUDIT_STATUSES does not contain AWAITING_CHECKLIST_APPROVAL", () => {
    expect(ACTIVE_AUDIT_STATUSES).not.toContain("AWAITING_CHECKLIST_APPROVAL");
  });

  // RUN_SLOT_STATUSES = ACTIVE + AWAITING_CHECKLIST_APPROVAL, nothing else.
  it("RUN_SLOT_STATUSES is every active status plus AWAITING_CHECKLIST_APPROVAL, nothing else", () => {
    expect([...RUN_SLOT_STATUSES]).toEqual([
      ...ACTIVE_AUDIT_STATUSES,
      "AWAITING_CHECKLIST_APPROVAL",
    ]);
    expect(new Set(RUN_SLOT_STATUSES).size).toBe(RUN_SLOT_STATUSES.length);
  });

  it("CLONE_BUSY_RUN_STATUSES is the clone and index phases, both active", () => {
    expect([...CLONE_BUSY_RUN_STATUSES].sort()).toEqual(["PREPARING_CLONE", "PREPARING_INDEX"]);
    for (const status of CLONE_BUSY_RUN_STATUSES) {
      expect(ACTIVE_AUDIT_STATUSES).toContain(status);
    }
  });

  it("TERMINAL_AUDIT_STATUSES covers COMPLETED / FAILED / CANCELED", () => {
    expect(TERMINAL_AUDIT_STATUSES).toEqual(["COMPLETED", "FAILED", "CANCELED"]);
  });
});

describe("isPreparingStatus", () => {
  it("returns true for the four PREPARING_* values and false otherwise", () => {
    for (const status of ALL_STATUSES) {
      const expected = status.startsWith("PREPARING_");
      expect(isPreparingStatus(status), `for ${status}`).toBe(expected);
    }
  });
});

describe("isActiveStatus", () => {
  it("returns true for every non-terminal status except the approval wait", () => {
    const notActive: AuditRunStatus[] = [
      "COMPLETED",
      "FAILED",
      "CANCELED",
      "AWAITING_CHECKLIST_APPROVAL",
    ];
    for (const status of ALL_STATUSES) {
      const expected = !notActive.includes(status);
      expect(isActiveStatus(status), `for ${status}`).toBe(expected);
    }
  });
});

describe("isRunSlotStatus", () => {
  it("returns true for every non-terminal status, including the approval wait", () => {
    const terminal: AuditRunStatus[] = ["COMPLETED", "FAILED", "CANCELED"];
    for (const status of ALL_STATUSES) {
      const expected = !terminal.includes(status);
      expect(isRunSlotStatus(status), `for ${status}`).toBe(expected);
    }
  });
});

describe("isTerminalStatus", () => {
  it("returns true only for COMPLETED / FAILED / CANCELED", () => {
    for (const status of ALL_STATUSES) {
      const expected = ["COMPLETED", "FAILED", "CANCELED"].includes(status);
      expect(isTerminalStatus(status), `for ${status}`).toBe(expected);
    }
  });
});

// The watchdog scans these two sets with different staleness signals
// (lastProgressAt vs updatedAt). They MUST partition ACTIVE_AUDIT_STATUSES — a gap
// would leave a phase unscanned (never recovered); an overlap would double-process.
describe("progress/opaque status partition", () => {
  it("PROGRESS_TRACKED ∪ OPAQUE_PROGRESS === ACTIVE_AUDIT_STATUSES with no overlap", () => {
    const union = [...PROGRESS_TRACKED_STATUSES, ...OPAQUE_PROGRESS_STATUSES];
    expect(new Set(union).size, "no overlap").toBe(union.length);
    expect(new Set(union), "no gap").toEqual(new Set(ACTIVE_AUDIT_STATUSES));
  });

  it("opaque phases are exactly the non-heartbeated ones (clone, index, pending)", () => {
    expect([...OPAQUE_PROGRESS_STATUSES].sort()).toEqual(
      ["PENDING", "PREPARING_CLONE", "PREPARING_INDEX"].sort()
    );
  });

  it("isProgressTrackedStatus is true only for the heartbeated phases", () => {
    for (const status of ALL_STATUSES) {
      const expected = (
        [
          "PREPARING_PROMPTS",
          "PREPARING_CHECKLIST",
          "RUNNING",
          "PARSING",
          "REFINING",
          "RECONCILING",
        ] as AuditRunStatus[]
      ).includes(status);
      expect(isProgressTrackedStatus(status), `for ${status}`).toBe(expected);
    }
  });

  it("no terminal status is progress-tracked", () => {
    for (const status of TERMINAL_AUDIT_STATUSES) {
      expect(isProgressTrackedStatus(status), `for ${status}`).toBe(false);
    }
  });
});

describe("statusLabel", () => {
  it.each([
    ["PREPARING_CLONE", "Audit preparing…"],
    ["PREPARING_INDEX", "Audit preparing…"],
    ["PREPARING_PROMPTS", "Audit preparing…"],
    ["PENDING", "Audit running…"],
    ["RUNNING", "Audit running…"],
    ["PARSING", "Audit running…"],
    ["REFINING", "Refining…"],
    ["RECONCILING", "Reconciling…"],
    ["COMPLETED", "Done"],
    ["FAILED", "Failed"],
    ["CANCELED", "Canceled"],
    ["PREPARING_CHECKLIST", "Compiling checklist…"],
    ["AWAITING_CHECKLIST_APPROVAL", "Waiting for your approval"],
  ] as const)("maps %s → %s", (status, label) => {
    expect(statusLabel(status)).toBe(label);
  });
});
