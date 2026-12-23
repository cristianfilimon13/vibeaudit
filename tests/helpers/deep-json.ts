// JSON.parse accepts data nested far deeper than a recursive walk can follow:
// a BullMQ job read back from Redis can hold such data. `levels` counts the
// objects, the outer one included.
export function nestedJson(levels: number): unknown {
  return JSON.parse('{"n":'.repeat(levels) + "0" + "}".repeat(levels));
}

// Deeper than any recursive walk of the data survives.
export const STACK_BREAKING_DEPTH = 100_000;
