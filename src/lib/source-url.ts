import { validateEnv } from "@/lib/env";

// AGPL-3.0 §13: an instance on a network must offer its users the source of
// the code it runs. This is the public upstream repo. An operator who runs a
// modified version sets SOURCE_CODE_URL to the source of that version.
export const UPSTREAM_SOURCE_URL = "https://github.com/cristianfilimon13/vibeaudit";

export function getSourceCodeUrl(): string {
  return validateEnv().SOURCE_CODE_URL ?? UPSTREAM_SOURCE_URL;
}
