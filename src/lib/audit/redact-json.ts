import { redactSecrets } from "./secret-redaction";

// Walk string leaves instead of serializing the whole value, so masking cannot
// break JSON escapes and keys remain unchanged, including own __proto__ keys.
export function redactJsonDeep(
  value: unknown,
  remainingDepth = Infinity,
): { value: unknown; changed: boolean } {
  // Optional bound for external tool arguments. Truncate whole subtrees, never
  // a prefix of a string that could contain a credential.
  if (remainingDepth <= 0 && value !== null && typeof value === "object") {
    return { value: "[depth limit]", changed: true };
  }
  if (typeof value === "string") {
    const result = redactSecrets(value);
    return { value: result.value ?? value, changed: result.changed };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = redactJsonDeep(item, remainingDepth - 1);
      if (result.changed) changed = true;
      return result.value;
    });
    return { value: next, changed };
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const next = Object.fromEntries(Object.entries(value).map(([key, item]) => {
      const result = redactJsonDeep(item, remainingDepth - 1);
      if (result.changed) changed = true;
      return [key, result.value];
    }));
    return { value: next, changed };
  }
  return { value, changed: false };
}
