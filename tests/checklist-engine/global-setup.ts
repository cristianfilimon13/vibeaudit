import {
  OpengrepBinaryError,
  verifyOpengrepBinary,
} from "@/lib/checklist/opengrep/run";

/**
 * Runs once before the checklist-engine suite: the binary must be the pinned
 * build (version + sha256), or nothing in the suite means anything.
 */
export default async function setup(): Promise<void> {
  try {
    await verifyOpengrepBinary();
  } catch (error) {
    if (error instanceof OpengrepBinaryError) {
      throw new Error(
        `Opengrep binary check failed: ${error.message}\n` +
          "run `bash scripts/checklist/install-opengrep.sh`"
      );
    }
    throw error;
  }
}
