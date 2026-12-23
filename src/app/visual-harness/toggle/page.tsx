import { notFound } from "next/navigation";
import { ToggleHarness } from "./toggle-harness";

// Dev-only harness for the redesign Toggle: one switch on, one off. The
// geometry spec (tests/visual/toggle.spec.ts) measures the thumb against its
// track here. No fetch, no session, no database.
export default function VisualHarnessPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <ToggleHarness />;
}
