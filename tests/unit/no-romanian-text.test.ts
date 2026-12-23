import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "../..");
const SELF = "tests/unit/no-romanian-text.test.ts";

// The project is in English: UI copy, comments, docs, test data. This guard reads
// every committed file, so whatever ships in the public tree is covered.
// Romanian letters (written as escapes, so this file stays clean):
// a-breve, a/i-circumflex, s/t-comma, the older s/t-cedilla forms, and their capitals.
const ROMANIAN_LETTERS =
  /[\u0103\u00e2\u00ee\u0219\u021b\u015f\u0163\u0102\u00c2\u00ce\u0218\u021a\u015e\u0162]/;
// Romanian words that are not English words, to catch copy typed without diacritics.
const ROMANIAN_WORDS =
  /(?<![\w-])(pentru|este|sunt|nimic|reparat|aici|niciun|nicio|trebuie|daca|dupa|fara|acest|aceasta|acum|rulare|ruleaza|rulezi|fisier|tokeni|proiectul|cheia|remediere|solutie|versiune|exemplu|utilizare|instructiuni)(?![\w-])/i;

function committedTextFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((path) => path.length > 0 && path !== SELF);
}

describe("no Romanian text in the repository", () => {
  it("has no Romanian letters or words in any committed text file", () => {
    const hits: string[] = [];
    for (const path of committedTextFiles()) {
      let text: string;
      try {
        text = readFileSync(join(ROOT, path), "utf8");
      } catch (error) {
        // A path deleted in the working tree but still in the index.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (text.includes("\0")) continue; // binary file
      text.split("\n").forEach((line, index) => {
        if (ROMANIAN_LETTERS.test(line) || ROMANIAN_WORDS.test(line)) {
          hits.push(`${path}:${index + 1}: ${line.trim().slice(0, 120)}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });
});
