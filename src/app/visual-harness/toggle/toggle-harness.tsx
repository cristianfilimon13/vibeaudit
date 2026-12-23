"use client";

import { Toggle } from "@/components/redesign/primitives/toggle";

export function ToggleHarness() {
  return (
    <main className="flex gap-8 p-8">
      <Toggle checked onChange={() => {}} aria-label="On" />
      <Toggle checked={false} onChange={() => {}} aria-label="Off" />
    </main>
  );
}
