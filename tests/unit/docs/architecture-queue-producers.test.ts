// @vitest-environment node
/**
 * Regression pin for a review finding: the queue table in ARCHITECTURE.md
 * named `prompt-configs/generate-one` as the API producer of the
 * prompt-generation queue. That route runs the prompt in the web process and
 * never touches the queue. The table says what the code does only while a
 * test compares them.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(join(REPO, file), "utf8");

describe("the queue table in ARCHITECTURE.md names real producers", () => {
  it("names no API route for prompt-generation: generate-one runs the prompt inline", () => {
    const row = read("ARCHITECTURE.md")
      .split("\n")
      .find((line) => line.startsWith("| `prompt-generation` |"));
    expect(row).toBeDefined();
    const trigger = (row ?? "").split("|")[2];
    expect(trigger).not.toMatch(/\/api\//);

    // The one route that generates a prompt does it in the web process.
    const generateOne = read("src/app/api/projects/[id]/prompt-configs/generate-one/route.ts");
    expect(generateOne).toMatch(/import \{ generateSinglePrompt \} from "@\/lib\/audit\/prompt-generator"/);
    // The checkout lock lives beside the workers and performs no enqueue.
    expect(generateOne).not.toMatch(/from "@\/lib\/queue\/(?!project-lock")/);
  });
});
