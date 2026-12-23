// Exported so callers that need to compare grades numerically (e.g. a script
// computing per-domain grade deltas between runs) read the same
// letter->point scale this module grades with, instead of keeping a copy that
// silently drifts.
export const GRADE_VALUES: Record<string, number> = {
  "A++": 100,
  "A+": 98,
  A: 95,
  "A-": 92,
  "B+": 88,
  B: 85,
  "B-": 82,
  "C+": 78,
  C: 75,
  "C-": 72,
  "D+": 68,
  D: 65,
  "D-": 62,
  E: 40,
  // Legacy single-letter grades map to same numeric values for backward compat
  F: 40,
};

const VALUE_TO_GRADE: [number, string][] = [
  [99, "A++"],
  [97, "A+"],
  [93, "A"],
  [90, "A-"],
  [86, "B+"],
  [83, "B"],
  [80, "B-"],
  [76, "C+"],
  [73, "C"],
  [70, "C-"],
  [66, "D+"],
  [63, "D"],
  [60, "D-"],
  [0, "E"],
];

export function calculateOverallGrade(
  domainGrades: (string | null)[]
): string | null {
  const validGrades = domainGrades.filter(
    (g): g is string => g !== null && g in GRADE_VALUES
  );

  if (validGrades.length === 0) return null;

  const avg =
    validGrades.reduce((sum, g) => sum + GRADE_VALUES[g], 0) /
    validGrades.length;

  for (const [threshold, grade] of VALUE_TO_GRADE) {
    if (avg >= threshold) return grade;
  }

  return "E";
}
