import { describe, expect, it } from "vitest";
import { AuditRunStatus } from "@/generated/prisma";
import {
  RUN_TRANSITIONS,
  RUN_SLOT_STATUSES,
} from "@/lib/audit/run-statuses";

// Structural invariants of the authoritative run-state transition table.
// These guard the table itself (the data); transitionRun's runtime behavior is
// covered in run-transitions.test.ts.

const ALL_STATUSES = Object.values(AuditRunStatus);

describe("RUN_TRANSITIONS table", () => {
  it("has an entry for every AuditRunStatus enum member (exhaustive)", () => {
    // The Record<AuditRunStatus, …> type enforces this at compile time; this is the
    // runtime guard so a future enum member can't silently slip through untyped.
    for (const status of ALL_STATUSES) {
      expect(RUN_TRANSITIONS).toHaveProperty(status);
      expect(Array.isArray(RUN_TRANSITIONS[status])).toBe(true);
    }
    expect(Object.keys(RUN_TRANSITIONS).sort()).toEqual([...ALL_STATUSES].sort());
  });

  it("every valid-from status is itself a real AuditRunStatus", () => {
    for (const target of ALL_STATUSES) {
      for (const from of RUN_TRANSITIONS[target]) {
        expect(ALL_STATUSES).toContain(from);
      }
    }
  });

  it("FAILED and CANCELED are reachable from exactly every run-slot status", () => {
    expect([...RUN_TRANSITIONS.FAILED]).toEqual([...RUN_SLOT_STATUSES]);
    expect([...RUN_TRANSITIONS.CANCELED]).toEqual([...RUN_SLOT_STATUSES]);
    expect(RUN_TRANSITIONS.CANCELED).toContain("AWAITING_CHECKLIST_APPROVAL");
  });

  // The checklist compile + approval edges.
  it("PREPARING_CHECKLIST is reachable from clone/index/prompts and itself", () => {
    expect([...RUN_TRANSITIONS.PREPARING_CHECKLIST]).toEqual([
      "PREPARING_CLONE",
      "PREPARING_INDEX",
      "PREPARING_PROMPTS",
      "PREPARING_CHECKLIST",
    ]);
  });

  it("AWAITING_CHECKLIST_APPROVAL is reachable only from PREPARING_CHECKLIST", () => {
    expect([...RUN_TRANSITIONS.AWAITING_CHECKLIST_APPROVAL]).toEqual([
      "PREPARING_CHECKLIST",
    ]);
  });

  it("PENDING is reachable from the checklist compile and from the approval wait", () => {
    expect(RUN_TRANSITIONS.PENDING).toContain("PREPARING_CHECKLIST");
    expect(RUN_TRANSITIONS.PENDING).toContain("AWAITING_CHECKLIST_APPROVAL");
  });

  it("the approval wait cannot jump straight into the audit", () => {
    expect(RUN_TRANSITIONS.RUNNING).not.toContain("AWAITING_CHECKLIST_APPROVAL");
    expect(RUN_TRANSITIONS.COMPLETED).not.toContain("AWAITING_CHECKLIST_APPROVAL");
  });

  it("COMPLETED is only reachable from the post-audit phases", () => {
    expect([...RUN_TRANSITIONS.COMPLETED]).toEqual([
      "PARSING",
      "REFINING",
      "RECONCILING",
    ]);
  });

  it("PARSING is only reachable from RUNNING (the parse boundary)", () => {
    expect([...RUN_TRANSITIONS.PARSING]).toEqual(["RUNNING"]);
  });

  it("keeps the worker re-affirm/heartbeat self-loops", () => {
    // Each phase worker re-writes its own status on (re)entry; without the self-loop
    // a watchdog requeue would be rejected and the worker would no-op out of a healthy run.
    for (const status of [
      "PREPARING_CLONE",
      "PREPARING_INDEX",
      "PREPARING_PROMPTS",
      "PREPARING_CHECKLIST",
      "RUNNING",
      "REFINING",
      "RECONCILING",
    ] as const) {
      expect(RUN_TRANSITIONS[status]).toContain(status);
    }
  });

  it("forbids resurrecting a terminal run (no terminal status is a valid source)", () => {
    for (const target of ALL_STATUSES) {
      for (const terminal of ["COMPLETED", "FAILED", "CANCELED"] as const) {
        expect(RUN_TRANSITIONS[target]).not.toContain(terminal);
      }
    }
  });

  it("rejects representative illegal edges", () => {
    // COMPLETED → RUNNING (re-open a finished run)
    expect(RUN_TRANSITIONS.RUNNING).not.toContain("COMPLETED");
    // CANCELED → PARSING (resurrect a canceled run)
    expect(RUN_TRANSITIONS.PARSING).not.toContain("CANCELED");
    // PENDING → COMPLETED (skip the whole audit)
    expect(RUN_TRANSITIONS.COMPLETED).not.toContain("PENDING");
  });
});
