const roDateFormatter = new Intl.DateTimeFormat("ro-RO", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

function normalizeRoMonth(value: string) {
  return value.replace(/\.$/, "").toLowerCase();
}

export function formatRunDate(
  date: Date | string | number,
  runNumber?: number | string
) {
  const formatted = roDateFormatter
    .formatToParts(new Date(date))
    .map((part) => (part.type === "month" ? normalizeRoMonth(part.value) : part.value))
    .join("");

  return runNumber == null ? formatted : `Run #${runNumber} · ${formatted}`;
}
